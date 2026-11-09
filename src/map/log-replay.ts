import type {
  DynActor,
  DynActorKind,
  DynActorSource,
  DynActorState,
  DynFactSource,
  DynScope,
  HashString,
} from '../core/hash/types.ts';
import { computeRoute, type RouteResult } from '../nav/route.ts';
import { MapIndex, type PointRef } from '../query/index.ts';
import { evaluateDynActors, type DynFactView } from './dyn-facts.ts';
import { LogError, type LogBundle, type LogEvent } from './log.ts';
import { mergeVarSet } from './merge.ts';
import type { VarSet } from './var.ts';
import type { LoadedMap } from './types.ts';

export interface LogReplayOptions {
  /** Active VAR set merged read-only before DYN replay. */
  readonly varSet?: VarSet;
  /** Optional read-only route query on the replayed snapshot. */
  readonly route?: {
    readonly from?: PointRef;
    readonly to: PointRef;
  };
}

export interface LogReplayResult {
  readonly map_id: string;
  readonly at: number;
  readonly applied: number;
  readonly ignored: number;
  readonly last_seq: number | null;
  readonly actors: readonly DynActor[];
  readonly facts: readonly DynFactView[];
  readonly active_vars: readonly string[];
  readonly var_set_hash?: HashString;
  readonly route?: RouteResult;
  readonly route_error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function replayError(event: LogEvent, message: string): never {
  throw new LogError('LOG_REPLAY_INVALID', `event:${event.seq}`, message);
}

function actorFromPayload(
  event: LogEvent,
  payload: Record<string, unknown>,
  existing?: DynActor,
): DynActor {
  const id = typeof payload.id === 'string' ? payload.id : existing?.id;
  if (id === undefined || id.length === 0) replayError(event, 'dyn actor id is required');
  const kind = typeof payload.kind === 'string'
    ? (payload.kind as DynActorKind)
    : existing?.kind;
  if (kind === undefined) replayError(event, `dyn actor ${id} kind is required`);
  const pos =
    Array.isArray(payload.pos) && payload.pos.length === 2
      ? [Number(payload.pos[0]), Number(payload.pos[1])] as [number, number]
      : existing?.pos;
  if (pos === undefined || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) {
    replayError(event, `dyn actor ${id} pos is required`);
  }
  const source = payload.source;
  const sourceString =
    typeof source === 'string' ? (source as DynFactSource) : undefined;
  const origin = isRecord(payload.origin)
    ? (payload.origin as DynActorSource)
    : isRecord(source)
      ? (source as DynActorSource)
      : existing?.origin;
  return {
    id,
    kind,
    pos,
    ...(typeof payload.state === 'string'
      ? { state: payload.state as DynActorState }
      : existing?.state === undefined
        ? {}
        : { state: existing.state }),
    ...(typeof payload.conf === 'number'
      ? { conf: payload.conf }
      : existing?.conf === undefined
        ? {}
        : { conf: existing.conf }),
    ...(typeof payload.ttl === 'number'
      ? { ttl: payload.ttl }
      : existing?.ttl === undefined
        ? {}
        : { ttl: existing.ttl }),
    ...(typeof payload.blocking === 'boolean'
      ? { blocking: payload.blocking }
      : existing?.blocking === undefined
        ? {}
        : { blocking: existing.blocking }),
    ...(typeof payload.version === 'number'
      ? { version: payload.version }
      : existing?.version === undefined
        ? {}
        : { version: existing.version }),
    ...(typeof payload.zone === 'string'
      ? { zone: payload.zone }
      : existing?.zone === undefined
        ? {}
        : { zone: existing.zone }),
    ...(typeof payload.owner === 'string'
      ? { owner: payload.owner }
      : existing?.owner === undefined
        ? {}
        : { owner: existing.owner }),
    ...(typeof payload.scope === 'string'
      ? { scope: payload.scope as DynScope }
      : existing?.scope === undefined
        ? {}
        : { scope: existing.scope }),
    ...(typeof payload.observed_at === 'number'
      ? { observed_at: payload.observed_at }
      : existing?.observed_at === undefined
        ? {}
        : { observed_at: existing.observed_at }),
    ...(typeof payload.last_seen === 'number'
      ? { last_seen: payload.last_seen }
      : existing?.last_seen === undefined
        ? {}
        : { last_seen: existing.last_seen }),
    ...(typeof payload.updated_at === 'number'
      ? { updated_at: payload.updated_at }
      : existing?.updated_at === undefined
        ? {}
        : { updated_at: existing.updated_at }),
    ...(isRecord(payload.sprite)
      ? { sprite: payload.sprite as unknown as NonNullable<DynActor['sprite']> }
      : existing?.sprite === undefined
        ? {}
        : { sprite: existing.sprite }),
    ...(sourceString === undefined ? {} : { source: sourceString }),
    ...(origin === undefined ? {} : { origin }),
  };
}

/**
 * Pure in-memory replay. It reads only; it never calls store.write/save and
 * never touches BASE, VAR or DYN files.
 */
export function replayLog(
  loaded: LoadedMap,
  log: LogBundle,
  at?: number,
  options: LogReplayOptions = {},
): LogReplayResult {
  if (log.issues.length > 0) {
    const first = log.issues[0]!;
    throw new LogError('LOG_INVALID', first.path, first.message);
  }
  if (log.map_id !== loaded.base.id) {
    throw new LogError(
      'LOG_MAP_MISMATCH',
      'log.map_id',
      `log ${log.map_id} does not match ${loaded.base.id}`,
    );
  }
  const events = [...log.events].sort((a, b) => a.seq - b.seq);
  const selected = at === undefined ? events : events.filter((event) => event.t <= at);
  const replayAt =
    at ??
    selected[selected.length - 1]?.t ??
    Date.now() / 1000;
  const actors = new Map<string, DynActor>();
  const activeVars = new Set<string>();
  let applied = 0;
  let ignored = 0;

  for (const event of selected) {
    const payload = event.payload ?? {};
    if (event.type === 'dyn_write' || event.type === 'entity_spawn') {
      const existing = typeof payload.id === 'string' ? actors.get(payload.id) : undefined;
      const actor = actorFromPayload(event, payload, existing);
      actors.set(actor.id, actor);
      applied++;
      continue;
    }
    if (event.type === 'entity_move') {
      if (typeof payload.id !== 'string') replayError(event, 'entity_move requires id');
      const existing = actors.get(payload.id);
      if (existing === undefined) {
        ignored++;
        continue;
      }
      const pos =
        Array.isArray(payload.to) && payload.to.length === 2
          ? [Number(payload.to[0]), Number(payload.to[1])] as [number, number]
          : Array.isArray(payload.pos) && payload.pos.length === 2
            ? [Number(payload.pos[0]), Number(payload.pos[1])] as [number, number]
            : undefined;
      if (pos === undefined || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) {
        replayError(event, 'entity_move requires to:[x,y]');
      }
      actors.set(existing.id, { ...existing, pos });
      applied++;
      continue;
    }
    if (event.type === 'entity_despawn' || event.type === 'dyn_expire') {
      if (typeof payload.id !== 'string') replayError(event, `${event.type} requires id`);
      actors.delete(payload.id);
      applied++;
      continue;
    }
    if (event.type === 'var_activate') {
      if (typeof payload.var_id !== 'string') replayError(event, 'var_activate requires var_id');
      activeVars.add(payload.var_id);
      applied++;
      continue;
    }
    if (event.type === 'var_deactivate') {
      if (typeof payload.var_id !== 'string') replayError(event, 'var_deactivate requires var_id');
      activeVars.delete(payload.var_id);
      applied++;
      continue;
    }
    ignored++;
  }

  const sorted = [...actors.values()].sort((a, b) => a.id.localeCompare(b.id));
  const facts = evaluateDynActors(sorted, replayAt, { includeExpired: true });
  const map =
    options.varSet === undefined ? loaded : mergeVarSet(loaded, options.varSet);
  let route: RouteResult | undefined;
  let routeError: string | undefined;
  if (options.route !== undefined) {
    const from =
      options.route.from ??
      sorted.find((actor) => actor.kind === 'player')?.id ??
      map.base.entities.spawns?.[0]?.id;
    if (from === undefined) {
      routeError = 'NO_START';
    } else {
      route = computeRoute(new MapIndex(map, { dyn: facts }), from, options.route.to);
    }
  }
  return {
    map_id: loaded.base.id,
    at: replayAt,
    applied,
    ignored,
    last_seq: selected[selected.length - 1]?.seq ?? null,
    actors: sorted,
    facts,
    active_vars: [...activeVars].sort(),
    ...(options.varSet === undefined ? {} : { var_set_hash: options.varSet.var_set_hash }),
    ...(route === undefined ? {} : { route }),
    ...(routeError === undefined ? {} : { route_error: routeError }),
  };
}
