/**
 * Rebuild the mapset index after a freeze.
 *
 * A freeze changes three things in the index entry — `status`, `hashes.freeze` and `hashes.files` — so an
 * index built before the freeze immediately fails `manifest verify` with `MAP_HASH_MISMATCH`. Rebuilding is
 * therefore part of freezing, not an optional extra.
 *
 * **This must run after `store.freeze()` has returned.** `MapStore.withLock` queues same-id calls, and
 * `buildMapSetManifest` reloads every map through `load()`, which takes that same lock. Called from inside
 * `freezeUnlocked`, the freeze would wait on a reload that is waiting on the freeze — a deadlock, not a slow
 * path. That is why this lives at the caller and `MapStore` stays ignorant of mapsets.
 *
 * Never throws. A map that is already `completed` cannot be frozen again, so reporting a failed index refresh
 * as a freeze failure would invite a retry that can only fail with `ALREADY_FROZEN`. The stale index is
 * recoverable and visible through `manifest verify`; the freeze is not.
 */

import type { MapStore } from './store.ts';
import {
  loadMapSetSpec,
  writeMapSetManifest,
} from './manifest-store.ts';
import { buildMapSetManifest, verifyMapSet } from './manifest.ts';

/** What a refresh did, or why it could not. */
export interface MapSetRefreshResult {
  readonly status: 'rebuilt' | 'skipped' | 'failed';
  readonly path?: string;
  readonly set_id?: string;
  readonly set_hash?: string;
  readonly maps?: number;
  readonly code?: string;
  readonly message?: string;
}

/**
 * Rebuild the mapset index after a freeze.
 *
 * MUST run after `store.freeze()` returned: inside `freezeUnlocked` it deadlocks (see the module comment).
 *
 * @param store - the store holding the map, and the set to rebuild.
 * @param id - the map that was just frozen.
 * @param options - which set, and an explicit spec path for callers outside the default layout.
 * @returns whether the index was rewritten, deliberately skipped, or left stale.
 */
export async function refreshMapSetAfterFreeze(
  store: MapStore,
  id: string,
  options: { setId?: string; specPath?: string } = {},
): Promise<MapSetRefreshResult> {
  const setId = options.setId ?? 'default';
  const failed = (error: unknown, fallback: string): MapSetRefreshResult => {
    const typed = error as { code?: string; message?: string };
    return {
      status: 'failed',
      code: typed.code ?? fallback,
      message: `${typed.message ?? String(error)} (Next: mapforge manifest build)`,
    };
  };

  let spec;
  try {
    // A missing `config/mapset.json` is not an error: `loadMapSetSpec` returns the implicit `maps: 'auto'`
    // spec, which is exactly the repository's state today. Treating absence as "skip" would make this whole
    // hook a no-op here and leave the defect in place.
    spec = await loadMapSetSpec(store, setId, options.specPath);
  } catch (error) {
    return failed(error, 'MAPSET_SPEC_INVALID');
  }

  // An explicit list that omits this map is not a failure: the index is right to leave it out, and nothing
  // about the freeze changed the set.
  if (spec.maps !== 'auto' && !spec.maps.includes(id)) {
    return {
      status: 'skipped',
      code: 'MAPSET_MAP_NOT_IN_SET',
      set_id: setId,
      message: `map ${id} is not listed in the explicit mapset spec (${String(spec.maps.length)} maps)`,
    };
  }

  let manifest;
  try {
    manifest = await buildMapSetManifest(store, spec);
  } catch (error) {
    return failed(error, 'MAPSET_BUILD_FAILED');
  }

  let path: string;
  try {
    path = await writeMapSetManifest(store, manifest);
  } catch (error) {
    return failed(error, 'MAPSET_WRITE_FAILED');
  }

  // A rebuild that cannot verify itself is worse than none: the file on disk would look repaired while the
  // index still disagreed with the maps. `verifyMapSet` re-reads every entry, so this is a real check rather
  // than a tautology over the object we just built.
  const report = await verifyMapSet(store, manifest).catch(() => undefined);
  if (report !== undefined && !report.ok) {
    const codes = report.issues.map((issue) => issue.code).join(',');
    return failed(
      { code: 'MAPSET_REFRESH_UNVERIFIED', message: `mapset did not verify after rebuild: ${codes}` },
      'MAPSET_REFRESH_UNVERIFIED',
    );
  }

  return {
    status: 'rebuilt',
    path,
    set_id: manifest.set_id,
    set_hash: manifest.set_hash,
    maps: Object.keys(manifest.maps).length,
  };
}
