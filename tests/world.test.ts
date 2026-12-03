import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderCard } from '../src/card/index.ts';
import { buildWorldSnapshot, loadWorldSnapshot } from '../src/map/world.ts';
import { writePreviewArtifacts } from '../src/map/preview-image.ts';
import { writeDynState } from '../src/map/dyn-store.ts';
import { MapStore } from '../src/map/store.ts';
import { selectActiveVars, type VarPatch } from '../src/map/var.ts';
import { MapIndex } from '../src/query/index.ts';
import { handleMap } from '../src/tool/map.ts';
import { handleNav } from '../src/tool/nav.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

async function worldStore(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'world_map' });
  result.base.entities.spawns = [{ id: 'S1', pos: [0, 0] }];
  result.base.entities.pois = [{ id: 'P1', pos: [6, 6], kind: 'shop', name: 'Shop' }];
  const saved = await store.save(result.base, result);
  const now = Date.now() / 1000;
  await writeDynState(
    store,
    'world_map',
    {
      schema: 'dsh-map/dyn/2',
      map_id: 'world_map',
      base_hash: saved.hash as `sha256:${string}`,
      rev: 1,
      actors: [
        {
          id: 'C1',
          kind: 'player',
          pos: [1, 1],
          state: 'current',
          conf: 1,
          version: 1,
          last_seen: now,
          ttl: 3600,
          source: 'manual',
          blocking: true,
        },
        {
          id: 'E1',
          kind: 'enemy',
          pos: [2, 2],
          state: 'current',
          conf: 0.8,
          version: 1,
          last_seen: now - 100,
          ttl: 5,
          source: 'vision',
        },
        {
          id: 'N1',
          kind: 'npc',
          pos: [3, 3],
          state: 'current',
          conf: 0.9,
          version: 1,
          last_seen: now,
          ttl: 3600,
          source: 'import',
        },
      ],
      changes: [],
    },
    {},
  );
  return { dir, store };
}

test('WorldSnapshot overlays TTL-filtered DYN facts on BASE without mutation', async () => {
  const { dir, store } = await worldStore();
  try {
    const loaded = await store.load('world_map');
    const snapshot = await loadWorldSnapshot(store, 'world_map', { now: Date.now() / 1000 });
    assert.equal(snapshot.base.id, 'world_map');
    assert.equal(snapshot.player?.actor.id, 'C1');
    assert.deepEqual(
      snapshot.facts.map((fact) => fact.actor.id).sort(),
      ['C1', 'N1'],
    );
    assert.ok(snapshot.dyn_hash);
    assert.equal(snapshot.summary.players, 1);
    assert.equal(snapshot.summary.expired, 1);

    const later = buildWorldSnapshot(loaded, {
      dyn: snapshot.dyn,
      now: Date.now() / 1000 + 10_000,
    });
    assert.equal(later.player, undefined);
    assert.equal(later.snapshot_hash, snapshot.snapshot_hash);
    assert.deepEqual(loaded.base.entities.spawns?.map((spawn) => spawn.id), ['S1']);

    const patch: VarPatch = {
      schema: 'dsh-map/var/1',
      var_id: 'open_corner',
      map_id: 'world_map',
      scope: 'quest',
      priority: 1,
      when: { quest: 'OPEN', state: 'done' },
      chunks: [{ cx: 0, cy: 0, tiles: [{ x: 0, y: 0, layer: 'walkable', from: 1, to: 0 }] }],
      entities: [],
      portals: [],
      regions: [],
      meta: { source: 'human', confidence: 1, version: 1 },
    };
    const varSet = selectActiveVars('world_map', [patch], { quests: { OPEN: 'done' } });
    const withVar = buildWorldSnapshot(loaded, {
      dyn: snapshot.dyn,
      now: Date.now() / 1000,
      varSet,
    });
    assert.equal(withVar.map.walkable?.[0], 0);
    assert.equal(withVar.var_set_hash, varSet.var_set_hash);
    assert.notEqual(withVar.snapshot_hash, snapshot.snapshot_hash);
  } finally {
    await cleanup(dir);
  }
});

test('MapIndex, card and map tool read DYN actors as a read-only overlay', async () => {
  const { dir, store } = await worldStore();
  try {
    const snapshot = await loadWorldSnapshot(store, 'world_map', { now: Date.now() / 1000 });
    const index = new MapIndex(snapshot.map, { dyn: snapshot.facts });
    assert.equal(index.entity('C1')?.group, 'actor');
    assert.equal(index.entity('C1')?.dyn, true);
    assert.deepEqual(index.group('actor').map((entity) => entity.id).sort(), ['C1', 'N1']);
    assert.deepEqual(index.search('enemy'), []);
    assert.equal(index.nearest([1, 1], ['player'])[0]?.id, 'C1');

    const card = renderCard(snapshot.map, {
      dyn: { rev: snapshot.dyn!.state.rev, facts: snapshot.facts },
    });
    assert.match(card, /\nDYN\n/);
    assert.match(card, /C1 player \(1,1\) current conf=1\.00 blocking/);
    assert.match(card, /N1 npc \(3,3\) current conf=0\.90/);

    const status = await handleMap({ op: 'status', map_id: 'world_map' }, store);
    assert.match(status.text, /dyn rev=1 player=C1@1,1/);
    assert.equal((status.meta.dyn as { players: number }).players, 1);

    const near = await handleMap({ op: 'near', map_id: 'world_map', at: 'C1', radius: 3 }, store);
    assert.match(near.text, /C1 player .*\[current conf=1\.00\]/);

    const where = await handleMap({ op: 'where', map_id: 'world_map', at: 'C1' }, store);
    assert.match(where.text, /dyn=current/);

    const cardTool = await handleMap({ op: 'card', map_id: 'world_map', scope: 'brief' }, store);
    assert.match(cardTool.text, /\nDYN\n/);
    // No explicit focus: the card must still sort by the DYN player, and name the id rather than a raw point.
    assert.match(cardTool.text, /\nfocus=C1/);

    const withContext = await handleMap(
      { op: 'status', map_id: 'world_map', context: { quests: { OPEN: 'done' } } },
      store,
    );
    assert.match(withContext.meta.var_set_hash as string, /^sha256:/);
  } finally {
    await cleanup(dir);
  }
});

test('nav defaults to the DYN player and preview renders DYN actors', async () => {
  const { dir, store } = await worldStore();
  try {
    const route = await handleNav({ op: 'route', map_id: 'world_map', to: 'P1' }, store);
    assert.equal(route.text.startsWith('R C1 -> P1'), true, route.text);
    assert.ok((route.meta.path as unknown[]).length > 1);
    assert.ok(route.meta.dyn_hash);

    const withContext = await handleNav(
      { op: 'route', map_id: 'world_map', to: 'P1', context: { quests: { OPEN: 'done' } } },
      store,
    );
    assert.match(withContext.meta.var_set_hash as string, /^sha256:/);

    const loaded = await store.load('world_map');
    const preview = await writePreviewArtifacts(store, loaded);
    const svg = await readFile(preview.svgPath, 'utf8');
    assert.match(svg, /C1/);
    assert.match(svg, /N1/);
  } finally {
    await cleanup(dir);
  }
});
