import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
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

test('draft saves increment version', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 12, height: 8, id: 'store_version' });
    const first = await store.save(result.base, result);
    const second = await store.save(first);
    assert.equal(second.version, 2);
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
    const [a, b] = await Promise.all([
      store.save(result.base, result),
      store.save(result.base, result),
    ]);
    assert.deepEqual([a.version, b.version].sort((x, y) => x - y), [2, 3]);
    assert.equal((await store.load('store_concurrent')).base.version, 3);
  } finally {
    await cleanup(dir);
  }
});
