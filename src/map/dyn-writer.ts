import type { DynState } from '../core/hash/types.ts';
import { updateDynState } from './dyn-store.ts';
import type { ApplyDynOptions, DynUpdate } from './dyn-facts.ts';
import type { MapStore } from './store.ts';

/**
 * Serializes DYN writes per map inside this process. Cross-process writes still
 * follow the project-wide single-writer rule.
 */
export class DynWriter {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly store: MapStore;

  constructor(store: MapStore) {
    this.store = store;
  }

  apply(
    mapId: string,
    updates: readonly DynUpdate[],
    options: ApplyDynOptions = {},
  ): Promise<DynState> {
    return this.enqueue(mapId, () => updateDynState(this.store, mapId, updates, options));
  }

  private enqueue<T>(mapId: string, run: () => Promise<T>): Promise<T> {
    const key = this.store.dirFor(mapId);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const task = previous.then(run, run);
    const tail = task.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    return task.finally(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
  }
}

export function createDynWriter(store: MapStore): DynWriter {
  return new DynWriter(store);
}
