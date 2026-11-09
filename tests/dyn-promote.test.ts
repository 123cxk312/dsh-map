import test from 'node:test';
import assert from 'node:assert/strict';
import type { DynActor, HashString } from '../src/core/hash/types.ts';
import { loadDynState, writeDynState } from '../src/map/dyn-store.ts';
import {
  DynPromotionError,
  demoteDynActor,
  promoteDynActor,
} from '../src/map/dyn-promote.ts';
import { mergeVarSet } from '../src/map/merge.ts';
import { loadVar } from '../src/map/var-store.ts';
import { selectActiveVars } from '../src/map/var.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

function actor(id: string, kind: DynActor['kind'], pos: [number, number]): DynActor {
  return {
    id,
    kind,
    pos,
    state: 'current',
    conf: 0.9,
    version: 3,
    last_seen: 100,
    ttl: 3600,
  };
}

async function promoteStore(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'promote_map' });
  const saved = await store.save(result.base, result);
  await writeDynState(store, 'promote_map', {
    schema: 'dsh-map/dyn/2',
    map_id: 'promote_map',
    base_hash: saved.hash as HashString,
    rev: 1,
    actors: [
      actor('C1', 'player', [1, 1]),
      actor('RX1', 'resource', [2, 2]),
    ],
    changes: [],
  }, {});
  return { dir, store };
}

test('DYN resource can be promoted to a VAR entity and merged read-only', async () => {
  const { dir, store } = await promoteStore();
  try {
    const result = await promoteDynActor(store, 'promote_map', 'RX1', {
      varId: 'dyn_r1',
      when: { quest: 'Q', state: 'done' },
      name: 'Chest',
    });
    assert.equal(result.var_id, 'dyn_r1');
    assert.equal(result.group, 'resources');
    assert.match(result.path, /var[\\/]dyn_r1\.json$/);

    const patch = await loadVar(store, 'promote_map', 'dyn_r1');
    assert.equal(patch.entities[0]?.op, 'add');
    assert.equal(patch.entities[0]?.group, 'resources');
    const set = selectActiveVars('promote_map', [patch], { quests: { Q: 'done' } });
    const loaded = await store.load('promote_map');
    const merged = mergeVarSet(loaded, set);
    assert.ok(merged.base.entities.resources?.some((resource) => resource.id === 'RX1'));
    assert.equal(loaded.base.entities.resources?.some((resource) => resource.id === 'RX1') ?? false, false);
  } finally {
    await cleanup(dir);
  }
});

test('DYN promotion rejects duplicate VARs and unsupported player facts', async () => {
  const { dir, store } = await promoteStore();
  try {
    await promoteDynActor(store, 'promote_map', 'RX1', {
      varId: 'dyn_r1',
      when: { quest: 'Q', state: 'done' },
    });
    await assert.rejects(
      () =>
        promoteDynActor(store, 'promote_map', 'RX1', {
          varId: 'dyn_r1',
          when: { quest: 'Q', state: 'done' },
        }),
      (error: unknown) =>
        error instanceof DynPromotionError && error.code === 'DYN_PROMOTE_VAR_EXISTS',
    );
    await assert.rejects(
      () =>
        promoteDynActor(store, 'promote_map', 'C1', {
          varId: 'dyn_player',
          when: { quest: 'Q', state: 'done' },
        }),
      (error: unknown) =>
        error instanceof DynPromotionError && error.code === 'DYN_PROMOTE_UNSUPPORTED',
    );
  } finally {
    await cleanup(dir);
  }
});

test('DYN demote moves an actor to last_known without deleting it', async () => {
  const { dir, store } = await promoteStore();
  try {
    const first = await demoteDynActor(store, 'promote_map', 'RX1', { now: 200 });
    assert.equal(first.changed, true);
    assert.equal(first.actor.state, 'last_known');
    const persisted = await loadDynState(store, 'promote_map');
    assert.equal(persisted?.state.actors.find((item) => item.id === 'RX1')?.state, 'last_known');

    const second = await demoteDynActor(store, 'promote_map', 'RX1', { now: 200 });
    assert.equal(second.changed, false);
  } finally {
    await cleanup(dir);
  }
});
