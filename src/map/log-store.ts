import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { enqueueAppend } from './append-queue.ts';
import {
  LOG_DIR,
  LOG_FILE,
  LOG_VERSION,
  LogError,
  logEventIssues,
  validateLogEvent,
  type LogBundle,
  type LogEvent,
  type LogEventType,
  type LogIssue,
  type LogSource,
  type LogVerifyReport,
} from './log.ts';
import type { MapStore } from './store.ts';

export const LOG_MAX_EVENT_BYTES = 64 * 1024;
export const LOG_PARTS_DIR = 'parts';
export const LOG_DEFAULT_ROTATE_BYTES = 64 * 1024 * 1024;

export type LogCodec = 'none' | 'zstd' | 'gzip';

export interface LogSegment {
  /** Path relative to the map log directory, e.g. `parts/part-000001.jsonl.zst`. */
  readonly rel: string;
  readonly path: string;
  readonly kind: 'part' | 'active' | 'day';
  readonly codec: LogCodec;
  /** Part index; 0 for the active file, and day order for archives. */
  readonly index: number;
  readonly name: string;
}

export interface LogAppendInput {
  readonly type: LogEventType;
  readonly source?: LogSource;
  readonly t?: number;
  readonly session?: string;
  readonly actor?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface LogQuery {
  readonly type?: LogEventType | readonly LogEventType[];
  readonly since?: number;
  readonly until?: number;
  readonly afterSeq?: number;
  readonly limit?: number;
}

export interface LogRotateReport {
  readonly map_id: string;
  readonly rotated: boolean;
  readonly part: string | null;
  readonly events: number;
  readonly bytes: number;
}

export interface LogCompressReport {
  readonly map_id: string;
  readonly codec: Exclude<LogCodec, 'none'>;
  readonly compressed: readonly string[];
  readonly skipped: readonly string[];
}

const PART_PATTERN = /^part-(\d{6})\.jsonl(?:\.(zst|gz))?$/;

interface ZstdApi {
  zstdCompressSync?: (data: Uint8Array) => Buffer;
  zstdDecompressSync?: (data: Uint8Array) => Buffer;
}

const zstd = zlib as unknown as ZstdApi;

function enqueue<T>(key: string, run: () => Promise<T>): Promise<T> {
  return enqueueAppend(key, run);
}

export function logDir(store: MapStore, mapId: string): string {
  return join(store.dirFor(mapId), LOG_DIR);
}

export function logPath(store: MapStore, mapId: string): string {
  return join(logDir(store, mapId), LOG_FILE);
}

export function logPartsDir(store: MapStore, mapId: string): string {
  return join(logDir(store, mapId), LOG_PARTS_DIR);
}

export function logCompressionCodec(): Exclude<LogCodec, 'none'> {
  return typeof zstd.zstdCompressSync === 'function' ? 'zstd' : 'gzip';
}

/** Encode one segment with the given codec. Exported for `log-repair`. */
export function encodeSegment(raw: Buffer, codec: Exclude<LogCodec, 'none'>): Buffer {
  if (codec === 'zstd' && typeof zstd.zstdCompressSync === 'function') {
    return zstd.zstdCompressSync(raw);
  }
  return zlib.gzipSync(raw);
}

function decodeSegment(raw: Buffer, codec: LogCodec): Buffer {
  if (codec === 'none') return raw;
  if (codec === 'zstd') {
    if (typeof zstd.zstdDecompressSync !== 'function') {
      throw new LogError('LOG_INVALID', 'log/parts', 'zstd is not available in this runtime');
    }
    return zstd.zstdDecompressSync(raw);
  }
  return zlib.gunzipSync(raw);
}

function codecFor(name: string): LogCodec {
  if (name.endsWith('.zst')) return 'zstd';
  if (name.endsWith('.gz')) return 'gzip';
  return 'none';
}

export async function listLogSegments(store: MapStore, mapId: string): Promise<LogSegment[]> {
  const dir = logDir(store, mapId);
  if (!(await store.safeFs.exists({ path: dir, mode: 'stat', purpose: 'map' }))) return [];

  const segments: LogSegment[] = [];
  const entries = await store.safeFs.readdir({ path: dir, mode: 'read', purpose: 'map' });
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name === LOG_PARTS_DIR) {
      const partsDir = logPartsDir(store, mapId);
      const parts = await store.safeFs.readdir({ path: partsDir, mode: 'read', purpose: 'map' });
      for (const part of parts) {
        if (!part.isFile()) continue;
        const match = PART_PATTERN.exec(part.name);
        if (match === null) continue;
        segments.push({
          rel: `${LOG_PARTS_DIR}/${part.name}`,
          path: join(partsDir, part.name),
          kind: 'part',
          codec: codecFor(part.name),
          index: Number(match[1]),
          name: part.name,
        });
      }
    }
    // Archived day files must be read before parts so replay sees old events
    // first (their seqs are lower than any live part).
    if (entry.isDirectory() && entry.name === 'days') {
      const daysDir = join(dir, 'days');
      const days = await store.safeFs.readdir({ path: daysDir, mode: 'read', purpose: 'map' });
      for (const day of days) {
        if (!day.isFile()) continue;
        const match = /^(\d{4}-\d{2}-\d{2})\.jsonl(?:\.(zst|gz))?$/.exec(day.name);
        if (match === null) continue;
        segments.push({
          rel: `days/${day.name}`,
          path: join(daysDir, day.name),
          kind: 'day',
          codec: codecFor(day.name),
          index: Date.parse(`${match[1]}T00:00:00Z`) / 1000,
          name: day.name,
        });
      }
    }
  }

  // Order: archived days (by date) -> numbered parts -> active file.
  segments.sort((a, b) => {
    const rank = (segment: LogSegment): number =>
      segment.kind === 'day' ? 0 : segment.kind === 'part' ? 1 : 2;
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    return a.index - b.index;
  });

  const active = logPath(store, mapId);
  if (await store.safeFs.exists({ path: active, mode: 'stat', purpose: 'map' })) {
    segments.push({
      rel: LOG_FILE,
      path: active,
      kind: 'active',
      codec: 'none',
      index: 0,
      name: LOG_FILE,
    });
  }
  return segments;
}

function parseLines(
  text: string,
  mapId: string,
  label: string,
): { events: LogEvent[]; issues: LogIssue[] } {
  const events: LogEvent[] = [];
  const issues: LogIssue[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.length === 0) continue;
    const path = `${label}:${index + 1}`;
    if (Buffer.byteLength(line) + 1 > LOG_MAX_EVENT_BYTES) {
      issues.push({
        code: 'LOG_EVENT_TOO_LARGE',
        path,
        message: `event is larger than ${LOG_MAX_EVENT_BYTES} bytes`,
      });
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      issues.push({ code: 'LOG_PARSE', path, message: 'event is not valid JSON' });
      continue;
    }
    try {
      events.push(validateLogEvent(parsed, mapId));
    } catch (error) {
      issues.push({
        code: error instanceof LogError ? error.code : 'LOG_INVALID',
        path: error instanceof LogError ? `${path}.${error.path}` : path,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { events, issues };
}

export async function loadLogEvents(
  store: MapStore,
  mapId: string,
  options: { segment?: string } = {},
): Promise<LogBundle> {
  const all = await listLogSegments(store, mapId);
  const segments =
    options.segment === undefined
      ? all
      : all.filter((segment) => segment.rel === options.segment);
  if (segments.length === 0) {
    return { map_id: mapId, status: 'missing', present: false, events: [], issues: [] };
  }
  const events: LogEvent[] = [];
  const issues: LogIssue[] = [];
  for (const segment of segments) {
    const raw = await store.safeFs.readFile({
      path: segment.path,
      mode: 'read',
      purpose: 'map',
    });
    let text: string;
    try {
      text = decodeSegment(raw, segment.codec).toString('utf8');
    } catch (error) {
      issues.push({
        code: error instanceof LogError ? error.code : 'LOG_PARSE',
        path: `log/${segment.rel}`,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const parsed = parseLines(text, mapId, `log/${segment.rel}`);
    events.push(...parsed.events);
    issues.push(...parsed.issues);
  }
  // Cross-segment sequence continuity only makes sense for the whole log; a
  // single part starts above 1 by design.
  if (options.segment === undefined) {
    issues.push(...logEventIssues(events, mapId));
  } else {
    for (const event of events) {
      if (event.map_id !== mapId) {
        issues.push({
          code: 'LOG_MAP_MISMATCH',
          path: `log/${options.segment}`,
          message: `event seq ${event.seq} belongs to ${event.map_id}`,
        });
        break;
      }
    }
  }
  // A log that parsed into nothing while files exist is not healthy: it means
  // every line failed. `present: true, events: 0` used to look like an empty but
  // fine log, which is the opposite of what happened.
  const status = issues.length === 0 ? 'ok' : 'error';
  return {
    map_id: mapId,
    status,
    present: true,
    ...(status === 'error'
      ? { error: `${issues[0]!.code} ${issues[0]!.path}: ${issues[0]!.message}` }
      : {}),
    events,
    issues,
  };
}

export async function appendLog(
  store: MapStore,
  mapId: string,
  input: LogAppendInput,
): Promise<LogEvent> {
  return enqueue(store.dirFor(mapId), async () => {
    const basePath = join(store.dirFor(mapId), 'base.json');
    if (!(await store.safeFs.exists({ path: basePath, mode: 'stat', purpose: 'map' }))) {
      throw new LogError('LOG_MAP_NOT_FOUND', mapId, `no base.json for map ${mapId}`);
    }
    const bundle = await loadLogEvents(store, mapId);
    if (bundle.issues.length > 0) {
      const first = bundle.issues[0]!;
      throw new LogError(
        'LOG_INVALID',
        `${first.path}: ${first.message}`,
        'refusing to append to an invalid log',
      );
    }
    const event = validateLogEvent(
      {
        seq: (bundle.events[bundle.events.length - 1]?.seq ?? 0) + 1,
        t: input.t ?? Date.now() / 1000,
        type: input.type,
        map_id: mapId,
        source: input.source ?? 'system',
        v: LOG_VERSION,
        ...(input.session === undefined ? {} : { session: input.session }),
        ...(input.actor === undefined ? {} : { actor: input.actor }),
        ...(input.payload === undefined ? {} : { payload: input.payload }),
      },
      mapId,
    );
    const line = `${JSON.stringify(event)}\n`;
    if (Buffer.byteLength(line) > LOG_MAX_EVENT_BYTES) {
      throw new LogError('LOG_EVENT_TOO_LARGE', 'log', `event is larger than ${LOG_MAX_EVENT_BYTES} bytes`);
    }
    const path = logPath(store, mapId);
    await store.safeFs.mkdir({ path: logDir(store, mapId), mode: 'write', purpose: 'map' });
    await store.safeFs.appendFile({ path, mode: 'write', purpose: 'map' }, line);
    return event;
  });
}

/**
 * Truncate the active file when a rotation had already committed its part.
 *
 * The shape is unambiguous: the newest raw part holds byte-for-byte the same content
 * as the active file. That can only happen when the part write succeeded and the
 * truncation did not.
 *
 * Compressed parts are skipped: their bytes differ from the active file by design, so
 * the comparison cannot be made without decoding, and a compressed part older than the
 * active file is a different (normal) state.
 *
 * @param store - owning store.
 * @param mapId - map id.
 * @returns true when a truncation was performed.
 */
async function finishInterruptedRotation(store: MapStore, mapId: string): Promise<boolean> {
  const activePath = logPath(store, mapId);
  if (!(await store.safeFs.exists({ path: activePath, mode: 'stat', purpose: 'map' }))) {
    return false;
  }
  const active = await store.safeFs.readFile({
    path: activePath,
    mode: 'read',
    purpose: 'map',
  });
  if (active.length === 0) return false;
  const parts = (await listLogSegments(store, mapId)).filter(
    (segment) => segment.kind === 'part' && segment.codec === 'none',
  );
  const newest = parts[parts.length - 1];
  if (newest === undefined) return false;
  const partBytes = await store.safeFs.readFile({
    path: newest.path,
    mode: 'read',
    purpose: 'map',
  });
  if (!partBytes.equals(active)) return false;
  await store.safeFs.writeFileAtomic({ path: activePath, mode: 'write', purpose: 'map' }, '');
  return true;
}

/**
 * Move the active events.jsonl into parts/part-NNNNNN.jsonl.
 * The active file is truncated afterwards; seq numbers continue across segments.
 */
export async function rotateLog(store: MapStore, mapId: string): Promise<LogRotateReport> {
  return enqueue(store.dirFor(mapId), async () => {
    // Finish an interrupted rotation before validating the log. A crash between
    // "part written" and "active truncated" leaves the same events in both, which the
    // sequence check reports as a duplicate — and then *every* rotation fails, so the
    // log is stuck permanently. Detecting the shape and truncating the active file is
    // safe because the bytes are identical.
    await finishInterruptedRotation(store, mapId);

    const bundle = await loadLogEvents(store, mapId);
    if (bundle.issues.length > 0) {
      const first = bundle.issues[0]!;
      throw new LogError(
        'LOG_INVALID',
        `${first.path}: ${first.message}`,
        'refusing to rotate an invalid log',
      );
    }
    const activePath = logPath(store, mapId);
    if (!(await store.safeFs.exists({ path: activePath, mode: 'stat', purpose: 'map' }))) {
      return { map_id: mapId, rotated: false, part: null, events: 0, bytes: 0 };
    }
    const raw = await store.safeFs.readFile({
      path: activePath,
      mode: 'read',
      purpose: 'map',
    });
    // Nothing to rotate when the active file has no bytes. `bundle.events` is the
    // whole log (parts + days + active), so it stays non-zero after an interrupted
    // rotation is repaired — using it here would write an empty part.
    if (raw.length === 0) {
      return { map_id: mapId, rotated: false, part: null, events: 0, bytes: 0 };
    }

    const parts = (await listLogSegments(store, mapId)).filter((segment) => segment.kind === 'part');
    const nextIndex = (parts[parts.length - 1]?.index ?? 0) + 1;
    const name = `part-${String(nextIndex).padStart(6, '0')}.jsonl`;
    const partsDir = logPartsDir(store, mapId);
    await store.safeFs.mkdir({ path: partsDir, mode: 'write', purpose: 'map' });
    const partPath = join(partsDir, name);

    await store.safeFs.writeFileAtomic({ path: partPath, mode: 'write', purpose: 'map' }, raw);

    const written = await store.safeFs.readFile({
      path: partPath,
      mode: 'read',
      purpose: 'map',
    });
    if (!written.equals(raw)) {
      throw new LogError('LOG_INVALID', `log/${LOG_PARTS_DIR}/${name}`, 'rotated part does not match active file');
    }
    await store.safeFs.writeFileAtomic({ path: activePath, mode: 'write', purpose: 'map' }, '');

    return {
      map_id: mapId,
      rotated: true,
      part: `${LOG_PARTS_DIR}/${name}`,
      events: bundle.events.length,
      bytes: raw.length,
    };
  });
}

/**
 * Compress older parts; keeps the newest `keep` parts uncompressed.
 * Every compressed file is decompressed and byte-compared before the source is removed.
 */
export async function compressLog(
  store: MapStore,
  mapId: string,
  options: { keep?: number } = {},
): Promise<LogCompressReport> {
  return enqueue(store.dirFor(mapId), async () => {
    const codec = logCompressionCodec();
    const keep = Math.max(0, Math.trunc(options.keep ?? 1));
    const parts = (await listLogSegments(store, mapId)).filter(
      (segment) => segment.kind === 'part' && segment.codec === 'none',
    );
    parts.sort((a, b) => a.index - b.index);
    const targets = keep === 0 ? parts : parts.slice(0, Math.max(0, parts.length - keep));
    const compressed: string[] = [];
    const skipped: string[] = [];
    const partsDir = logPartsDir(store, mapId);

    for (const part of targets) {
      const raw = await store.safeFs.readFile({
        path: part.path,
        mode: 'read',
        purpose: 'map',
      });
      const name = `${part.name}.${codec === 'zstd' ? 'zst' : 'gz'}`;
      const targetPath = join(partsDir, name);

      // Crash window: the compressed file is written, then the source is removed. A
      // crash between the two leaves both on disk. Re-encoding would produce a second
      // compressed copy of the same part (same content, different bytes if the codec
      // is non-deterministic), and `loadLogEvents` would then read the events twice.
      //
      // So an existing target is verified instead of overwritten: if it decodes to the
      // source bytes, only the removal is missing and is finished here.
      let alreadyCompressed = false;
      try {
        const existing = await store.safeFs.readFile({
          path: targetPath,
          mode: 'read',
          purpose: 'map',
        });
        alreadyCompressed = decodeSegment(existing, codec).equals(raw);
        if (!alreadyCompressed) {
          throw new LogError(
            'LOG_INVALID',
            `log/${LOG_PARTS_DIR}/${name}`,
            'compressed part exists but does not match its source',
          );
        }
      } catch (error) {
        if (error instanceof LogError) throw error;
        // No target yet: this is the normal path.
        alreadyCompressed = false;
      }

      if (!alreadyCompressed) {
        const encoded = encodeSegment(raw, codec);
        await store.safeFs.writeFileAtomic(
          { path: targetPath, mode: 'write', purpose: 'map' },
          encoded,
        );
        const roundTrip = decodeSegment(
          await store.safeFs.readFile({ path: targetPath, mode: 'read', purpose: 'map' }),
          codec,
        );
        if (!roundTrip.equals(raw)) {
          throw new LogError('LOG_INVALID', `log/${LOG_PARTS_DIR}/${name}`, 'compressed part failed round-trip check');
        }
      }
      // Remove the source only once the compressed copy is known good.
      await store.safeFs.remove({ path: part.path, mode: 'write', purpose: 'map' });
      compressed.push(`${LOG_PARTS_DIR}/${name}`);
    }

    for (const part of parts) {
      if (!targets.includes(part)) skipped.push(`${LOG_PARTS_DIR}/${part.name}`);
    }
    return { map_id: mapId, codec, compressed, skipped };
  });
}

function matchesQuery(event: LogEvent, query: LogQuery): boolean {
  if (query.type !== undefined) {
    const types = Array.isArray(query.type) ? query.type : [query.type];
    if (!types.includes(event.type)) return false;
  }
  if (query.since !== undefined && event.t < query.since) return false;
  if (query.until !== undefined && event.t > query.until) return false;
  if (query.afterSeq !== undefined && event.seq <= query.afterSeq) return false;
  return true;
}

export async function listLogEvents(
  store: MapStore,
  mapId: string,
  query: LogQuery = {},
): Promise<LogBundle> {
  const bundle = await loadLogEvents(store, mapId);
  const filtered = bundle.events.filter((event) => matchesQuery(event, query));
  const events =
    query.limit === undefined
      ? filtered
      : filtered.slice(0, Math.max(0, Math.trunc(query.limit)));
  return { ...bundle, events };
}

export async function tailLogEvents(
  store: MapStore,
  mapId: string,
  limit = 20,
): Promise<LogBundle> {
  const bundle = await loadLogEvents(store, mapId);
  const count = Math.max(0, Math.trunc(limit));
  return {
    ...bundle,
    events: count === 0 ? [] : bundle.events.slice(-count),
  };
}

export async function verifyLog(store: MapStore, mapId: string): Promise<LogVerifyReport> {
  const segments = await listLogSegments(store, mapId);
  const bundle = await loadLogEvents(store, mapId);
  const first = bundle.events[0];
  const last = bundle.events[bundle.events.length - 1];
  return {
    ok: bundle.issues.length === 0,
    map_id: mapId,
    present: bundle.present,
    events: bundle.events.length,
    first_seq: first?.seq ?? null,
    last_seq: last?.seq ?? null,
    last_t: last?.t ?? null,
    segments: segments.length,
    compressed: segments.filter((segment) => segment.codec !== 'none').length,
    ...(segments.some((segment) => segment.kind === 'day')
      ? { days: segments.filter((segment) => segment.kind === 'day').length }
      : {}),
    issues: bundle.issues,
  };
}
