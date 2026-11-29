import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { MapStore } from '../src/map/store.ts';

test('binary layers are written as padded 64x64 chunks with stride 8', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_layout' });
    const saved = await store.save(result.base, result);
    assert.equal(saved.layers.walkable?.path, 'chunks');
    assert.equal(saved.layers.walkable?.chunked, true);
    assert.equal(saved.layers.walkable?.stride, 8);

    const chunkPath = join(dir, 'chunk_layout', 'chunks', '0_0', 'walkable.bin');
    assert.equal((await stat(chunkPath)).size, 512);

    const meta = JSON.parse(await readFile(join(dir, 'chunk_layout', 'meta.json'), 'utf8'));
    assert.equal(typeof meta.files['chunks/0_0/walkable.bin'], 'string');
    assert.equal(typeof meta.files['chunks/2_1/walkable.bin'], 'string');
    assert.equal(meta.files['walkable.bin'], undefined);

    const loaded = await store.load('chunk_layout');
    assert.deepEqual(loaded.walkable, result.walkable);
  } finally {
    await cleanup(dir);
  }
});

test('changing one tile only dirties one chunk', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_dirty' });
    await store.save(result.base, result);
    const before = JSON.parse(await readFile(join(dir, 'chunk_dirty', 'meta.json'), 'utf8')).files;
    const loaded = await store.load('chunk_dirty');
    const walkable = Uint8Array.from(loaded.walkable!);
    const index = 66 * 130 + 70;
    walkable[index] = walkable[index] === 1 ? 0 : 1;
    await store.save(loaded.base, { walkable });
    const after = JSON.parse(await readFile(join(dir, 'chunk_dirty', 'meta.json'), 'utf8')).files;
    const changed = Object.keys(after).filter(
      (key) => key.startsWith('chunks/') && before[key] !== after[key],
    );
    assert.deepEqual(changed, ['chunks/1_1/walkable.bin']);
  } finally {
    await cleanup(dir);
  }
});

/**
 * A store whose writes and removals are recorded.
 *
 * Counting the *files actually written* is the only way to tell "one chunk changed"
 * from "the manifest hashes differ": the old implementation rewrote every chunk and
 * produced identical hashes, so a hash comparison passed while the work was wasted.
 */
async function spiedStore(dir: string): Promise<{
  store: MapStore;
  writes: string[];
  removals: string[];
  reset: () => void;
}> {
  const { createDefaultSafeFs } = await import('../src/security/index.ts');
  const base = createDefaultSafeFs(dir);
  const writes: string[] = [];
  const removals: string[] = [];
  // A thin proxy, so the test observes the same call sequence the store uses.
  const proxy = new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'writeFileAtomic') {
        return (request: Parameters<typeof target.writeFileAtomic>[0], data: string | Uint8Array) => {
          writes.push(request.path.replace(/\\/g, '/'));
          return target.writeFileAtomic(request, data);
        };
      }
      if (property === 'remove') {
        return (
          request: Parameters<typeof target.remove>[0],
          options?: Parameters<typeof target.remove>[1],
        ) => {
          removals.push(request.path.replace(/\\/g, '/'));
          return target.remove(request, options);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as typeof base;
  const store = new MapStore(dir, { safeFs: proxy });
  return {
    store,
    writes,
    removals,
    reset: () => {
      writes.length = 0;
      removals.length = 0;
    },
  };
}

test('a save rewrites only the chunks that changed', async () => {
  const dir = await tempDir();
  try {
    const { store, writes, removals, reset } = await spiedStore(dir);
    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_spy' });
    await store.save(result.base, result);
    const loaded = await store.load('chunk_spy');

    const walkable = Uint8Array.from(loaded.walkable!);
    const index = 66 * 130 + 70; // chunk (1,1)
    walkable[index] = walkable[index] === 1 ? 0 : 1;
    reset();
    await store.save(loaded.base, { walkable });

    const chunkWrites = writes.filter(
      (path) => path.includes('/chunks/') && !path.includes('/versions/'),
    );
    // Three chunks in a 130x70 map (2x2 grid minus the empty corner is still 4, but
    // only the touched one carries new bytes). Exactly one layer file changed, and
    // only one chunk holds it. Snapshot chunk copies are a separate concern — the rollback
    // feature writes those under `versions/` — so they are excluded rather than counted here.
    assert.equal(chunkWrites.length, 1, `wrote ${chunkWrites.join(',')}`);
    assert.match(chunkWrites[0]!, /chunks\/1_1\/walkable\.bin$/);
    // Nothing may delete the whole chunk tree any more: that is what forced the
    // full rewrite.
    assert.deepEqual(
      removals.filter((path) => path.endsWith('/chunks') || path.endsWith('\\chunks')),
      [],
      'the chunk directory must not be removed',
    );
  } finally {
    await cleanup(dir);
  }
});

test('an unchanged save writes no chunks at all', async () => {
  const dir = await tempDir();
  try {
    const { store, writes, reset } = await spiedStore(dir);
    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_same' });
    await store.save(result.base, result);
    const loaded = await store.load('chunk_same');

    reset();
    // Same layers, same content: only base.json and meta.json may be written.
    await store.save(loaded.base, {
      walkable: loaded.walkable!,
      terrain: loaded.terrain!,
    });

    const chunkWrites = writes.filter((path) => path.includes('/chunks/'));
    assert.deepEqual(chunkWrites, [], `unchanged save wrote ${chunkWrites.join(',')}`);
    const metadataWrites = writes.filter((path) => !path.includes('/chunks/'));
    assert.deepEqual(
      metadataWrites.map((path) => path.split('/').pop()).sort(),
      ['base.json', 'meta.json'],
    );
  } finally {
    await cleanup(dir);
  }
});

test('removing a layer deletes only that layer\'s chunks', async () => {
  const dir = await tempDir();
  try {
    const { store, removals } = await spiedStore(dir);
    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_drop' });
    const withTerrain = {
      ...result,
      terrain: Uint8Array.from(result.walkable!),
    };
    await store.save(withTerrain.base, {
      walkable: withTerrain.walkable,
      terrain: withTerrain.terrain,
    });
    const loaded = await store.load('chunk_drop');
    assert.ok(loaded.terrain !== undefined);

    // Saving without terrain drops the layer's files from the manifest, and the
    // sweep removes exactly those.
    await store.save(
      { ...loaded.base, layers: { ...loaded.base.layers, terrain: undefined } },
      { walkable: loaded.walkable! },
    );

    const terrainRemovals = removals.filter((path) => path.endsWith('/terrain.rle'));
    assert.ok(terrainRemovals.length > 0, 'the dropped layer must be swept');
    // Match the `/chunks/` path segment, not just the file name: the legacy-layout
    // cleanup also removes a top-level `walkable.bin`, and that is a different file
    // from the chunk that must be kept.
    const walkableChunkRemovals = removals.filter((path) => /\/chunks\/.*\/walkable\.bin$/.test(path));
    assert.deepEqual(walkableChunkRemovals, [], 'a kept layer must not be swept');
  } finally {
    await cleanup(dir);
  }
});

test('a failed save leaves the previous manifest readable', async () => {
  const dir = await tempDir();
  try {
    const { store } = await spiedStore(dir);
    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_fail' });
    await store.save(result.base, result);
    const before = await store.load('chunk_fail');

    // A base the store rejects: the failure must happen before the manifest is
    // rewritten, so the old one still describes what is on disk.
    await assert.rejects(() =>
      store.save({ ...before.base, coord: { ...before.base.coord, size: [3, 3] } }, {
        walkable: before.walkable!,
      }),
    );

    const after = await store.load('chunk_fail');
    assert.equal(after.base.hash, before.base.hash);
    assert.deepEqual(after.walkable, before.walkable);
  } finally {
    await cleanup(dir);
  }
});

test('the orphan sweep runs after the manifest is committed', async () => {
  // Order is the safety property: a sweep before the manifest write can delete a
  // chunk the *current* manifest still references, so an interrupted save would
  // leave the map pointing at files that no longer exist.
  const dir = await tempDir();
  try {
    const { createDefaultSafeFs } = await import('../src/security/index.ts');
    const base = createDefaultSafeFs(dir);
    const order: string[] = [];
    const proxy = new Proxy(base, {
      get(target, property, receiver) {
        if (property === 'writeFileAtomic') {
          return (
            request: Parameters<typeof target.writeFileAtomic>[0],
            data: string | Uint8Array,
          ) => {
            if (request.path.endsWith('meta.json')) order.push('meta.json');
            return target.writeFileAtomic(request, data);
          };
        }
        if (property === 'remove') {
          return (request: Parameters<typeof target.remove>[0], options?: Parameters<typeof target.remove>[1]) => {
            if (request.path.includes('chunks')) order.push('sweep');
            return target.remove(request, options);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as typeof base;
    const store = new MapStore(dir, { safeFs: proxy });

    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_order' });
    await store.save(result.base, {
      walkable: result.walkable!,
      terrain: Uint8Array.from(result.walkable!),
    });
    order.length = 0;
    // Drop terrain: the sweep has something to delete, so both events occur.
    const loaded = await store.load('chunk_order');
    const { layers, ...rest } = loaded.base;
    await store.save({ ...rest, layers: { ...layers, terrain: undefined } }, {
      walkable: loaded.walkable!,
    });

    const metaAt = order.indexOf('meta.json');
    const sweepAt = order.indexOf('sweep');
    assert.ok(metaAt >= 0, 'meta.json must be written');
    assert.ok(sweepAt >= 0, 'the sweep must run');
    assert.ok(
      metaAt < sweepAt,
      `meta.json must be committed before the sweep (order: ${order.join(' -> ')})`,
    );
  } finally {
    await cleanup(dir);
  }
});
