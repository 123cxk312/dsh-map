/**
 * Host-side Remote receiver for the settings page.
 *
 * DSH's Gateway resolves a Remote endpoint by Cordis service key, then reads
 * the method off the *call receiver*. Two facts matter:
 *
 * 1. The endpoint must be registered in the Typert registry (see
 *    `admin-descriptors.ts`). That registration alone makes the endpoint
 *    callable; the registry is the authority on signature and codecs.
 * 2. The receiver must carry a `typertRemote` binding whose `service` is the
 *    live instance itself, plus the same service key and namespace the
 *    descriptor names. The Gateway validates all four fields on every dispatch.
 *
 * `TypertRemoteService` is DSH's convenience base that does (2) for you, but it
 * also drags the whole Typert runtime into this package. The binding is a
 * three-field frozen object, so it is written here directly instead — nothing
 * about it needs the runtime, and the CLI keeps zero DSH dependencies.
 */

import type { MapStore } from '../map/store.ts';
import { MapAdminServiceBase } from './admin-service.ts';
import { MAP_ADMIN_NAMESPACE, MAP_ADMIN_SERVICE_KEY } from './admin-descriptors.ts';

export interface RemoteServiceOptions {
  readonly rootLabel?: string;
  readonly version?: string;
}

/**
 * The service the Gateway calls.
 *
 * Every method is an ordinary prototype method: the Gateway does a plain
 * `Reflect.get` on the call receiver, so accessors or instance-assigned
 * closures would not be reachable.
 */
export class MapAdminService extends MapAdminServiceBase {
  /**
   * The visible binding the Gateway's source-mode discovery reads.
   *
   * `service` must be this exact instance — the Gateway compares it against
   * `originalOf(receiver)` after Cordis' tracing proxy is unwrapped.
   */
  readonly typertRemote = Object.freeze({
    service: this,
    serviceKey: MAP_ADMIN_SERVICE_KEY,
    namespace: MAP_ADMIN_NAMESPACE,
  });
}

/**
 * Build the receiver for one store.
 *
 * Constructed inside the `typert` injection so its host fiber owns the
 * registration: when the settings backend unloads, `ctx.provide` removes the
 * service and the register call removes the endpoints together.
 */
export function createMapAdminService(
  store: MapStore,
  options: RemoteServiceOptions = {},
): MapAdminService {
  return new MapAdminService(store, options);
}
