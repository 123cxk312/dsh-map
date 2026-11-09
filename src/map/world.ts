import { hashCanonical, type HashString } from '../core/hash/index.ts';
import {
  dynFactSummary,
  evaluateDynActors,
  type DynFactView,
} from './dyn-facts.ts';
import { loadDynState, type DynBundle } from './dyn-store.ts';
import { mergeVarSet } from './merge.ts';
import { loadActiveVarSet } from './var-store.ts';
import type { VarContext, VarSet } from './var.ts';
import type { MapStore } from './store.ts';
import type { BaseMap, LoadedMap } from './types.ts';

export interface WorldSnapshot {
  readonly map: LoadedMap;
  readonly base: BaseMap;
  readonly dyn?: DynBundle;
  readonly dyn_hash: HashString | null;
  readonly facts: readonly DynFactView[];
  readonly player?: DynFactView;
  readonly now: number;
  readonly var_set_hash?: HashString;
  readonly snapshot_hash: HashString;
  readonly summary: {
    readonly actors: number;
    readonly active: number;
    readonly last_known: number;
    readonly expired: number;
    readonly players: number;
  };
}

export interface WorldSnapshotOptions {
  /** Unix seconds used for TTL projection. Defaults to now. */
  readonly now?: number;
  readonly dyn?: DynBundle;
  /** Pre-activated VAR set; BASE+VAR is merged read-only before DYN is overlaid. */
  readonly varSet?: VarSet;
  readonly context?: VarContext;
  readonly includeExpired?: boolean;
}

export function buildWorldSnapshot(
  map: LoadedMap,
  options: WorldSnapshotOptions = {},
): WorldSnapshot {
  const merged = options.varSet === undefined ? map : mergeVarSet(map, options.varSet);
  const dyn = options.dyn;
  const now = options.now ?? Date.now() / 1000;
  const facts =
    dyn === undefined
      ? []
      : evaluateDynActors(dyn.state.actors, now, {
          ...(options.includeExpired === undefined
            ? {}
            : { includeExpired: options.includeExpired }),
        });
  const player = facts.find((fact) => fact.actor.kind === 'player' && !fact.expired);
  const dynSummary = dyn === undefined ? undefined : dynFactSummary(dyn.state, now);
  const summary =
    dynSummary === undefined
      ? { actors: 0, active: 0, last_known: 0, expired: 0, players: 0 }
      : {
          actors: dynSummary.total,
          active: dynSummary.active,
          last_known: dynSummary.last_known,
          expired: dynSummary.expired,
          players: dynSummary.players,
        };
  return {
    map: merged,
    base: merged.base,
    ...(dyn === undefined ? {} : { dyn }),
    dyn_hash: dyn?.state.dyn_hash ?? null,
    facts,
    ...(player === undefined ? {} : { player }),
    now,
    ...(options.varSet === undefined ? {} : { var_set_hash: options.varSet.var_set_hash }),
    snapshot_hash: hashCanonical('dsh-map/world/1', {
      base_hash: merged.base.hash,
      var_set_hash: options.varSet?.var_set_hash ?? null,
      dyn_hash: dyn?.state.dyn_hash ?? null,
    }),
    summary,
  };
}

export async function loadWorldSnapshot(
  store: MapStore,
  mapId: string,
  options: WorldSnapshotOptions = {},
): Promise<WorldSnapshot> {
  const loaded = await store.load(mapId);
  const dyn = options.dyn ?? (await loadDynState(store, mapId));
  const varSet =
    options.varSet ??
    (options.context === undefined
      ? undefined
      : await loadActiveVarSet(store, mapId, options.context));
  return buildWorldSnapshot(loaded, {
    ...options,
    ...(dyn === undefined ? {} : { dyn }),
    ...(varSet === undefined ? {} : { varSet }),
  });
}

export function worldPlayerRef(snapshot: WorldSnapshot): string | undefined {
  if (snapshot.player !== undefined) return snapshot.player.actor.id;
  return snapshot.base.entities.spawns?.[0]?.id;
}
