import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, cleanup, tempDir, writePassingValidation } from './helpers.ts';
import { MapStore, MapStoreError } from '../src/map/store.ts';

test('save/load round-trip', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 24, height: 16, id: 'store_roundtrip' });
    const saved = await store.save(result.base, result);
    assert.equal(saved.version, 1);
    assert.equal(saved.meta.status, 'draft');
    assert.match(saved.hash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(await store.exists('store_roundtrip'), true);

    const loaded = await store.load('store_roundtrip');
    assert.deepEqual(loaded.walkable, result.walkable);
    assert.equal(loaded.base.hash, saved.hash);
    assert.deepEqual(loaded.base.entities.spawns, result.base.entities.spawns);

    const baseText = await readFile(join(dir, 'store_roundtrip', 'base.json'), 'utf8');
    assert.ok(baseText.includes('"schema": "dsh-map/1"'));
    const manifest = JSON.parse(await readFile(join(dir, 'store_roundtrip', 'meta.json'), 'utf8'));
    assert.equal(manifest.map_id, 'store_roundtrip');
    assert.ok(manifest.files['chunks/0_0/walkable.bin']);
  } finally {
    await cleanup(dir);
  }
});

test('saving unchanged content does not increment version, changing it does', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 12, height: 8, id: 'store_version' });
    const first = await store.save(result.base, result);
    assert.equal(first.version, 1);

    // Re-saving the same content is a no-op edit: the version must not advance, or every autosave inflates it.
    const second = await store.save(first);
    assert.equal(second.version, 1, 'an unchanged save must keep the version');
    assert.equal(second.hash, first.hash);

    // A real change still advances it, exactly once.
    const walkable = Uint8Array.from(result.walkable!);
    walkable[0] = walkable[0] === 1 ? 0 : 1;
    const third = await store.save(second, { walkable });
    assert.equal(third.version, 2, 'a content change must increment the version');
    assert.notEqual(third.hash, first.hash);
  } finally {
    await cleanup(dir);
  }
});

test('freeze locks the base and detects tampering', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('maze', { width: 21, height: 15, id: 'store_freeze' });
    await store.save(result.base, result);
    await writePassingValidation(store, 'store_freeze');
    const frozen = await store.freeze('store_freeze', 'tester');
    assert.equal(frozen.meta.status, 'completed');
    assert.equal(frozen.meta.freeze_hash, frozen.hash);
    assert.equal(frozen.meta.completed_by, 'tester');

    await assert.rejects(
      () => store.save(frozen),
      (error: unknown) => error instanceof MapStoreError && error.code === 'BASE_FROZEN',
    );

    const walkablePath = join(dir, 'store_freeze', 'chunks', '0_0', 'walkable.bin');
    const original = await readFile(walkablePath);
    const tampered = new Uint8Array(original.length).fill(0xff);
    await writeFile(walkablePath, tampered);
    await assert.rejects(
      () => store.load('store_freeze'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'FREEZE_HASH_MISMATCH',
    );
  } finally {
    await cleanup(dir);
  }
});

test('invalid map ids cannot escape the store root', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    assert.throws(
      () => store.dirFor('../evil'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'INVALID_MAP_ID',
    );
    assert.throws(
      () => store.dirFor('A-B'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'INVALID_MAP_ID',
    );
  } finally {
    await cleanup(dir);
  }
});

test('list returns saved maps', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const a = fixture('empty', { width: 10, height: 10, id: 'store_list_a' });
    const b = fixture('choke', { width: 12, height: 12, id: 'store_list_b' });
    await store.save(a.base, a);
    await store.save(b.base, b);
    const maps = await store.list();
    assert.deepEqual(
      maps.map((map) => map.id),
      ['store_list_a', 'store_list_b'],
    );
  } finally {
    await cleanup(dir);
  }
});

test('freeze evidence cannot be downgraded to draft', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 10, id: 'store_downgrade' });
    await store.save(result.base, result);
    await writePassingValidation(store, 'store_downgrade');
    await store.freeze('store_downgrade', 'tester');
    const basePath = join(dir, 'store_downgrade', 'base.json');

    const downgraded = JSON.parse(await readFile(basePath, 'utf8'));
    downgraded.meta.status = 'draft';
    await writeFile(basePath, `${JSON.stringify(downgraded, null, 2)}\n`);
    await assert.rejects(
      () => store.load('store_downgrade'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'FREEZE_STATE_INVALID',
    );

    downgraded.meta.freeze_hash = null;
    await writeFile(basePath, `${JSON.stringify(downgraded, null, 2)}\n`);
    await assert.rejects(
      () => store.load('store_downgrade'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'FREEZE_STATE_INVALID',
    );
  } finally {
    await cleanup(dir);
  }
});

test('layer paths cannot escape the map directory', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 10, id: 'store_layers' });
    await store.save(result.base, result);
    await writeFile(join(dir, 'outside.bin'), Buffer.alloc(64));
    const basePath = join(dir, 'store_layers', 'base.json');
    const base = JSON.parse(await readFile(basePath, 'utf8'));
    base.layers.walkable.path = '../outside.bin';
    await writeFile(basePath, `${JSON.stringify(base, null, 2)}\n`);
    await assert.rejects(
      () => store.load('store_layers'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'MAP_INVALID',
    );
  } finally {
    await cleanup(dir);
  }
});

test('base.id must match the map directory', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 10, id: 'store_id_match' });
    await store.save(result.base, result);
    const basePath = join(dir, 'store_id_match', 'base.json');
    const base = JSON.parse(await readFile(basePath, 'utf8'));
    base.id = 'store_other';
    await writeFile(basePath, `${JSON.stringify(base, null, 2)}\n`);
    await assert.rejects(
      () => store.load('store_id_match'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'MAP_INVALID',
    );
  } finally {
    await cleanup(dir);
  }
});

test('legacy maps without calibration need the migration option', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 10, id: 'store_legacy' });
    await store.save(result.base, result);
    const basePath = join(dir, 'store_legacy', 'base.json');
    const legacy = JSON.parse(await readFile(basePath, 'utf8'));
    delete legacy.coord.calibration;
    await writeFile(basePath, `${JSON.stringify(legacy, null, 2)}\n`);

    await assert.rejects(
      () => store.load('store_legacy'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'MAP_INVALID',
    );
    const loaded = await store.load('store_legacy', { allowLegacySchema: true });
    assert.equal(loaded.base.coord.calibration, undefined);

    loaded.base.coord.calibration = { type: 'none', matrix: [], rmse: 0 };
    const saved = await store.save(
      loaded.base,
      { walkable: loaded.walkable },
      { allowLegacySchema: true },
    );
    assert.equal(saved.version, 2);
    assert.equal(saved.coord.calibration?.type, 'none');
  } finally {
    await cleanup(dir);
  }
});

test('concurrent saves serialize per map', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 10, id: 'store_concurrent' });
    await store.save(result.base, result);

    // Two identical saves at once. The contract being tested is serialisation — no torn write, both succeed —
    // not that the version number rises. Under the "unchanged content keeps its version" rule both are no-ops,
    // so the stored map stays at 1.
    const [a, b] = await Promise.all([
      store.save(result.base, result),
      store.save(result.base, result),
    ]);
    assert.deepEqual([a.version, b.version], [1, 1]);
    assert.equal((await store.load('store_concurrent')).base.version, 1);

    // Serialisation is still proven by two *different* payloads: each sees the other's result, so the versions
    // are consecutive rather than both deriving from the same previous state.
    const one = Uint8Array.from(result.walkable!);
    one[0] = one[0] === 1 ? 0 : 1;
    const two = Uint8Array.from(one);
    two[1] = two[1] === 1 ? 0 : 1;
    const [c, d] = await Promise.all([
      store.save(result.base, { walkable: one }),
      store.save(result.base, { walkable: two }),
    ]);
    assert.deepEqual([c.version, d.version].sort((x, y) => x - y), [2, 3]);
    assert.equal((await store.load('store_concurrent')).base.version, 3);
  } finally {
    await cleanup(dir);
  }
});

test('a non-SyntaxError read failure is not reported as malformed JSON', async () => {
  const dir = await tempDir();
  try {
    const seeded = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'read_error' });
    await seeded.save(result.base, result);

    // Wrap the real SafeFs and fail only the base.json read, the way a permission
    // or hard-link policy error arrives: the JSON itself is fine.
    const real = seeded.safeFs;
    const deniedFs = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'readText') {
          return async (request: { path: string }) => {
            if (request.path.endsWith('base.json')) {
              const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
              error.code = 'EACCES';
              throw error;
            }
            return target.readText(request as Parameters<typeof target.readText>[0]);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new MapStore(dir, { safeFs: deniedFs });

    await assert.rejects(
      () => store.load('read_error'),
      (error: unknown) => {
        const code = (error as { code?: unknown }).code;
        assert.notEqual(code, 'MAP_INVALID', 'a read error must not masquerade as bad JSON');
        // The original error surfaces instead of being swallowed.
        assert.equal((error as NodeJS.ErrnoException).code, 'EACCES');
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('malformed JSON still reports MAP_INVALID', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'bad_json' });
    await store.save(result.base, result);
    await writeFile(join(dir, 'bad_json', 'base.json'), '{ not json', 'utf8');
    await assert.rejects(
      () => store.load('bad_json'),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'MAP_INVALID');
        assert.match((error as Error).message, /not valid JSON/);
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('verify reports the underlying read failure instead of malformed JSON', async () => {
  const dir = await tempDir();
  try {
    const seeded = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'verify_read_error' });
    await seeded.save(result.base, result);

    const real = seeded.safeFs;
    const lockedFs = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'readText') {
          return async (request: { path: string }) => {
            if (request.path.endsWith('base.json')) {
              const error = new Error('locked') as NodeJS.ErrnoException;
              error.code = 'EBUSY';
              throw error;
            }
            return target.readText(request as Parameters<typeof target.readText>[0]);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    // verify is the first command run against a broken store; it must not blame the JSON.
    const store = new MapStore(dir, { safeFs: lockedFs });
    await assert.rejects(
      () => store.verify('verify_read_error'),
      (error: unknown) => {
        assert.equal((error as NodeJS.ErrnoException).code, 'EBUSY');
        assert.notEqual((error as { code?: unknown }).code, 'MAP_INVALID');
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('verify still reports MAP_INVALID for genuinely malformed JSON', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'verify_bad_json' });
    await store.save(result.base, result);
    await writeFile(join(dir, 'verify_bad_json', 'base.json'), '{ not json', 'utf8');
    await assert.rejects(
      () => store.verify('verify_bad_json'),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, 'MAP_INVALID');
        assert.match((error as Error).message, /not valid JSON/);
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('a directory without base.json is ignored, not degraded', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'real_map' });
    await store.save(result.base, result);

    // A typo once left exactly this behind: a log directory with no base.json.
    await mkdir(join(dir, 'ghost_map', 'log'), { recursive: true });
    await writeFile(
      join(dir, 'ghost_map', 'log', 'tokens.jsonl'),
      '{"op":"status"}\n',
      'utf8',
    );

    const listed = await store.listWithStatus();
    assert.equal(listed.degraded, false);
    assert.deepEqual(listed.ignored, ['ghost_map']);
    assert.deepEqual(listed.maps.map((map) => map.id), ['real_map']);
    assert.equal(listed.error, undefined);
  } finally {
    await cleanup(dir);
  }
});
