import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appendLog, loadLogEvents } from '../src/map/log-store.ts';
import { computeLogMetrics } from '../src/map/log-metrics.ts';
import { replayLog } from '../src/map/log-replay.ts';
import { selectActiveVars, type VarPatch } from '../src/map/var.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

async function replayStore(): Promise<{ dir: string; store: MapStore; baseHash: string }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'replay_map' });
  const saved = await store.save(result.base, result);
  return { dir, store, baseHash: saved.hash };
}

test('LOG replay rebuilds DYN actors at a past time without writing files', async () => {
  const { dir, store, baseHash } = await replayStore();
  try {
    await appendLog(store, 'replay_map', {
      type: 'dyn_write',
      source: 'cli',
      t: 100,
      payload: {
        id: 'C1',
        kind: 'player',
        pos: [1, 1],
        state: 'current',
        conf: 1,
        ttl: 10,
        version: 1,
      },
    });
    await appendLog(store, 'replay_map', {
      type: 'dyn_write',
      source: 'cli',
      t: 101,
      payload: {
        id: 'E1',
        kind: 'enemy',
        pos: [2, 2],
        state: 'current',
        conf: 0.8,
        ttl: 10,
        version: 1,
      },
    });
    await appendLog(store, 'replay_map', {
      type: 'entity_move',
      source: 'cli',
      t: 102,
      payload: { id: 'E1', from: [2, 2], to: [3, 3] },
    });
    await appendLog(store, 'replay_map', {
      type: 'dyn_expire',
      source: 'cli',
      t: 103,
      payload: { id: 'E1', at: 103 },
    });
    await appendLog(store, 'replay_map', {
      type: 'var_activate',
      source: 'cli',
      t: 102,
      payload: { var_id: 'night', priority: 10, when: { save: 'slot1' } },
    });

    const loaded = await store.load('replay_map');
    const log = await loadLogEvents(store, 'replay_map');
    assert.equal(log.issues.length, 0);

    const early = replayLog(loaded, log, 100.5);
    assert.deepEqual(early.actors.map((actor) => actor.id), ['C1']);
    assert.equal(early.facts[0]?.state, 'current');
    assert.equal(early.last_seq, 1);

    const both = replayLog(loaded, log, 101.5);
    assert.deepEqual(both.actors.map((actor) => actor.id), ['C1', 'E1']);

    const moved = replayLog(loaded, log, 102.5);
    assert.deepEqual(moved.actors.find((actor) => actor.id === 'E1')?.pos, [3, 3]);
    assert.deepEqual(moved.active_vars, ['night']);

    const routed = replayLog(loaded, log, 102.5, { route: { from: 'C1', to: 'E1' } });
    assert.equal(routed.route?.found, true);
    assert.ok(routed.route?.cost !== undefined);

    const patch: VarPatch = {
      schema: 'dsh-map/var/1',
      var_id: 'open_corner',
      map_id: 'replay_map',
      scope: 'quest',
      priority: 1,
      when: { quest: 'OPEN', state: 'done' },
      chunks: [{ cx: 0, cy: 0, tiles: [{ x: 0, y: 0, layer: 'walkable', from: 1, to: 0 }] }],
      entities: [],
      portals: [],
      regions: [],
      meta: { source: 'human', confidence: 1, version: 1 },
    };
    const varSet = selectActiveVars('replay_map', [patch], { quests: { OPEN: 'done' } });
    const withVar = replayLog(loaded, log, 102.5, {
      varSet,
      route: { from: 'C1', to: 'E1' },
    });
    assert.equal(withVar.var_set_hash, varSet.var_set_hash);
    assert.equal(withVar.route?.found, true);

    const expired = replayLog(loaded, log, 103.5);
    assert.deepEqual(expired.actors.map((actor) => actor.id), ['C1']);

    assert.equal(existsSync(join(dir, 'replay_map', 'dyn', 'state.json')), false);
    const baseAfter = await readFile(join(dir, 'replay_map', 'base.json'));
    assert.ok(baseAfter.length > 0);

    const metrics = computeLogMetrics(log);
    assert.equal(metrics.events, 5);
    assert.equal(metrics.dyn_write, 2);
    assert.equal(metrics.dyn_expire, 1);
    assert.equal(metrics.conflicts, 0);
  } finally {
    await cleanup(dir);
  }
});

test('LOG replay is read-only even when a DYN state already exists', async () => {
  const { dir, store, baseHash } = await replayStore();
  try {
    const dynDir = join(dir, 'replay_map', 'dyn');
    const statePath = join(dynDir, 'state.json');
    const state = `${JSON.stringify(
      {
        schema: 'dsh-map/dyn/2',
        map_id: 'replay_map',
        base_hash: baseHash,
        rev: 1,
        actors: [],
        changes: [],
      },
      null,
      2,
    )}\n`;
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(dynDir, { recursive: true });
    await writeFile(statePath, state);
    const before = await readFile(statePath);
    await appendLog(store, 'replay_map', {
      type: 'dyn_write',
      source: 'cli',
      t: 10,
      payload: { id: 'C1', kind: 'player', pos: [1, 1], conf: 1 },
    });
    const loaded = await store.load('replay_map');
    const log = await loadLogEvents(store, 'replay_map');
    replayLog(loaded, log, 20);
    assert.deepEqual(await readFile(statePath), before);
  } finally {
    await cleanup(dir);
  }
});
