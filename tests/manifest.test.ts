import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { SeamMismatchError } from '../src/core/hash/index.ts';
import type { HashString } from '../src/core/hash/index.ts';
import type { MapSetManifest, MapSetSpec } from '../src/map/manifest.ts';
import {
  buildMapSetManifest,
  verifyMapSet,
} from '../src/map/manifest.ts';
import { MapStore } from '../src/map/store.ts';

async function makeStore(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(join(dir, 'maps'));
  return { dir, store };
}

function spec(overrides: Partial<MapSetSpec> = {}): MapSetSpec {
  return {
    schema: 'dsh-map/mapset-spec/1',
    set_id: 'default',
    maps: 'auto',
    edges: [],
    assets: [],
    ...overrides,
  };
}

test('mapset build/verify is deterministic and ignores map order', async () => {
  const { dir, store } = await makeStore();
  try {
    const a = fixture('empty', { width: 8, height: 8, id: 'set_a' });
    const b = fixture('empty', { width: 8, height: 8, id: 'set_b' });
    await store.save(a.base, a);
    await store.save(b.base, b);

    const first = await buildMapSetManifest(store, spec({ maps: ['set_a', 'set_b'] }));
    const second = await buildMapSetManifest(store, spec({ maps: ['set_b', 'set_a'] }));
    assert.equal(first.set_hash, second.set_hash);
    assert.equal((await verifyMapSet(store, first)).ok, true);
  } finally {
    await cleanup(dir);
  }
});

test('effective map dependency cycles are rejected', async () => {
  const { dir, store } = await makeStore();
  try {
    const a = fixture('empty', { width: 8, height: 8, id: 'cycle_a' });
    const b = fixture('empty', { width: 8, height: 8, id: 'cycle_b' });
    const hash = ('sha256:' + 'a'.repeat(64)) as HashString;
    a.base.dependencies = [
      { kind: 'map', id: 'cycle_b', hash, mode: 'effective' },
    ];
    b.base.dependencies = [
      { kind: 'map', id: 'cycle_a', hash, mode: 'effective' },
    ];
    await store.save(a.base, a);
    await store.save(b.base, b);

    await assert.rejects(
      () => buildMapSetManifest(store, spec()),
      (error: unknown) =>
        error instanceof Error &&
        (error as Error & { code?: string }).code === 'ERR_CYCLIC_DEPENDENCY',
    );

    const broken = {
      schema: 'dsh-map/mapset/1',
      set_id: 'default',
      hash_profile: 'dsh-map/mapset/1',
      maps: {
        cycle_a: {},
        cycle_b: {},
      },
      edges: {},
      assets: {},
      set_hash: 'sha256:' + '0'.repeat(64),
      manifest_hash: 'sha256:' + '1'.repeat(64),
    } as unknown as MapSetManifest;
    const report = await verifyMapSet(store, broken);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((item) => item.code === 'ERR_CYCLIC_DEPENDENCY'));
  } finally {
    await cleanup(dir);
  }
});

test('edge seams must match physical layers', async () => {
  const { dir, store } = await makeStore();
  try {
    const a = fixture('empty', { width: 8, height: 8, id: 'edge_a' });
    const b = fixture('empty', { width: 8, height: 8, id: 'edge_b' });
    const aWalk = new Uint8Array(a.walkable!);
    const bWalk = new Uint8Array(b.walkable!);
    for (let y = 0; y < 8; y++) bWalk[y * 8] = aWalk[y * 8 + 7]!;
    await store.save(a.base, { ...a, walkable: aWalk });
    await store.save(b.base, { ...b, walkable: bWalk });

    const edge = {
      id: 'a-east-b-west',
      a: { map_id: 'edge_a', side: 'east' as const, offset: [0, 0] as [number, number], overlap: 1 },
      b: { map_id: 'edge_b', side: 'west' as const, offset: [0, 0] as [number, number], overlap: 1 },
      transform: { scale: [1, 1] as [number, number], rotate: 0 as const, flip_x: false, flip_y: false, translate: [0, 0] as [number, number] },
      match: 'exact' as const,
    };
    const manifest = await buildMapSetManifest(store, spec({ maps: ['edge_a', 'edge_b'], edges: [edge] }));
    assert.equal(Object.keys(manifest.edges).length, 1);
    assert.equal((await verifyMapSet(store, manifest)).ok, true);

    bWalk[0] = 0;
    await store.save(b.base, { ...b, walkable: bWalk });
    await assert.rejects(
      () => buildMapSetManifest(store, spec({ maps: ['edge_a', 'edge_b'], edges: [edge] })),
      (error: unknown) => error instanceof SeamMismatchError,
    );
  } finally {
    await cleanup(dir);
  }
});

test('asset changes affect deps/effective/set but not base', async () => {
  const { dir, store } = await makeStore();
  try {
    const a = fixture('empty', { width: 8, height: 8, id: 'asset_map' });
    a.base.assets = [{ id: 'tiles', kind: 'tileset' }];
    await store.save(a.base, a);
    const assetDir = join(dirname(store.root), 'config', 'assets', 'tiles');
    await mkdir(assetDir, { recursive: true });
    await writeFile(join(assetDir, 'tile.bin'), 'v1');

    const assetSpec = { id: 'tiles', kind: 'tileset', files: ['tile.bin'] };
    const first = await buildMapSetManifest(store, spec({ maps: ['asset_map'], assets: [assetSpec] }));
    assert.ok(first.assets.tiles);
    assert.ok(first.maps.asset_map!.hashes.deps);

    await writeFile(join(assetDir, 'tile.bin'), 'v2');
    const second = await buildMapSetManifest(store, spec({ maps: ['asset_map'], assets: [assetSpec] }));
    assert.notEqual(first.assets.tiles!.asset_hash, second.assets.tiles!.asset_hash);
    assert.notEqual(first.set_hash, second.set_hash);
    assert.equal(first.maps.asset_map!.hashes.base, second.maps.asset_map!.hashes.base);
  } finally {
    await cleanup(dir);
  }
});

test('manifest verify detects map hash tampering and keeps files hash separate', async () => {
  const { dir, store } = await makeStore();
  try {
    const a = fixture('empty', { width: 8, height: 8, id: 'verify_map' });
    await store.save(a.base, a);
    const manifest = await buildMapSetManifest(store, spec({ maps: ['verify_map'] }));
    const before = structuredClone(manifest);
    const tampered = structuredClone(manifest) as unknown as {
      maps: Record<string, { hashes: { base: string; files: string } }>;
    };
    tampered.maps.verify_map!.hashes.base = 'sha256:' + '0'.repeat(64);
    const report = await verifyMapSet(store, tampered as unknown as MapSetManifest);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((item) => item.code === 'MAP_HASH_MISMATCH'));

    const filesOnly = structuredClone(before) as unknown as {
      maps: Record<string, { hashes: { files: string } }>;
    };
    filesOnly.maps.verify_map!.hashes.files = 'sha256:' + '1'.repeat(64);
    const filesReport = await verifyMapSet(store, filesOnly as unknown as MapSetManifest);
    assert.equal(filesReport.ok, false);
    assert.ok(filesReport.issues.some((item) => item.code === 'MAP_FILES_HASH_MISMATCH'));
  } finally {
    await cleanup(dir);
  }
});
