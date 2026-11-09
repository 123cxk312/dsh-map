import { join } from 'node:path';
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

const appendQueues = new Map<string, Promise<void>>();

function enqueue<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = appendQueues.get(key) ?? Promise.resolve();
  const task = previous.then(run, run);
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  appendQueues.set(key, tail);
  return task.finally(() => {
    if (appendQueues.get(key) === tail) appendQueues.delete(key);
  });
}

export function logDir(store: MapStore, mapId: string): string {
  return join(store.dirFor(mapId), LOG_DIR);
}

export function logPath(store: MapStore, mapId: string): string {
  return join(logDir(store, mapId), LOG_FILE);
}

function parseLines(
  text: string,
  mapId: string,
): { events: LogEvent[]; issues: LogIssue[] } {
  const events: LogEvent[] = [];
  const issues: LogIssue[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.length === 0) continue;
    const path = `log/${LOG_FILE}:${index + 1}`;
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

export async function loadLogEvents(store: MapStore, mapId: string): Promise<LogBundle> {
  const path = logPath(store, mapId);
  const present = await store.safeFs.exists({ path, mode: 'stat', purpose: 'map' });
  if (!present) {
    return { map_id: mapId, present: false, events: [], issues: [] };
  }
  const raw = await store.safeFs.readFile({ path, mode: 'read', purpose: 'map' });
  const parsed = parseLines(raw.toString('utf8'), mapId);
  const issues = [...parsed.issues, ...logEventIssues(parsed.events, mapId)];
  return {
    map_id: mapId,
    present: true,
    events: parsed.events,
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
    issues: bundle.issues,
  };
}
