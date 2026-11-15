export const LOG_VERSION = 1 as const;
export const LOG_DIR = 'log';
export const LOG_FILE = 'events.jsonl';

export const LOG_EVENT_TYPES = [
  'map_load',
  'map_unload',
  'var_activate',
  'var_deactivate',
  'dyn_write',
  'dyn_expire',
  'entity_spawn',
  'entity_move',
  'entity_despawn',
  'poi_discover',
  'route_request',
  'route_result',
  'action_result',
  'ai_test',
  'ai_label',
  'profile_change',
  'settings_change',
  'conflict',
  'error',
  'degrade',
] as const;

export type LogEventType = (typeof LOG_EVENT_TYPES)[number];

export const LOG_SOURCES = [
  'cli',
  'tool',
  'vision',
  'import',
  'manual',
  'system',
  'map',
  'nav',
] as const;

export type LogSource = (typeof LOG_SOURCES)[number];

export interface LogEvent {
  readonly seq: number;
  readonly t: number;
  readonly type: LogEventType;
  readonly map_id: string;
  readonly source: LogSource;
  readonly v: typeof LOG_VERSION;
  readonly session?: string;
  readonly actor?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface LogIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface LogBundle {
  readonly map_id: string;
  /**
   * Three states, matching DYN: "no log yet", "log read cleanly", and "log files
   * exist but could not be trusted". Reporting all non-empty cases as `present`
   * made a corrupt log look healthier than an empty one.
   */
  readonly status: 'missing' | 'ok' | 'error';
  /** Kept for existing callers: true for both `ok` and `error`. */
  readonly present: boolean;
  /** First problem, when `status` is `error`. */
  readonly error?: string;
  readonly events: readonly LogEvent[];
  readonly issues: readonly LogIssue[];
}

export interface LogVerifyReport {
  readonly ok: boolean;
  readonly map_id: string;
  readonly present: boolean;
  readonly events: number;
  readonly first_seq: number | null;
  readonly last_seq: number | null;
  readonly last_t: number | null;
  /** Number of physical files read (parts + active). */
  readonly segments?: number;
  /** Number of compressed segments among `segments`. */
  readonly compressed?: number;
  /** Number of archived day files among `segments` (0 omitted when absent). */
  readonly days?: number;
  readonly issues: readonly LogIssue[];
}

const TYPE_SET = new Set<string>(LOG_EVENT_TYPES);
const SOURCE_SET = new Set<string>(LOG_SOURCES);

/** Type-specific payload keys required by the first LOG version. */
const REQUIRED_PAYLOAD: Readonly<Record<LogEventType, readonly string[]>> = {
  map_load: ['version', 'hash'],
  map_unload: [],
  var_activate: ['var_id'],
  var_deactivate: ['var_id'],
  dyn_write: ['id'],
  dyn_expire: ['id'],
  entity_spawn: ['id'],
  entity_move: ['id'],
  entity_despawn: ['id'],
  poi_discover: ['id'],
  route_request: ['from', 'to'],
  route_result: ['route_id'],
  action_result: ['action'],
  ai_test: ['test'],
  ai_label: ['id', 'label'],
  profile_change: ['old', 'new'],
  settings_change: ['key'],
  conflict: ['entity_id', 'field'],
  error: ['code'],
  degrade: ['reason'],
};

export class LogError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(code: string, path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'LogError';
    this.code = code;
    this.path = path;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new LogError('LOG_INVALID', path, message);
}

export function validateLogEvent(value: unknown, expectedMapId?: string): LogEvent {
  if (!isRecord(value)) fail('event', 'event must be an object');
  if (value.v !== LOG_VERSION) fail('v', `v must be ${LOG_VERSION}`);
  if (!Number.isInteger(value.seq) || (value.seq as number) < 1) {
    fail('seq', 'seq must be a positive integer');
  }
  if (typeof value.t !== 'number' || !Number.isFinite(value.t) || value.t < 0) {
    fail('t', 't must be a non-negative finite number');
  }
  if (typeof value.type !== 'string' || !TYPE_SET.has(value.type)) {
    fail('type', `type must be one of ${LOG_EVENT_TYPES.join('|')}`);
  }
  if (typeof value.map_id !== 'string' || value.map_id.length === 0) {
    fail('map_id', 'map_id must be a non-empty string');
  }
  if (expectedMapId !== undefined && value.map_id !== expectedMapId) {
    fail('map_id', `map_id ${value.map_id} does not match ${expectedMapId}`);
  }
  if (typeof value.source !== 'string' || !SOURCE_SET.has(value.source)) {
    fail('source', `source must be one of ${LOG_SOURCES.join('|')}`);
  }
  if (value.session !== undefined && (typeof value.session !== 'string' || value.session.length === 0)) {
    fail('session', 'session must be a non-empty string');
  }
  if (value.actor !== undefined && (typeof value.actor !== 'string' || value.actor.length === 0)) {
    fail('actor', 'actor must be a non-empty string');
  }
  if (value.payload !== undefined && !isRecord(value.payload)) {
    fail('payload', 'payload must be an object');
  }
  const payload = (value.payload ?? {}) as Record<string, unknown>;
  for (const key of REQUIRED_PAYLOAD[value.type as LogEventType]) {
    if (!(key in payload)) fail(`payload.${key}`, `${value.type} requires payload.${key}`);
  }
  return {
    seq: value.seq as number,
    t: value.t as number,
    type: value.type as LogEventType,
    map_id: value.map_id as string,
    source: value.source as LogSource,
    v: LOG_VERSION,
    ...(value.session === undefined ? {} : { session: value.session as string }),
    ...(value.actor === undefined ? {} : { actor: value.actor as string }),
    ...(value.payload === undefined ? {} : { payload: value.payload as Record<string, unknown> }),
  };
}

export function logEventIssues(
  events: readonly LogEvent[],
  expectedMapId?: string,
): LogIssue[] {
  const issues: LogIssue[] = [];
  let previous: LogEvent | undefined;
  for (const [index, event] of events.entries()) {
    const path = `events[${index}]`;
    if (event.map_id !== expectedMapId && expectedMapId !== undefined) {
      issues.push({
        code: 'LOG_MAP_MISMATCH',
        path: `${path}.map_id`,
        message: `map_id ${event.map_id} does not match ${expectedMapId}`,
      });
    }
    if (previous === undefined) {
      if (event.seq !== 1) {
        issues.push({
          code: 'LOG_SEQ_GAP',
          path: `${path}.seq`,
          message: `first event seq must be 1, found ${event.seq}`,
        });
      }
    } else if (event.seq !== previous.seq + 1) {
      issues.push({
        code: 'LOG_SEQ_GAP',
        path: `${path}.seq`,
        message: `seq ${event.seq} does not follow ${previous.seq}`,
      });
    }
    previous = event;
  }
  return issues;
}
