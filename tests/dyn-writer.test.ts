import test from 'node:test';
import assert from 'node:assert/strict';
import type { DynActor, HashString } from '../src/core/hash/types.ts';
import { loadDynState, writeDynState } from '../src/map/dyn-store.ts';
import { DynWriter } from '../src/map/dyn-writer.ts';
import { loadLogEvents } from '../src/map/log-store.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

function actor(pos: [number, number]): DynActor {
  return {
    id: 'C1',
    kind: 'player',
    pos,
    state: 'current',
    conf: 1,
    version: 1,
    last_seen: 100,
    ttl: 3600,
    source: 'manual',
  };
}

async function writerStore(): Promise<{ dir: string; store: MapStore; writer: DynWriter }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'writer_map' });
  const saved = await store.save(result.base, result);
  await writeDynState(store, 'writer_map', {
    schema: 'dsh-map/dyn/2',
    map_id: 'writer_map',
    base_hash: saved.hash as HashString,
    rev: 1,
    actors: [actor([1, 1])],
    changes: [],
  }, {});
  return { dir, store, writer: new DynWriter(store) };
}

test('DynWriter serializes concurrent batches per map', async () => {
  const { dir, store, writer } = await writerStore();
  try {
    const bundle = await loadDynState(store, 'writer_map');
    const current = bundle!.state.actors[0]!;
    await Promise.all([
      writer.apply('writer_map', [
        { op: 'update', id: 'C1', actor: { ...current, pos: [2, 2] } },
      ]),
      writer.apply('writer_map', [
        { op: 'update', id: 'C1', actor: { ...current, pos: [3, 3] } },
      ]),
    ]);
    const after = await loadDynState(store, 'writer_map');
    assert.equal(after?.state.rev, 3);
    assert.deepEqual(after?.state.actors[0]?.pos, [3, 3]);
  } finally {
    await cleanup(dir);
  }
});

test('DynWriter keeps optimistic conflicts and logs them', async () => {
  const { dir, store, writer } = await writerStore();
  try {
    const bundle = await loadDynState(store, 'writer_map');
    const current = bundle!.state.actors[0]!;
    const results = await Promise.allSettled([
      writer.apply(
        'writer_map',
        [{ op: 'update', id: 'C1', actor: { ...current, pos: [2, 2] } }],
        { expected_rev: 1 },
      ),
      writer.apply(
        'writer_map',
        [{ op: 'update', id: 'C1', actor: { ...current, pos: [3, 3] } }],
        { expected_rev: 1 },
      ),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.ok(rejected && rejected.status === 'rejected');
    assert.equal(
      (rejected.reason as { code?: string }).code,
      'ERR_DYN_CONFLICT',
    );
    const log = await loadLogEvents(store, 'writer_map');
    assert.equal(log.events.filter((event) => event.type === 'conflict').length, 1);
    const conflict = log.events.find((event) => event.type === 'conflict');
    const conflictValues = conflict?.payload?.values as
      | { expected_rev?: number }
      | undefined;
    assert.equal(conflictValues?.expected_rev, 1);
  } finally {
    await cleanup(dir);
  }
});
