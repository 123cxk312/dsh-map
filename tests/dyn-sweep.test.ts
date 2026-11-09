import test from 'node:test';
import assert from 'node:assert/strict';
import type { DynActor, HashString } from '../src/core/hash/types.ts';
import { loadDynState, writeDynState } from '../src/map/dyn-store.ts';
import { sweepDynState } from '../src/map/dyn-sweep.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

function actor(id: string, pos: [number, number], ttl: number | undefined): DynActor {
  return {
    id,
    kind: id === 'C1' ? 'player' : 'npc',
    pos,
    state: 'current',
    conf: 1,
    version: 1,
    last_seen: 100,
    ...(ttl === undefined ? {} : { ttl }),
  };
}

async function sweepStore(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'sweep_map' });
  const saved = await store.save(result.base, result);
  await writeDynState(store, 'sweep_map', {
    schema: 'dsh-map/dyn/2',
    map_id: 'sweep_map',
    base_hash: saved.hash as HashString,
    rev: 1,
    actors: [
      actor('C1', [1, 1], 10),
      actor('N1', [2, 2], 5),
      actor('E1', [3, 3], undefined),
    ],
    changes: [],
  }, {});
  return { dir, store };
}

test('dyn sweep persists last_known and removes expired actors', async () => {
  const { dir, store } = await sweepStore();
  try {
    const result = await sweepDynState(store, 'sweep_map', { at: 115 });
    assert.ok(result);
    assert.equal(result.changed, true);
    assert.deepEqual(result.removed, ['N1']);
    assert.deepEqual(result.updated.map((actor) => actor.id), ['C1']);
    assert.equal(result.state.rev, 2);
    assert.equal(result.state.actors.find((actor) => actor.id === 'C1')?.state, 'last_known');
    assert.equal(result.state.actors.some((actor) => actor.id === 'N1'), false);
    assert.ok(result.state.dyn_hash);

    const persisted = await loadDynState(store, 'sweep_map');
    assert.deepEqual(persisted?.state.actors.map((actor) => actor.id).sort(), ['C1', 'E1']);
    assert.equal(persisted?.state.actors.find((actor) => actor.id === 'C1')?.state, 'last_known');

    const again = await sweepDynState(store, 'sweep_map', { at: 115 });
    assert.equal(again?.changed, false);
  } finally {
    await cleanup(dir);
  }
});

test('dyn sweep returns undefined for a map without DYN', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'no_dyn_map' });
    await store.save(result.base, result);
    assert.equal(await sweepDynState(store, 'no_dyn_map', { at: 10 }), undefined);
  } finally {
    await cleanup(dir);
  }
});
