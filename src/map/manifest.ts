import { join } from 'node:path';
import {
  assertAcyclic,
  buildDependencyGraph,
  compareBoundaries,
  CyclicDependencyError,
  EdgeError,
  hashAsset,
  hashBase,
  hashBoundary,
  hashDeps,
  hashEffective,
  hashGeometry,
  hashManifest,
  hashMapSet,
  hashSeam,
  sealedHash,
  sha256Bytes,
  SeamMismatchError,
  validateEdgeSpec,
  type AssetMeta,
  type DependencyRef,
  type EdgeSide,
  type EdgeSpec,
  type HashParts,
  type HashString,
} from '../core/hash/index.ts';
import { contentHash, filesHash, hashProfileOf } from './hash.ts';
import { layersOf } from './layers.ts';
import { MapSetError, assetRootPath, loadMapSetManifest, loadMapSetSpec, writeMapSetManifest } from './manifest-store.ts';
import type { MapStore } from './store.ts';
import type { BinaryLayers } from './types.ts';

export const MAPSET_SCHEMA = 'dsh-map/mapset/1' as const;
export const MAPSET_HASH_PROFILE = 'dsh-map/mapset/1' as const;

export interface MapSetSpec {
  readonly schema: 'dsh-map/mapset-spec/1';
  readonly set_id: string;
  readonly maps: 'auto' | readonly string[];
  readonly edges: readonly EdgeSpec[];
  readonly assets: readonly AssetSpec[];
}

export interface AssetSpec {
  readonly id: string;
  readonly kind: string;
  /** Relative to the project root (directory containing maps/); default config/assets/<id>. */
  readonly root?: string;
  readonly files: readonly string[];
}

export interface MapSetManifest {
  readonly schema: 'dsh-map/mapset/1';
  readonly set_id: string;
  readonly hash_profile: 'dsh-map/mapset/1';
  readonly maps: Record<string, MapSetMapEntry>;
  readonly edges: Record<string, MapSetEdgeEntry>;
  readonly assets: Record<string, MapSetAssetEntry>;
  readonly set_hash: HashString;
  readonly manifest_hash: HashString;
}

export interface MapSetMapEntry {
  readonly id: string;
  readonly version: number;
  readonly status: 'draft' | 'completed';
  readonly hashes: HashParts;
  readonly chunk: { readonly size: [number, number]; readonly count: [number, number] };
  readonly coord: {
    readonly type: string;
    readonly size: [number, number];
    readonly origin: [number, number];
  };
  readonly dependencies: readonly DependencyRef[];
}

export interface MapSetEdgeEntry {
  readonly id: string;
  readonly a: EdgeSide;
  readonly b: EdgeSide;
  readonly transform: EdgeSpec['transform'];
  readonly match: EdgeSpec['match'];
  readonly edge_a: HashString;
  readonly edge_b: HashString;
  readonly seam_hash: HashString;
}

export interface MapSetAssetEntry {
  readonly id: string;
  readonly kind: string;
  readonly root: string;
  readonly asset_hash: HashString;
  readonly files: Record<string, HashString>;
}

export type MapSetIssueCode =
  | 'ERR_CYCLIC_DEPENDENCY'
  | 'MAP_HASH_MISMATCH'
  | 'MAP_FILES_HASH_MISMATCH'
  | 'EDGE_HASH_MISMATCH'
  | 'SEAM_MISMATCH'
  | 'ASSET_HASH_MISMATCH'
  | 'MISSING_MAP'
  | 'MISSING_ASSET'
  | 'SET_HASH_MISMATCH'
  | 'MANIFEST_HASH_MISMATCH'
  | 'INVALID_MANIFEST';

export interface MapSetIssue {
  readonly code: MapSetIssueCode;
  readonly path: string;
  readonly message: string;
  readonly cycle?: readonly string[];
  readonly expected?: string;
  readonly actual?: string;
}

export interface MapSetVerifyReport {
  readonly ok: boolean;
  readonly set_id: string;
  readonly set_hash: HashString;
  readonly manifest_hash: HashString;
  readonly maps_checked: number;
  readonly edges_checked: number;
  readonly assets_checked: number;
  readonly issues: MapSetIssue[];
}

interface LoadedEntry {
  readonly id: string;
  readonly loaded: Awaited<ReturnType<MapStore['load']>>;
  readonly layers: BinaryLayers;
  readonly hashes: HashParts;
  readonly dependencies: readonly DependencyRef[];
}

function issue(
  code: MapSetIssueCode,
  path: string,
  message: string,
  extra: Partial<MapSetIssue> = {},
): MapSetIssue {
  return { code, path, message, ...extra };
}

function requireMap(
  loaded: ReadonlyMap<string, LoadedEntry>,
  id: string,
  path: string,
): LoadedEntry {
  const entry = loaded.get(id);
  if (entry === undefined) {
    throw new MapSetError('MISSING_MAP', `${path}: map ${id} is missing`);
  }
  return entry;
}

function assetFiles(
  store: MapStore,
  spec: AssetSpec,
): Promise<{ root: string; bytes: Record<string, Uint8Array>; files: Record<string, HashString> }> {
  const root = (spec.root ?? join('config', 'assets', spec.id)).replace(/\\/g, '/');
  const rootPath = assetRootPath(store, spec.root, spec.id);
  return (async () => {
    const bytes: Record<string, Uint8Array> = {};
    const files: Record<string, HashString> = {};
    for (const name of [...spec.files].sort()) {
      const relative = name.replace(/\\/g, '/');
      const data = await store.safeFs.readFile({
        path: join(rootPath, relative),
        mode: 'read',
        purpose: 'config',
      });
      bytes[relative] = data;
      files[relative] = sha256Bytes(data);
    }
    return { root, bytes, files };
  })();
}

export async function buildMapSetManifest(
  store: MapStore,
  spec: MapSetSpec,
): Promise<MapSetManifest> {
  if (spec.schema !== 'dsh-map/mapset-spec/1') {
    throw new MapSetError('INVALID_MANIFEST', `invalid mapset spec schema: ${String(spec.schema)}`);
  }
  if (spec.maps !== 'auto' && !Array.isArray(spec.maps)) {
    throw new MapSetError('INVALID_MANIFEST', 'mapset spec maps must be "auto" or string[]');
  }
  if (!Array.isArray(spec.edges) || !Array.isArray(spec.assets)) {
    throw new MapSetError('INVALID_MANIFEST', 'mapset spec edges/assets must be arrays');
  }
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(spec.set_id)) {
    throw new MapSetError('INVALID_MANIFEST', `invalid mapset id: ${spec.set_id}`);
  }
  const listed = await store.listWithStatus();
  if (listed.degraded) {
    throw new MapSetError(
      listed.error?.code ?? 'MAP_STORE_DEGRADED',
      listed.error?.message ?? 'map store is degraded',
    );
  }
  const ids = spec.maps === 'auto' ? listed.maps.map((map) => map.id) : [...spec.maps];
  const uniqueIds = [...new Set(ids)].sort();
  if (uniqueIds.length === 0) {
    throw new MapSetError('INVALID_MANIFEST', 'mapset has no maps');
  }

  const assets: Record<string, MapSetAssetEntry> = {};
  for (const asset of [...spec.assets].sort((a, b) => a.id.localeCompare(b.id))) {
    const result = await assetFiles(store, asset);
    const meta: AssetMeta = { id: asset.id, kind: asset.kind };
    assets[asset.id] = {
      id: asset.id,
      kind: asset.kind,
      root: result.root,
      asset_hash: hashAsset(meta, result.bytes),
      files: result.files,
    };
  }

  const loadedById = new Map<string, LoadedEntry>();
  for (const id of uniqueIds) {
    const loaded = await store.load(id, { verifyFiles: 'all' });
    const layers: BinaryLayers = layersOf(loaded);
    // Uses the map's own profile: `hashBase` defaults to `/2`, which would merely *look* correct while every
    // map happens to be `/2`. `manifest verify` has to be able to describe a `/3` map too.
    const base = contentHash(loaded.base, layers, { profile: hashProfileOf(loaded.base) }) as HashString;
    const geometry = hashGeometry(loaded.base, layers);
    const visual = (loaded.visual_hash ?? null) as HashString | null;
    const dependencies: DependencyRef[] = [...(loaded.base.dependencies ?? [])];
    for (const ref of loaded.base.assets ?? []) {
      const asset = assets[ref.id];
      if (asset !== undefined) {
        dependencies.push({
          kind: 'asset',
          id: ref.id,
          hash: asset.asset_hash,
          mode: 'asset',
        });
      } else if (ref.hash !== undefined) {
        dependencies.push({ kind: 'asset', id: ref.id, hash: ref.hash, mode: 'asset' });
      } else {
        throw new MapSetError(
          'MISSING_ASSET',
          `map ${id} references asset ${ref.id} without an asset entry`,
        );
      }
    }
    const deps = dependencies.length === 0 ? null : hashDeps(dependencies);
    const effective = hashEffective({ base, visual, deps });
    const files = (loaded.files_hash ?? filesHash({})) as HashString;
    const freeze = (loaded.base.meta.freeze_hash ?? null) as HashString | null;
    const sealed =
      deps === null
        ? null
        : sealedHash(base, visual, deps);
    loadedById.set(id, {
      id,
      loaded,
      layers,
      hashes: { base, geometry, visual, files, deps, effective, freeze, sealed },
      dependencies,
    });
  }

  assertAcyclic(
    buildDependencyGraph(
      [...loadedById.values()].map((entry) => ({
        id: entry.id,
        dependencies: entry.dependencies,
      })),
    ),
  );

  const edges: Record<string, MapSetEdgeEntry> = {};
  for (const specEdge of [...spec.edges].sort((a, b) => a.id.localeCompare(b.id))) {
    validateEdgeSpec(specEdge, new Set(loadedById.keys()));
    const a = requireMap(loadedById, specEdge.a.map_id, `edge ${specEdge.id}.a`);
    const b = requireMap(loadedById, specEdge.b.map_id, `edge ${specEdge.id}.b`);
    const boundaryA = {
      map_id: specEdge.a.map_id,
      side: specEdge.a,
      coord: a.loaded.base.coord,
      layers: a.layers,
    };
    const boundaryB = {
      map_id: specEdge.b.map_id,
      side: specEdge.b,
      coord: b.loaded.base.coord,
      layers: b.layers,
    };
    const comparison = compareBoundaries(specEdge, boundaryA, boundaryB);
    if (!comparison.ok) throw new SeamMismatchError(specEdge.id, comparison.mismatches);
    const edgeA = hashBoundary(boundaryA);
    const edgeB = hashBoundary(boundaryB);
    edges[specEdge.id] = {
      id: specEdge.id,
      a: specEdge.a,
      b: specEdge.b,
      transform: specEdge.transform,
      match: specEdge.match,
      edge_a: edgeA,
      edge_b: edgeB,
      seam_hash: hashSeam(specEdge, edgeA, edgeB),
    };
  }

  const mapEntries: Record<string, MapSetMapEntry> = {};
  for (const id of uniqueIds) {
    const entry = loadedById.get(id)!;
    const base = entry.loaded.base;
    mapEntries[id] = {
      id,
      version: base.version,
      status: base.meta.status,
      hashes: entry.hashes,
      chunk: { size: [...base.chunk.size] as [number, number], count: [...base.chunk.count] as [number, number] },
      coord: {
        type: base.coord.type,
        size: [...base.coord.size] as [number, number],
        origin: [...base.coord.origin] as [number, number],
      },
      dependencies: entry.dependencies,
    };
  }

  const setHash = hashMapSet({
    schema: MAPSET_SCHEMA,
    set_id: spec.set_id,
    hash_profile: MAPSET_HASH_PROFILE,
    maps: Object.values(mapEntries).map((entry) => ({
      id: entry.id,
      effective_hash: entry.hashes.effective,
    })),
    edges: Object.values(edges).map((edge) => ({ id: edge.id, seam_hash: edge.seam_hash })),
    assets: Object.values(assets).map((asset) => ({ id: asset.id, asset_hash: asset.asset_hash })),
  });
  const body = {
    schema: MAPSET_SCHEMA,
    set_id: spec.set_id,
    hash_profile: MAPSET_HASH_PROFILE,
    maps: mapEntries,
    edges,
    assets,
    set_hash: setHash,
  };
  return {
    ...body,
    manifest_hash: hashManifest(body as unknown as Record<string, unknown>),
  };
}

export async function verifyMapSet(
  store: MapStore,
  manifest: MapSetManifest,
): Promise<MapSetVerifyReport> {
  const issues: MapSetIssue[] = [];
  let expected: MapSetManifest | undefined;
  try {
    expected = await buildMapSetManifest(store, {
      schema: 'dsh-map/mapset-spec/1',
      set_id: manifest.set_id,
      maps: Object.keys(manifest.maps),
      edges: Object.values(manifest.edges).map((edge) => ({
        id: edge.id,
        a: edge.a,
        b: edge.b,
        transform: edge.transform,
        match: edge.match,
      })),
      assets: Object.values(manifest.assets).map((asset) => ({
        id: asset.id,
        kind: asset.kind,
        root: asset.root,
        files: Object.keys(asset.files),
      })),
    });
  } catch (error) {
    if (error instanceof CyclicDependencyError) {
      issues.push(
        issue('ERR_CYCLIC_DEPENDENCY', 'dependencies', error.message, { cycle: error.cycle }),
      );
    } else if (error instanceof SeamMismatchError) {
      issues.push(
        issue('SEAM_MISMATCH', `edges.${error.edgeId}`, error.message, {
          actual: String(error.mismatches),
        }),
      );
    } else if (error instanceof EdgeError) {
      issues.push(issue('INVALID_MANIFEST', 'edges', error.message));
    } else if (error instanceof MapSetError) {
      const code: MapSetIssueCode =
        error.code === 'MISSING_MAP'
          ? 'MISSING_MAP'
          : error.code === 'MISSING_ASSET'
            ? 'MISSING_ASSET'
            : 'INVALID_MANIFEST';
      issues.push(issue(code, 'manifest', error.message));
    } else {
      issues.push(issue('INVALID_MANIFEST', 'manifest', error instanceof Error ? error.message : String(error)));
    }
  }

  if (expected !== undefined) {
    for (const [id, entry] of Object.entries(manifest.maps)) {
      const actual = expected.maps[id];
      if (actual === undefined) {
        issues.push(issue('MISSING_MAP', `maps.${id}`, `map ${id} is missing`));
        continue;
      }
      if (entry.hashes.base !== actual.hashes.base) {
        issues.push(issue('MAP_HASH_MISMATCH', `maps.${id}.hashes.base`, 'base hash mismatch', { expected: actual.hashes.base, actual: entry.hashes.base }));
      }
      if (entry.hashes.geometry !== actual.hashes.geometry) {
        issues.push(issue('MAP_HASH_MISMATCH', `maps.${id}.hashes.geometry`, 'geometry hash mismatch', { expected: actual.hashes.geometry, actual: entry.hashes.geometry }));
      }
      if (entry.hashes.effective !== actual.hashes.effective) {
        issues.push(issue('MAP_HASH_MISMATCH', `maps.${id}.hashes.effective`, 'effective hash mismatch', { expected: actual.hashes.effective, actual: entry.hashes.effective }));
      }
      for (const key of ['visual', 'deps', 'freeze', 'sealed'] as const) {
        if (entry.hashes[key] !== actual.hashes[key]) {
          issues.push(
            issue('MAP_HASH_MISMATCH', `maps.${id}.hashes.${key}`, `${key} hash mismatch`, {
              expected: String(actual.hashes[key]),
              actual: String(entry.hashes[key]),
            }),
          );
        }
      }
      if (entry.hashes.files !== actual.hashes.files) {
        issues.push(issue('MAP_FILES_HASH_MISMATCH', `maps.${id}.hashes.files`, 'files hash mismatch', { expected: actual.hashes.files, actual: entry.hashes.files }));
      }
    }
    for (const [id, edge] of Object.entries(manifest.edges)) {
      const actual = expected.edges[id];
      if (actual === undefined) {
        issues.push(issue('INVALID_MANIFEST', `edges.${id}`, `edge ${id} is missing`));
        continue;
      }
      if (edge.seam_hash !== actual.seam_hash) {
        issues.push(issue('EDGE_HASH_MISMATCH', `edges.${id}.seam_hash`, 'seam hash mismatch', { expected: actual.seam_hash, actual: edge.seam_hash }));
      }
    }
    for (const [id, asset] of Object.entries(manifest.assets)) {
      const actual = expected.assets[id];
      if (actual === undefined) {
        issues.push(issue('MISSING_ASSET', `assets.${id}`, `asset ${id} is missing`));
        continue;
      }
      if (asset.asset_hash !== actual.asset_hash) {
        issues.push(issue('ASSET_HASH_MISMATCH', `assets.${id}.asset_hash`, 'asset hash mismatch', { expected: actual.asset_hash, actual: asset.asset_hash }));
      }
    }
    if (manifest.set_hash !== expected.set_hash) {
      issues.push(issue('SET_HASH_MISMATCH', 'set_hash', 'set hash mismatch', { expected: expected.set_hash, actual: manifest.set_hash }));
    }
  }

  const manifestDigest = hashManifest(manifest as unknown as Record<string, unknown>);
  if (manifest.manifest_hash !== manifestDigest) {
    issues.push(issue('MANIFEST_HASH_MISMATCH', 'manifest_hash', 'manifest hash mismatch', { expected: manifestDigest, actual: manifest.manifest_hash }));
  }

  return {
    ok: issues.length === 0,
    set_id: manifest.set_id,
    set_hash: manifest.set_hash,
    manifest_hash: manifest.manifest_hash,
    maps_checked: Object.keys(manifest.maps).length,
    edges_checked: Object.keys(manifest.edges).length,
    assets_checked: Object.keys(manifest.assets).length,
    issues,
  };
}

export { loadMapSetSpec, loadMapSetManifest, writeMapSetManifest };
export { MapSetError };
