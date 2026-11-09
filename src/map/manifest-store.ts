import { dirname, join } from 'node:path';
import type { MapStore } from './store.ts';
import type { MapSetManifest, MapSetSpec } from './manifest.ts';

export const MAPSET_SCHEMA = 'dsh-map/mapset/1';
export const MAPSET_SPEC_SCHEMA = 'dsh-map/mapset-spec/1';
export const MAPSET_HASH_PROFILE = 'dsh-map/mapset/1';

export class MapSetError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MapSetError';
    this.code = code;
  }
}

export function mapSetPath(store: MapStore, setId = 'default'): string {
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(setId)) {
    throw new MapSetError('INVALID_MANIFEST', `invalid mapset id: ${setId}`);
  }
  return setId === 'default'
    ? join(store.root, 'mapset.json')
    : join(store.root, setId, 'mapset.json');
}

export function mapSetSpecPath(store: MapStore, setId = 'default'): string {
  const config = join(dirname(store.root), 'config');
  return setId === 'default'
    ? join(config, 'mapset.json')
    : join(config, `${setId}.mapset.json`);
}

export function assetRootPath(store: MapStore, root: string | undefined, id: string): string {
  return root === undefined
    ? join(dirname(store.root), 'config', 'assets', id)
    : join(dirname(store.root), root);
}

export async function loadMapSetSpec(
  store: MapStore,
  setId = 'default',
  explicitPath?: string,
): Promise<MapSetSpec> {
  const path = explicitPath ?? mapSetSpecPath(store, setId);
  const raw = await store.safeFs.tryReadFile({
    path,
    mode: 'read',
    purpose: 'config',
  });
  if (raw === undefined) {
    return {
      schema: MAPSET_SPEC_SCHEMA,
      set_id: setId,
      maps: 'auto',
      edges: [],
      assets: [],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new MapSetError('INVALID_MANIFEST', `mapset spec is not valid JSON: ${path}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MapSetError('INVALID_MANIFEST', 'mapset spec must be an object');
  }
  const spec = parsed as Partial<MapSetSpec>;
  if (spec.set_id !== undefined && spec.set_id !== setId) {
    throw new MapSetError(
      'INVALID_MANIFEST',
      `mapset spec set_id ${spec.set_id} does not match ${setId}`,
    );
  }
  return {
    schema: MAPSET_SPEC_SCHEMA,
    set_id: setId,
    maps: spec.maps ?? 'auto',
    edges: spec.edges ?? [],
    assets: spec.assets ?? [],
  };
}

export async function loadMapSetManifest(
  store: MapStore,
  setId = 'default',
  explicitPath?: string,
): Promise<MapSetManifest> {
  const path = explicitPath ?? mapSetPath(store, setId);
  const raw = await store.safeFs.tryReadFile({
    path,
    mode: 'read',
    purpose: 'map',
  });
  if (raw === undefined) {
    throw new MapSetError('MISSING_MANIFEST', `mapset manifest not found: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new MapSetError('INVALID_MANIFEST', `mapset manifest is not valid JSON: ${path}`);
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed as { schema?: unknown }).schema !== MAPSET_SCHEMA
  ) {
    throw new MapSetError('INVALID_MANIFEST', `mapset manifest schema must be ${MAPSET_SCHEMA}`);
  }
  return parsed as MapSetManifest;
}

export async function writeMapSetManifest(
  store: MapStore,
  manifest: MapSetManifest,
): Promise<string> {
  const path = mapSetPath(store, manifest.set_id);
  await store.safeFs.writeFileAtomic(
    { path, mode: 'write', purpose: 'map' },
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return path;
}
