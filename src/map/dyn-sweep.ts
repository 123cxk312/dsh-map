import type { DynActor, DynState } from '../core/hash/types.ts';
import { evaluateDynActors } from './dyn-facts.ts';
import { loadDynState, writeDynState } from './dyn-store.ts';
import type { MapStore } from './store.ts';

export interface DynSweepOptions {
  /** Unix seconds used for TTL projection. Defaults to now. */
  readonly at?: number;
}

export interface DynSweepResult {
  readonly state: DynState;
  readonly changed: boolean;
  readonly at: number;
  readonly removed: readonly string[];
  readonly updated: readonly DynActor[];
}

export async function sweepDynState(
  store: MapStore,
  mapId: string,
  options: DynSweepOptions = {},
): Promise<DynSweepResult | undefined> {
  const bundle = await loadDynState(store, mapId);
  if (bundle === undefined) return undefined;
  const at = options.at ?? Date.now() / 1000;
  const views = evaluateDynActors(bundle.state.actors, at, { includeExpired: true });
  const actors: DynActor[] = [];
  const removed: string[] = [];
  const updated: DynActor[] = [];
  for (const view of views) {
    if (view.expired) {
      removed.push(view.actor.id);
      continue;
    }
    const declared = view.actor.state ?? 'current';
    if (view.state !== declared) {
      // Keep the stored confidence as the base value; TTL decay is a read-time
      // projection. Persisting each decayed value would decay it repeatedly.
      const next: DynActor = { ...view.actor, state: view.state };
      actors.push(next);
      updated.push(next);
    } else {
      actors.push(view.actor);
    }
  }
  if (removed.length === 0 && updated.length === 0) {
    return { state: bundle.state, changed: false, at, removed, updated };
  }
  const next: DynState = {
    ...bundle.state,
    schema: 'dsh-map/dyn/2',
    rev: bundle.state.rev + 1,
    actors,
    dyn_hash: undefined,
  };
  const state = await writeDynState(store, mapId, next, bundle.assets, {
    expectedRev: bundle.state.rev,
  });
  return { state, changed: true, at, removed, updated };
}
