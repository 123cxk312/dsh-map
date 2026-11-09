import type { DynActor, DynActorKind, DynState } from '../core/hash/types.ts';
import type { MapStore } from './store.ts';
import { loadDynState, updateDynState } from './dyn-store.ts';
import { listVarIds, writeVar } from './var-store.ts';
import {
  parseVarPatch,
  type VarEntityGroup,
  type VarPatch,
  type VarScope,
  type VarWhen,
} from './var.ts';
import type { BaseMap } from './types.ts';

export class DynPromotionError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(code: string, path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'DynPromotionError';
    this.code = code;
    this.path = path;
  }
}

export interface DynPromoteOptions {
  readonly varId: string;
  readonly when: VarWhen;
  readonly scope?: VarScope;
  readonly priority?: number;
  readonly group?: VarEntityGroup;
  readonly name?: string;
}

export interface DynPromoteResult {
  readonly map_id: string;
  readonly actor: DynActor;
  readonly var_id: string;
  readonly group: VarEntityGroup;
  readonly path: string;
  readonly patch: VarPatch;
}

const GROUP_BY_KIND: Readonly<Partial<Record<DynActorKind, VarEntityGroup>>> = {
  npc: 'pois',
  obstacle: 'hazards',
  resource: 'resources',
  item: 'pois',
  event: 'objectives',
  hazard: 'hazards',
};

function groupForKind(kind: DynActorKind): VarEntityGroup | undefined {
  return GROUP_BY_KIND[kind];
}

function baseReservedIds(base: BaseMap): Set<string> {
  const ids = new Set<string>();
  for (const value of Object.values(base.entities)) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (item !== null && typeof item === 'object' && 'id' in item) {
        ids.add(String((item as { id: unknown }).id));
      }
    }
  }
  for (const region of base.layers.regions ?? []) ids.add(region.id);
  for (const choke of base.derived?.chokes ?? []) ids.add(choke.id);
  for (const route of base.derived?.routes ?? []) ids.add(route.id);
  return ids;
}

function assertPromotable(actor: DynActor, base: BaseMap): VarEntityGroup {
  const group = groupForKind(actor.kind);
  if (group === undefined) {
    throw new DynPromotionError(
      'DYN_PROMOTE_UNSUPPORTED',
      actor.id,
      `kind ${actor.kind} cannot be promoted to VAR`,
    );
  }
  if (baseReservedIds(base).has(actor.id)) {
    throw new DynPromotionError(
      'DYN_PROMOTE_CONFLICT',
      actor.id,
      `actor id ${actor.id} already exists in BASE`,
    );
  }
  return group;
}

export async function promoteDynActor(
  store: MapStore,
  mapId: string,
  actorId: string,
  options: DynPromoteOptions,
): Promise<DynPromoteResult> {
  const loaded = await store.load(mapId);
  const bundle = await loadDynState(store, mapId);
  if (bundle === undefined) {
    throw new DynPromotionError('DYN_NOT_FOUND', mapId, `no dyn/state.json for ${mapId}`);
  }
  const actor = bundle.state.actors.find((item) => item.id === actorId);
  if (actor === undefined) {
    throw new DynPromotionError('DYN_ACTOR_NOT_FOUND', actorId, `actor ${actorId} does not exist`);
  }
  const group = options.group ?? assertPromotable(actor, loaded.base);
  if (options.group !== undefined) {
    assertPromotable(actor, loaded.base);
  }
  const existingVars = await listVarIds(store, mapId);
  if (existingVars.includes(options.varId)) {
    throw new DynPromotionError(
      'DYN_PROMOTE_VAR_EXISTS',
      options.varId,
      `VAR ${options.varId} already exists`,
    );
  }
  const entity = {
    id: actor.id,
    pos: actor.pos,
    kind: actor.kind,
    ...(options.name === undefined ? {} : { name: options.name }),
    audit: {
      source: 'manual',
      confidence: actor.conf ?? 1,
      version: 1,
      evidence: `dyn:${mapId}:rev${bundle.state.rev}`,
    },
  };
  const patch = parseVarPatch(
    {
      schema: 'dsh-map/var/1',
      var_id: options.varId,
      map_id: mapId,
      scope: options.scope ?? 'quest',
      priority: options.priority ?? 10,
      when: options.when,
      chunks: [],
      entities: [{ op: 'add', group, id: actor.id, entity }],
      portals: [],
      regions: [],
      meta: {
        source: 'human',
        confidence: actor.conf ?? 1,
        version: 1,
        reason: `promote DYN ${actor.id}`,
      },
    },
    mapId,
  );
  const path = await writeVar(store, patch);
  return { map_id: mapId, actor, var_id: patch.var_id, group, path, patch };
}

export interface DynDemoteResult {
  readonly state: DynState;
  readonly actor: DynActor;
  readonly changed: boolean;
}

export async function demoteDynActor(
  store: MapStore,
  mapId: string,
  actorId: string,
  options: { expectedRev?: number; now?: number } = {},
): Promise<DynDemoteResult> {
  const bundle = await loadDynState(store, mapId);
  if (bundle === undefined) {
    throw new DynPromotionError('DYN_NOT_FOUND', mapId, `no dyn/state.json for ${mapId}`);
  }
  const actor = bundle.state.actors.find((item) => item.id === actorId);
  if (actor === undefined) {
    throw new DynPromotionError('DYN_ACTOR_NOT_FOUND', actorId, `actor ${actorId} does not exist`);
  }
  if (actor.state === 'last_known' || actor.state === 'dead') {
    return { state: bundle.state, actor, changed: false };
  }
  const state = await updateDynState(
    store,
    mapId,
    [
      {
        op: 'update',
        id: actorId,
        actor: { ...actor, state: 'last_known' },
      },
    ],
    {
      ...(options.expectedRev === undefined ? {} : { expected_rev: options.expectedRev }),
      ...(options.now === undefined ? {} : { now: options.now }),
    },
  );
  return {
    state,
    actor: state.actors.find((item) => item.id === actorId) ?? actor,
    changed: true,
  };
}
