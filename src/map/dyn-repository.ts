import type { DynState } from '../core/hash/types.ts';
import type { ApplyDynOptions, DynUpdate } from './dyn-facts.ts';
import {
  loadJsonDynState,
  resolveDynBackend,
  updateJsonDynState,
  writeJsonDynState,
  type DynBundle,
} from './dyn-store.ts';
import {
  applySqliteDynUpdates,
  loadSqliteDynState,
  writeSqliteDynState,
} from './dyn-sqlite.ts';
import type { MapStore } from './store.ts';

export type DynRepositoryKind = 'json' | 'sqlite';

/**
 * Local storage-neutral DYN access. SQLite is the database-first backend;
 * JSON remains readable for migration and portable exports.
 */
export interface DynRepository {
  readonly mapId: string;
  readonly backend: DynRepositoryKind;
  load(): Promise<DynBundle | undefined>;
  /** Atomic multi-actor transaction with optimistic version checks. */
  apply(updates: readonly DynUpdate[], options?: ApplyDynOptions): Promise<DynState>;
  /** Full replacement used by migration/import/upgrade. */
  replace(
    state: DynState,
    assets: Readonly<Record<string, Uint8Array>>,
    options?: { expected_rev?: number },
  ): Promise<DynState>;
}

export class JsonDynRepository implements DynRepository {
  readonly backend = 'json' as const;
  readonly mapId: string;
  private readonly store: MapStore;

  constructor(store: MapStore, mapId: string) {
    this.store = store;
    this.mapId = mapId;
  }

  load(): Promise<DynBundle | undefined> {
    return loadJsonDynState(this.store, this.mapId);
  }

  apply(updates: readonly DynUpdate[], options: ApplyDynOptions = {}): Promise<DynState> {
    return updateJsonDynState(this.store, this.mapId, updates, options);
  }

  replace(
    state: DynState,
    assets: Readonly<Record<string, Uint8Array>>,
    options: { expected_rev?: number } = {},
  ): Promise<DynState> {
    return writeJsonDynState(this.store, this.mapId, state, assets, {
      ...(options.expected_rev === undefined
        ? {}
        : { expectedRev: options.expected_rev }),
    });
  }
}

export class SqliteDynRepository implements DynRepository {
  readonly backend = 'sqlite' as const;
  readonly mapId: string;
  private readonly store: MapStore;

  constructor(store: MapStore, mapId: string) {
    this.store = store;
    this.mapId = mapId;
  }

  load(): Promise<DynBundle | undefined> {
    return loadSqliteDynState(this.store, this.mapId);
  }

  apply(updates: readonly DynUpdate[], options: ApplyDynOptions = {}): Promise<DynState> {
    return applySqliteDynUpdates(this.store, this.mapId, updates, options);
  }

  replace(
    state: DynState,
    assets: Readonly<Record<string, Uint8Array>>,
    options: { expected_rev?: number } = {},
  ): Promise<DynState> {
    return writeSqliteDynState(this.store, this.mapId, state, assets, {
      ...(options.expected_rev === undefined
        ? {}
        : { expectedRev: options.expected_rev }),
    });
  }
}

export async function createDynRepository(
  store: MapStore,
  mapId: string,
): Promise<DynRepository> {
  const backend = await resolveDynBackend(store, mapId);
  return backend === 'sqlite'
    ? new SqliteDynRepository(store, mapId)
    : new JsonDynRepository(store, mapId);
}
