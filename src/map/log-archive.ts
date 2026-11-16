import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { LogEvent, LogEventType } from './log.ts';
import { LOG_EVENT_TYPES, validateLogEvent } from './log.ts';
import {
  listLogSegments,
  loadLogEvents,
  logDir,
  type LogSegment,
} from './log-store.ts';
import type { MapStore } from './store.ts';

export const LOG_DAYS_DIR = 'days';
export const LOG_SUMMARIES_DIR = 'summaries';

export interface DaySummary {
  readonly schema: 'dsh-map/log-summary/1';
  readonly map_id: string;
  readonly day: string;
  /** Inclusive seq range covered by this summary. */
  readonly first_seq: number;
  readonly last_seq: number;
  readonly first_t: number;
  readonly last_t: number;
  readonly events: number;
  readonly by_type: Readonly<Record<string, number>>;
  /** Counts used by the evaluation metrics in §3.4.8. */
  readonly metrics: {
    readonly route_requests: number;
    readonly route_results: number;
    readonly dyn_write: number;
    readonly dyn_expire: number;
    readonly conflicts: number;
    readonly errors: number;
    readonly degraded: number;
    readonly ai_test: number;
    readonly ai_label: number;
  };
  /** Segments whose events were folded into this summary. */
  readonly segments: readonly string[];
  /** SHA-256 of the canonical event lines that were summarised. */
  readonly events_hash: string;
  readonly created_at: number;
}

export interface ArchiveDayReport {
  readonly map_id: string;
  readonly day: string;
  readonly archived: boolean;
  readonly from_legacy: boolean;
  readonly events: number;
  readonly segments: readonly string[];
  readonly summary: DaySummary;
}

export interface ArchiveResult {
  readonly map_id: string;
  readonly days: readonly ArchiveDayReport[];
  readonly kept_segments: readonly string[];
  readonly removed_segments: readonly string[];
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ARCHIVED_SEGMENT = /^(?:part-\d{6}\.jsonl(?:\.(?:zst|gz))?|days\/\d{4}-\d{2}-\d{2}\.jsonl(?:\.(?:zst|gz))?)$/;

export function logDaysDir(store: MapStore, mapId: string): string {
  return join(logDir(store, mapId), LOG_DAYS_DIR);
}

export function logSummariesDir(store: MapStore, mapId: string): string {
  return join(logDir(store, mapId), LOG_SUMMARIES_DIR);
}

export function logDayPath(store: MapStore, mapId: string, day: string): string {
  if (!DAY_PATTERN.test(day)) throw new Error(`invalid log day: ${day}`);
  return join(logDaysDir(store, mapId), `${day}.jsonl`);
}

export function logSummaryPath(store: MapStore, mapId: string, day: string): string {
  if (!DAY_PATTERN.test(day)) throw new Error(`invalid log day: ${day}`);
  return join(logSummariesDir(store, mapId), `${day}.json`);
}

export function dayOf(t: number): string {
  return new Date(t * 1000).toISOString().slice(0, 10);
}

/** Group events by UTC day. */
export function groupByDay(events: readonly LogEvent[]): Map<string, LogEvent[]> {
  const days = new Map<string, LogEvent[]>();
  for (const event of events) {
    const day = dayOf(event.t);
    const list = days.get(day) ?? [];
    list.push(event);
    days.set(day, list);
  }
  // Events across a day boundary must stay ordered by seq inside each bucket.
  for (const list of days.values()) list.sort((a, b) => a.seq - b.seq);
  return days;
}

function hashLines(lines: readonly string[]): string {
  // SHA-256 over the exact JSONL text so a byte change is detectable.
  const hash = createHash('sha256');
  for (const line of lines) hash.update(line);
  return `sha256:${hash.digest('hex')}`;
}

export function summarizeDay(mapId: string, day: string): (events: readonly LogEvent[]) => DaySummary {
  return (events) => {
    const byType: Record<string, number> = {};
    for (const type of LOG_EVENT_TYPES) byType[type] = 0;
    for (const event of events) byType[event.type] = (byType[event.type] ?? 0) + 1;
    const first = events[0]!;
    const last = events[events.length - 1]!;
    return {
      schema: 'dsh-map/log-summary/1',
      map_id: mapId,
      day,
      first_seq: first.seq,
      last_seq: last.seq,
      first_t: first.t,
      last_t: last.t,
      events: events.length,
      by_type: byType,
      metrics: {
        route_requests: byType.route_request ?? 0,
        route_results: byType.route_result ?? 0,
        dyn_write: byType.dyn_write ?? 0,
        dyn_expire: byType.dyn_expire ?? 0,
        conflicts: byType.conflict ?? 0,
        errors: byType.error ?? 0,
        degraded: byType.degrade ?? 0,
        ai_test: byType.ai_test ?? 0,
        ai_label: byType.ai_label ?? 0,
      },
      segments: [],
      events_hash: hashLines(events.map((event) => `${JSON.stringify(event)}\n`)),
      created_at: Date.now() / 1000,
    };
  };
}

function summarizeDayEvents(
  mapId: string,
  day: string,
  events: readonly LogEvent[],
  segments: readonly string[],
): DaySummary {
  const byType: Record<string, number> = {};
  for (const type of LOG_EVENT_TYPES) byType[type] = 0;
  for (const event of events) byType[event.type] = (byType[event.type] ?? 0) + 1;
  const first = events[0]!;
  const last = events[events.length - 1]!;
  const hash = createHash('sha256');
  for (const event of events) hash.update(`${JSON.stringify(event)}\n`);
  return {
    schema: 'dsh-map/log-summary/1',
    map_id: mapId,
    day,
    first_seq: first.seq,
    last_seq: last.seq,
    first_t: first.t,
    last_t: last.t,
    events: events.length,
    by_type: byType,
    metrics: {
      route_requests: byType.route_request ?? 0,
      route_results: byType.route_result ?? 0,
      dyn_write: byType.dyn_write ?? 0,
      dyn_expire: byType.dyn_expire ?? 0,
      conflicts: byType.conflict ?? 0,
      errors: byType.error ?? 0,
      degraded: byType.degrade ?? 0,
      ai_test: byType.ai_test ?? 0,
      ai_label: byType.ai_label ?? 0,
    },
    segments,
    events_hash: `sha256:${hash.digest('hex')}`,
    created_at: Date.now() / 1000,
  };
}

async function readJson<T>(store: MapStore, path: string): Promise<T | undefined> {
  const raw = await store.safeFs.tryReadFile({ path, mode: 'read', purpose: 'map' });
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw.toString('utf8')) as T;
  } catch {
    throw new Error(`not valid JSON: ${path}`);
  }
}

export async function loadDaySummary(
  store: MapStore,
  mapId: string,
  day: string,
): Promise<DaySummary | undefined> {
  return readJson<DaySummary>(store, logSummaryPath(store, mapId, day));
}

export async function listDaySummaries(
  store: MapStore,
  mapId: string,
): Promise<DaySummary[]> {
  const dir = logSummariesDir(store, mapId);
  if (!(await store.safeFs.exists({ path: dir, mode: 'stat', purpose: 'map' }))) return [];
  const entries = await store.safeFs.readdir({ path: dir, mode: 'list', purpose: 'map' });
  const summaries: DaySummary[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const day = entry.name.slice(0, -'.json'.length);
    if (!DAY_PATTERN.test(day)) continue;
    const summary = await loadDaySummary(store, mapId, day);
    if (summary !== undefined) summaries.push(summary);
  }
  return summaries.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

function segmentDay(segment: LogSegment, events: readonly LogEvent[]): string | undefined {
  // Day archives are named after the newest event in the segment so a segment
  // is never split across two days.
  const newest = events[events.length - 1];
  return newest === undefined ? undefined : dayOf(newest.t);
}

/**
 * Archive closed segments by calendar day.
 *
 * Only sealed material is archived: the active `events.jsonl` and the newest
 * part stay live so appends keep working. `keepDays` leaves recent days in
 * `parts/` untouched; older days are concatenated into `days/<day>.jsonl`,
 * summarised into `summaries/<day>.json`, verified, and only then removed.
 */
/**
 * Read a day file's events, or `[]` when it does not exist yet.
 *
 * A day file that cannot be parsed is treated as absent for merging purposes — the
 * archive is about to rewrite it anyway, and failing the whole run over one torn line
 * would block archiving permanently. The events it held are lost; that is why the
 * file is written atomically in the first place.
 *
 * @param store - owning store.
 * @param dayPath - absolute path to `log/days/<date>.jsonl`.
 * @returns the events it contains, in file order.
 */
async function readExistingDay(store: MapStore, dayPath: string): Promise<LogEvent[]> {
  let raw: Buffer;
  try {
    raw = await store.safeFs.readFile({ path: dayPath, mode: 'read', purpose: 'map' });
  } catch {
    return [];
  }
  const events: LogEvent[] = [];
  for (const line of raw.toString('utf8').split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      events.push(validateLogEvent(JSON.parse(line), undefined));
    } catch {
      // A torn or invalid line cannot be merged; skip it.
    }
  }
  return events;
}

export async function archiveLogDays(
  store: MapStore,
  mapId: string,
  options: {
    /** Days to leave in parts/, newest first. Default 0 (archive everything sealed). */
    readonly keepDays?: number;
    /**
     * Number of newest parts to keep live so appends never stall. Default 1:
     * the newest part is the write buffer until the next rotation.
     */
    readonly keepParts?: number;
    /** Also archive the active file (rotates first). Default false. */
    readonly includeActive?: boolean;
    readonly now?: number;
  } = {},
): Promise<ArchiveResult> {
  const keepDays = Math.max(0, Math.trunc(options.keepDays ?? 0));
  const keepParts = Math.max(0, Math.trunc(options.keepParts ?? 1));
  const now = options.now ?? Date.now() / 1000;
  const bundle = await loadLogEvents(store, mapId);
  if (bundle.issues.length > 0) {
    throw new Error(`refusing to archive an invalid log: ${bundle.issues[0]!.message}`);
  }
  const segments = (await listLogSegments(store, mapId)).filter(
    (segment) => segment.kind === 'part',
  );
  const newestCount = Math.min(keepParts, segments.length);
  const newest = new Set(segments.slice(segments.length - newestCount).map((segment) => segment.rel));

  const cutoffDay = dayOf(now - keepDays * 24 * 60 * 60);
  const byDay = groupByDay(bundle.events);
  const days: ArchiveDayReport[] = [];
  const removed: string[] = [];
  const keptSegments: string[] = [];

  for (const segment of segments) {
    if (newest.has(segment.rel)) {
      keptSegments.push(segment.rel);
      continue;
    }
    // Read just this segment so one bad segment cannot block the others.
    const part = await loadLogEvents(store, mapId, { segment: segment.rel });
    if (part.issues.length > 0) {
      keptSegments.push(segment.rel);
      continue;
    }
    const day = segmentDay(segment, part.events);
    if (day === undefined) {
      removed.push(segment.rel);
      continue;
    }
    if (day > cutoffDay) {
      keptSegments.push(segment.rel);
      continue;
    }
    const dayEvents = byDay.get(day) ?? [];
    days.push({
      map_id: mapId,
      day,
      archived: true,
      from_legacy: false,
      events: part.events.length,
      segments: [segment.rel],
      summary: summarizeDayEvents(mapId, day, dayEvents, [segment.rel]),
    });
  }

  // Merge per-day parts into one day file plus one summary.
  const merged = new Map<string, { events: LogEvent[]; segments: string[] }>();
  for (const report of days) {
    const target = merged.get(report.day) ?? { events: [], segments: [] };
    const part = await loadLogEvents(store, mapId, { segment: report.segments[0]! });
    target.events.push(...part.events);
    target.segments.push(...report.segments);
    merged.set(report.day, target);
  }

  const daysDir = logDaysDir(store, mapId);
  const summariesDir = logSummariesDir(store, mapId);
  const reports: ArchiveDayReport[] = [];
  for (const [day, bucket] of merged) {
    const dayPath = logDayPath(store, mapId, day);
    // A day can be archived more than once: parts rotate throughout the day, and each
    // retention/archive run files what it finds. Writing the file unconditionally
    // replaced the earlier archive, so the day's history shrank to whatever the latest
    // run happened to contain. Merge by seq instead, keeping the first copy of a seq.
    const existingEvents = await readExistingDay(store, dayPath);
    const bySeq = new Map<number, LogEvent>();
    for (const event of [...existingEvents, ...bucket.events]) {
      if (!bySeq.has(event.seq)) bySeq.set(event.seq, event);
    }
    const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    const text = events.map((event) => `${JSON.stringify(event)}\n`).join('');
    await store.safeFs.mkdir({ path: daysDir, mode: 'write', purpose: 'map' });
    await store.safeFs.writeFileAtomic({ path: dayPath, mode: 'write', purpose: 'map' }, text);
    // Verify the day file holds exactly the archived events.
    const readBack = await store.safeFs.readFile({ path: dayPath, mode: 'read', purpose: 'map' });
    const expected = Buffer.from(text, 'utf8');
    if (!readBack.equals(expected)) {
      throw new Error(`archived day ${day} failed round-trip check`);
    }
    const summary = summarizeDayEvents(mapId, day, events, bucket.segments);
    await store.safeFs.mkdir({ path: summariesDir, mode: 'write', purpose: 'map' });
    await store.safeFs.writeFileAtomic(
      { path: logSummaryPath(store, mapId, day), mode: 'write', purpose: 'map' },
      `${JSON.stringify(summary, null, 2)}\n`,
    );
    for (const rel of bucket.segments) removed.push(rel);
    reports.push({
      map_id: mapId,
      day,
      archived: true,
      from_legacy: false,
      events: bucket.events.length,
      segments: bucket.segments,
      summary,
    });
  }

  // Delete only after every day file verified.
  for (const rel of removed) {
    const path = join(logDir(store, mapId), ...rel.split('/'));
    await store.safeFs.remove({ path, mode: 'write', purpose: 'map' });
  }

  return {
    map_id: mapId,
    days: reports.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    kept_segments: keptSegments.sort(),
    removed_segments: removed.sort(),
  };
}

/** A day file plus summary is considered archived and immutable. */
export function isArchivedSegment(rel: string): boolean {
  return ARCHIVED_SEGMENT.test(rel);
}

export function summariseMetrics(summaries: readonly DaySummary[]): {
  days: number;
  events: number;
  route_requests: number;
  route_results: number;
  route_success_rate: number;
  conflicts: number;
  errors: number;
  dyn_write: number;
  dyn_expire: number;
  first_day: string | null;
  last_day: string | null;
} {
  const totals = {
    days: summaries.length,
    events: 0,
    route_requests: 0,
    route_results: 0,
    conflicts: 0,
    errors: 0,
    dyn_write: 0,
    dyn_expire: 0,
  };
  for (const summary of summaries) {
    totals.events += summary.events;
    totals.route_requests += summary.metrics.route_requests;
    totals.route_results += summary.metrics.route_results;
    totals.conflicts += summary.metrics.conflicts;
    totals.errors += summary.metrics.errors;
    totals.dyn_write += summary.metrics.dyn_write;
    totals.dyn_expire += summary.metrics.dyn_expire;
  }
  return {
    ...totals,
    route_success_rate:
      totals.route_requests === 0 ? 0 : totals.route_results / totals.route_requests,
    first_day: summaries[0]?.day ?? null,
    last_day: summaries[summaries.length - 1]?.day ?? null,
  };
}

export type { LogEventType };
