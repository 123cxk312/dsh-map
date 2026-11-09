import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  computeDynHash,
  loadDynState,
  verifyDyn,
  writeDynState,
} from '../src/map/dyn-store.ts';
import { MapStore } from '../src/map/store.ts';
import { hashDyn, sha256Bytes, type DynSnapshot, type HashString } from '../src/core/hash/index.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

const digest = (char: string): HashString => `sha256:${char.repeat(64)}` as HashString;

async function mapWithDyn(dir: string): Promise<MapStore> {
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'dyn_map' });
  const saved = await store.save(result.base, result);
  const sprite = Buffer.from([1, 2, 3, 4]);
  await writeDynState(
    store,
    saved.id,
    {
      schema: 'dsh-map/dyn/1',
      map_id: saved.id,
      base_hash: saved.hash as HashString,
      rev: 1,
      actors: [
        {
          id: 'C1',
          kind: 'player',
          pos: [1, 1],
          sprite: {
            file: 'player.png',
            width: 1,
            height: 1,
            hash: sha256Bytes(sprite),
          },
        },
      ],
      changes: [],
    },
    { 'player.png': sprite },
  );
  return store;
}

test('dyn hash binds base, actors and sprite bytes', () => {
  const base = digest('a');
  const snapshot: DynSnapshot = {
    schema: 'dsh-map/dyn/1',
    map_id: 'dyn_map',
    base_hash: base,
    rev: 1,
    actors: [{ id: 'C1', kind: 'player', pos: [1, 1] }],
    changes: [],
  };
  const first = hashDyn(base, snapshot);
  assert.equal(first, hashDyn(base, snapshot));
  assert.notEqual(
    first,
    hashDyn(base, {
      ...snapshot,
      actors: [{ id: 'C1', kind: 'player', pos: [2, 1] }],
    }),
  );
  assert.notEqual(first, hashDyn(digest('b'), snapshot));
  assert.notEqual(
    first,
    hashDyn(base, { ...snapshot, layers: { 'player.png': new Uint8Array([1]) } }),
  );
});

test('dyn state writes, loads and verifies against the map base hash', async () => {
  const dir = await tempDir();
  try {
    const store = await mapWithDyn(dir);
    const bundle = await loadDynState(store, 'dyn_map');
    assert.ok(bundle);
    assert.equal(bundle.state.actors.length, 1);
    assert.equal(bundle.state.dyn_hash, computeDynHash(bundle));
    const report = await verifyDyn(store, 'dyn_map');
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.equal(report.present, true);
    assert.equal(report.base_hash_match, true);
    assert.equal(report.actors_checked, 1);
  } finally {
    await cleanup(dir);
  }
});

test('dyn verify detects sprite tampering', async () => {
  const dir = await tempDir();
  try {
    const store = await mapWithDyn(dir);
    await writeFile(join(dir, 'dyn_map', 'dyn', 'player.png'), Buffer.from([9, 9, 9]));
    await assert.rejects(
      () => loadDynState(store, 'dyn_map'),
      (error: unknown) =>
        error instanceof Error &&
        (error as Error & { code?: string }).code === 'DYN_ASSET_HASH_MISMATCH',
    );
  } finally {
    await cleanup(dir);
  }
});

test('dyn verify detects a stale base hash', async () => {
  const dir = await tempDir();
  try {
    const store = await mapWithDyn(dir);
    const statePath = join(dir, 'dyn_map', 'dyn', 'state.json');
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    state.base_hash = digest('f');
    delete state.dyn_hash;
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
    const report = await verifyDyn(store, 'dyn_map');
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.code === 'DYN_BASE_HASH_MISMATCH'));
  } finally {
    await cleanup(dir);
  }
});
