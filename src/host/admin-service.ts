/**
 * The plain implementation behind the settings-page Remote.
 *
 * This class is the whole business surface of the page: reads come from
 * `MapAdmin`, writes from `MapAdminActions`. It has no Cordis and no Typert
 * dependency, so tests construct it directly and the CLI never reaches it.
 *
 * `admin-remote.ts` wraps it in the service the Gateway calls; the wrapper
 * only adds the `typertRemote` binding and the Cordis service registration.
 */

import { MapAdmin } from './admin.ts';
import { MapAdminActions } from './admin-actions.ts';
import type { MapStore } from '../map/store.ts';
import type { MapSummary } from '../map/types.ts';
import type {
  ImportPlan,
  ImportRequest,
  MapAdminOverview,
  MapDetailSummary,
  MapPreview,
  RollbackTarget,
  SelfCheckReport,
} from './admin.ts';
import type { ImportResult, RollbackResult } from './admin-actions.ts';

export interface FreezeSummary {
  readonly map_id: string;
  readonly hash: string;
  readonly freeze_hash: string;
  /** Which channel authorised the freeze. Decided by the host, never by the caller. */
  readonly authorization: string;
}

/**
 * One method per Remote endpoint, in the order the descriptors declare them.
 *
 * Methods are ordinary prototype methods: the Gateway resolves an endpoint by
 * reading the method off the receiver, so instance-assigned closures would not
 * be dispatchable.
 */
export class MapAdminServiceBase {
  protected readonly admin: MapAdmin;
  protected readonly actions: MapAdminActions;

  constructor(store: MapStore, options: { rootLabel?: string; version?: string } = {}) {
    this.admin = new MapAdmin(store, options);
    this.actions = new MapAdminActions(store);
  }

  overview(): Promise<MapAdminOverview> {
    return this.admin.overview();
  }

  maps(): Promise<MapSummary[]> {
    return this.admin.maps();
  }

  detail(mapId: string): Promise<MapDetailSummary> {
    return this.admin.detail(mapId);
  }

  card(mapId: string, scope?: string): Promise<string> {
    // The wire carries a free-form string; anything but `full` is `brief`.
    return this.admin.card(mapId, scope === 'full' ? 'full' : 'brief');
  }

  preview(mapId: string, view?: string): Promise<MapPreview> {
    return this.admin.preview(mapId, view);
  }

  planImport(request: ImportRequest): Promise<ImportPlan> {
    return this.actions.planImport(request);
  }

  commitImport(planId: string): Promise<ImportResult> {
    return this.actions.commitImport(planId);
  }

  rollbackTargets(mapId: string): Promise<RollbackTarget[]> {
    return this.admin.rollbackTargets(mapId);
  }

  rollback(mapId: string, targetHash: string): Promise<RollbackResult> {
    return this.actions.rollback(mapId, targetHash);
  }

  freeze(mapId: string): Promise<FreezeSummary> {
    return this.actions.freeze(mapId);
  }

  selfcheck(): Promise<SelfCheckReport> {
    return this.admin.selfcheck();
  }
}
