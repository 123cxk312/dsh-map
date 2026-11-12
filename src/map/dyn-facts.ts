import type {
  DynActor,
  DynActorKind,
  DynActorSource,
  DynActorState,
  DynFactSource,
  DynScope,
  DynState,
} from '../core/hash/types.ts';
import type { BaseMap } from './types.ts';

export const DYN_ACTOR_KINDS: readonly DynActorKind[] = [
  'player',
  'npc',
  'enemy',
  'ally',
  'obstacle',
  'resource',
  'item',
  'event',
  'hazard',
];

export const DYN_ACTOR_STATES: readonly DynActorState[] = [
  'current',
  'last_known',
  'inferred',
  'conflict',
  'dead',
];

export const DYN_FACT_SOURCES: readonly DynFactSource[] = [
  'vision',
  'import',
  'manual',
  'inferred',
];

export const DYN_SCOPES: readonly DynScope[] = ['match', 'save', 'session'];

const KIND_SET = new Set<string>(DYN_ACTOR_KINDS);
const STATE_SET = new Set<string>(DYN_ACTOR_STATES);
const SOURCE_SET = new Set<string>(DYN_FACT_SOURCES);
const SCOPE_SET = new Set<string>(DYN_SCOPES);
const HASH = /^sha256:[0-9a-f]{64}$/;

export class DynFactError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(code: string, path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'DynFactError';
    this.code = code;
    this.path = path;
  }
}

export interface DynFactView {
  readonly actor: DynActor;
  readonly state: DynActorState;
  readonly expired: boolean;
  readonly age?: number;
  readonly conf: number;
  readonly blocking: boolean;
}

export interface DynFactIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface DynUpdate {
  readonly op: 'add' | 'update' | 'remove';
  readonly id: string;
  readonly actor?: DynActor;
  readonly expected_version?: number;
}

export interface ApplyDynOptions {
  readonly expected_rev?: number;
  readonly now?: number;
  readonly source?: DynFactSource;
  /** Optional retry key for idempotent transactions (SQLite/HTTP backends). */
  readonly idempotency_key?: string;
}

/** dyn/1 stored geometry provenance on `source`; dyn/2 writes it to `origin`. */
export function actorOrigin(actor: DynActor): DynActorSource | undefined {
  if (actor.origin !== undefined) return actor.origin;
  if (actor.source !== undefined && typeof actor.source === 'object') return actor.source;
  return undefined;
}

/** Fact provenance is a string; dyn/1 `source` objects are geometry, not provenance. */
export function actorFactSource(actor: DynActor): DynFactSource | undefined {
  return typeof actor.source === 'string' ? actor.source : undefined;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function lastSeen(actor: DynActor): number | undefined {
  return actor.last_seen ?? actor.observed_at ?? actor.updated_at;
}

/**
 * Pure TTL projection. Reads never mutate the persisted state.
 * - within ttl: declared state
 * - ttl..2*ttl: last_known, confidence decays
 * - beyond 2*ttl: expired (callers usually filter it out)
 */
export function evaluateDynActor(actor: DynActor, now: number): DynFactView {
  const declared = actor.state ?? 'current';
  const conf = clamp01(actor.conf ?? 1);
  if (declared === 'dead') {
    return { actor, state: 'dead', expired: false, conf, blocking: false };
  }
  const seen = lastSeen(actor);
  if (actor.ttl === undefined || seen === undefined) {
    return {
      actor,
      state: declared,
      expired: false,
      conf,
      blocking: declared === 'current' && actor.blocking === true,
    };
  }
  const age = Math.max(0, now - seen);
  if (age <= actor.ttl) {
    return {
      actor,
      state: declared,
      expired: false,
      age,
      conf,
      blocking: declared === 'current' && actor.blocking === true,
    };
  }
  if (age <= actor.ttl * 2) {
    const decay = 1 - 0.5 * ((age - actor.ttl) / actor.ttl);
    return {
      actor,
      state: declared === 'inferred' ? 'inferred' : 'last_known',
      expired: false,
      age,
      conf: clamp01(conf * decay),
      blocking: false,
    };
  }
  return {
    actor,
    state: 'last_known',
    expired: true,
    age,
    conf: 0,
    blocking: false,
  };
}

export function evaluateDynActors(
  actors: readonly DynActor[],
  now: number,
  options: { includeExpired?: boolean } = {},
): DynFactView[] {
  const views = actors.map((actor) => evaluateDynActor(actor, now));
  return options.includeExpired === true ? views : views.filter((view) => !view.expired);
}

function issue(code: string, path: string, message: string): DynFactIssue {
  return { code, path, message };
}

function baseEntityIds(base: BaseMap): Set<string> {
  const ids = new Set<string>();
  for (const value of Object.values(base.entities)) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (item !== null && typeof item === 'object' && 'id' in item) {
        ids.add(String((item as { id: unknown }).id));
      }
    }
  }
  return ids;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Shape validation shared by writes, load and B-25. */
export function dynFactIssues(
  state: DynState,
  base?: BaseMap,
  walkable?: Uint8Array,
): DynFactIssue[] {
  const issues: DynFactIssue[] = [];
  if (state.schema !== 'dsh-map/dyn/1' && state.schema !== 'dsh-map/dyn/2') {
    issues.push(issue('DYN_FACT_SCHEMA', 'dyn.schema', `unknown dyn schema ${String(state.schema)}`));
  }
  if (state.schema === 'dsh-map/dyn/2' && state.dyn_hash !== undefined && !HASH.test(state.dyn_hash)) {
    issues.push(issue('DYN_FACT_HASH', 'dyn.dyn_hash', 'dyn_hash must be sha256:<64 lowercase hex>'));
  }
  const [width, height] = base?.coord.size ?? [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const staticIds = base === undefined ? undefined : baseEntityIds(base);
  const ids = new Set<string>();
  for (const [index, actor] of state.actors.entries()) {
    const path = `dyn.actors[${index}]`;
    if (typeof actor.id !== 'string' || actor.id.length === 0) {
      issues.push(issue('DYN_FACT_ID', `${path}.id`, 'actor id must be a non-empty string'));
    } else if (ids.has(actor.id)) {
      issues.push(issue('DYN_FACT_DUPLICATE_ID', `${path}.id`, `duplicate actor id ${actor.id}`));
    } else if (staticIds?.has(actor.id) === true) {
      issues.push(
        issue(
          'DYN_FACT_BASE_ID_COLLISION',
          `${path}.id`,
          `actor id ${actor.id} collides with a BASE entity`,
        ),
      );
      ids.add(actor.id);
    } else {
      ids.add(actor.id);
    }
    if (!KIND_SET.has(actor.kind)) {
      issues.push(issue('DYN_FACT_KIND', `${path}.kind`, `invalid actor kind ${String(actor.kind)}`));
    }
    if (actor.state !== undefined && !STATE_SET.has(actor.state)) {
      issues.push(issue('DYN_FACT_STATE', `${path}.state`, `invalid actor state ${String(actor.state)}`));
    }
    if (actor.conf !== undefined && (!finite(actor.conf) || actor.conf < 0 || actor.conf > 1)) {
      issues.push(issue('DYN_FACT_CONF', `${path}.conf`, 'conf must be a number in 0..1'));
    }
    if (actor.ttl !== undefined && (!finite(actor.ttl) || actor.ttl <= 0)) {
      issues.push(issue('DYN_FACT_TTL', `${path}.ttl`, 'ttl must be a positive number of seconds'));
    }
    for (const key of ['observed_at', 'last_seen', 'updated_at'] as const) {
      if (actor[key] !== undefined && (!finite(actor[key]) || actor[key] < 0)) {
        issues.push(issue('DYN_FACT_TIME', `${path}.${key}`, `${key} must be a non-negative number`));
      }
    }
    if (
      actor.observed_at !== undefined &&
      actor.last_seen !== undefined &&
      actor.last_seen < actor.observed_at
    ) {
      issues.push(issue('DYN_FACT_TIME', `${path}.last_seen`, 'last_seen must not precede observed_at'));
    }
    if (actor.version !== undefined && (!Number.isInteger(actor.version) || actor.version < 1)) {
      issues.push(issue('DYN_FACT_VERSION', `${path}.version`, 'version must be a positive integer'));
    }
    if (actor.blocking !== undefined && typeof actor.blocking !== 'boolean') {
      issues.push(issue('DYN_FACT_BLOCKING', `${path}.blocking`, 'blocking must be boolean'));
    }
    if (actor.scope !== undefined && !SCOPE_SET.has(actor.scope)) {
      issues.push(issue('DYN_FACT_SCOPE', `${path}.scope`, `invalid scope ${String(actor.scope)}`));
    }
    if (actor.zone !== undefined && (typeof actor.zone !== 'string' || actor.zone.length === 0)) {
      issues.push(issue('DYN_FACT_ZONE', `${path}.zone`, 'zone must be a non-empty string'));
    }
    if (actor.owner !== undefined && (typeof actor.owner !== 'string' || actor.owner.length === 0)) {
      issues.push(issue('DYN_FACT_OWNER', `${path}.owner`, 'owner must be a non-empty string'));
    }
    if (typeof actor.source === 'string') {
      if (!SOURCE_SET.has(actor.source)) {
        issues.push(issue('DYN_FACT_SOURCE', `${path}.source`, `invalid source ${actor.source}`));
      }
    } else if (actor.source !== undefined) {
      if (!isRecord(actor.source)) {
        issues.push(issue('DYN_FACT_SOURCE', `${path}.source`, 'source must be a fact source or legacy object'));
      } else if (state.schema === 'dsh-map/dyn/2') {
        issues.push(
          issue(
            'DYN_FACT_SOURCE',
            `${path}.source`,
            'dyn/2 stores geometry on origin; source must be a fact source string',
          ),
        );
      }
    }
    if (actor.payload !== undefined && !isRecord(actor.payload)) {
      issues.push(issue('DYN_FACT_PAYLOAD', `${path}.payload`, 'payload must be an object'));
    }
    const [x, y] = actor.pos;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
      issues.push(
        issue(
          'DYN_FACT_POS',
          `${path}.pos`,
          `actor ${actor.id} at ${x},${y} is outside ${width}x${height}`,
        ),
      );
      continue;
    }
    if (walkable !== undefined && walkable[y * width + x] !== 1) {
      issues.push(
        issue(
          'DYN_FACT_NOT_WALKABLE',
          `${path}.pos`,
          `actor ${actor.id} at ${x},${y} is not walkable`,
        ),
      );
    }
  }
  return issues;
}

function normalizeDyn2Actor(actor: DynActor): DynActor {
  if (actor.source === undefined || typeof actor.source === 'string') return actor;
  const { source, ...rest } = actor;
  return {
    ...rest,
    ...(actor.origin === undefined ? { origin: source } : {}),
  };
}

function assertNoConflict(message: string, path: string): never {
  throw new DynFactError('ERR_DYN_CONFLICT', path, message);
}

/**
 * Apply optimistic actor changes. Every write must carry the expected base rev
 * (and optionally the actor version). Nothing is written when a check fails.
 */
export function applyDynUpdates(
  state: DynState,
  updates: readonly DynUpdate[],
  options: ApplyDynOptions = {},
): DynState {
  if (options.expected_rev !== undefined && state.rev !== options.expected_rev) {
    assertNoConflict(
      `expected rev ${options.expected_rev}, found ${state.rev}`,
      'dyn.rev',
    );
  }
  const now = options.now ?? Date.now() / 1000;
  const actors = state.actors.map(normalizeDyn2Actor);
  const seen = new Set<string>();
  for (const update of updates) {
    if (seen.has(update.id)) {
      assertNoConflict(`actor ${update.id} is updated twice in one batch`, `dyn.${update.id}`);
    }
    seen.add(update.id);
    const found = actors.findIndex((actor) => actor.id === update.id);
    if (update.op === 'add') {
      if (found >= 0) assertNoConflict(`actor ${update.id} already exists`, `dyn.${update.id}`);
      if (update.actor === undefined) {
        throw new DynFactError('ERR_DYN_INVALID', `dyn.${update.id}`, 'add requires actor');
      }
      if (update.actor.id !== update.id) {
        throw new DynFactError(
          'ERR_DYN_INVALID',
          `dyn.${update.id}`,
          `actor id ${update.actor.id} does not match ${update.id}`,
        );
      }
      const seen = update.actor.last_seen ?? now;
      const nextActor = normalizeDyn2Actor(update.actor);
      actors.push({
        ...nextActor,
        id: update.id,
        state: update.actor.state ?? 'current',
        conf: update.actor.conf ?? 1,
        version: 1,
        observed_at: update.actor.observed_at ?? seen,
        last_seen: seen,
        updated_at: update.actor.updated_at ?? now,
        ...(update.actor.source === undefined && options.source !== undefined
          ? { source: options.source }
          : {}),
      });
      continue;
    }
    if (found < 0) assertNoConflict(`actor ${update.id} does not exist`, `dyn.${update.id}`);
    const current = actors[found]!;
    const currentVersion = current.version ?? 1;
    if (
      update.expected_version !== undefined &&
      update.expected_version !== currentVersion
    ) {
      assertNoConflict(
        `actor ${update.id} expected version ${update.expected_version}, found ${currentVersion}`,
        `dyn.${update.id}.version`,
      );
    }
    if (update.op === 'remove') {
      actors.splice(found, 1);
      continue;
    }
    if (update.actor === undefined) {
      throw new DynFactError('ERR_DYN_INVALID', `dyn.${update.id}`, 'update requires actor');
    }
    const patch = normalizeDyn2Actor(update.actor);
    actors[found] = {
      ...current,
      ...patch,
      id: update.id,
      state: patch.state ?? current.state ?? 'current',
      conf: patch.conf ?? current.conf ?? 1,
      version: currentVersion + 1,
      observed_at: patch.observed_at ?? current.observed_at ?? now,
      last_seen: now,
      updated_at: patch.updated_at ?? now,
      ...(patch.source === undefined && options.source !== undefined
        ? { source: options.source }
        : {}),
    };
  }
  const next: DynState = {
    ...state,
    schema: 'dsh-map/dyn/2',
    rev: state.rev + 1,
    actors,
    changes: state.changes,
    dyn_hash: undefined,
  };
  const issues = dynFactIssues(next);
  if (issues.length > 0) {
    throw new DynFactError(
      'ERR_DYN_INVALID',
      issues[0]!.path,
      issues[0]!.message,
    );
  }
  return next;
}

export function dynFactSummary(state: DynState, now: number): {
  readonly total: number;
  readonly active: number;
  readonly last_known: number;
  readonly expired: number;
  readonly players: number;
} {
  const views = evaluateDynActors(state.actors, now, { includeExpired: true });
  return {
    total: views.length,
    active: views.filter((view) => !view.expired && view.state === 'current').length,
    last_known: views.filter((view) => view.state === 'last_known').length,
    expired: views.filter((view) => view.expired).length,
    players: views.filter((view) => view.actor.kind === 'player').length,
  };
}

