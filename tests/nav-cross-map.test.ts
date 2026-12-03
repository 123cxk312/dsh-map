import test from 'node:test';
import assert from 'node:assert/strict';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { crossMapRoute, findMapChain, portalRequirementMet, type PortalEdge } from '../src/nav/cross-map.ts';
import { buildWorldSnapshot } from '../src/map/world.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, tempDir } from './helpers.ts';
import type { LoadedMap, Portal, Pos } from '../src/map/types.ts';

function mapWithPortals(
  id: string,
  width: number,
  height: number,
  portals: Portal[],
): LoadedMap {
  const walkable = new Uint8Array(width * height).fill(1);
  const base = createBase(width, height, { id, name: id, source: 'manual' });
  attachBinaryLayers(base, { walkable });
  base.entities = {
    spawns: [{ id: 'S1', pos: [1, 1] }],
    portals,
  };
  return { base, walkable };
}

function snapshotOf(map: LoadedMap) {
  return buildWorldSnapshot(map, {});
}

function edge(
  mapId: string,
  portalId: string,
  pos: Pos,
  toMap: string,
  toPortal: string,
  extra: Partial<PortalEdge> = {},
): PortalEdge {
  return {
    mapId,
    portalId,
    pos,
    to: { map_id: toMap, portal_id: toPortal },
    cost: 1,
    oneWay: false,
    ...extra,
  };
}

test('portal requirements gate cross-map edges', () => {
  assert.equal(portalRequirementMet(undefined, undefined), true);
  assert.equal(portalRequirementMet({ quest: 'Q1', state: 'done' }, undefined), false);
  assert.equal(
    portalRequirementMet({ quest: 'Q1', state: 'done' }, { quests: { Q1: 'done' } }),
    true,
  );
  assert.equal(
    portalRequirementMet({ quest: 'Q1', state: 'done' }, { quests: { Q1: 'in_progress' } }),
    false,
  );
  assert.equal(portalRequirementMet({ flag: 'F1' }, { flags: { F1: true } }), true);
  assert.equal(portalRequirementMet({ flag: 'F1', eq: false }, { flags: { F1: true } }), false);
});

test('findMapChain resolves a two-hop map sequence and reports missing requirements', () => {
  const edges: PortalEdge[] = [
    edge('A', 'X1', [5, 5], 'B', 'Y1'),
    edge('B', 'Y1', [1, 1], 'A', 'X1'),
    edge('B', 'Y2', [8, 8], 'C', 'Z1', { req: { quest: 'Q9', state: 'done' } }),
  ];
  const open = findMapChain(edges, 'A', 'B', undefined);
  assert.deepEqual(open.maps, ['A', 'B']);

  const blocked = findMapChain(edges, 'A', 'C', undefined);
  assert.equal(blocked.maps, null);
  assert.equal(blocked.missing.length, 1);
  assert.equal(blocked.missing[0]?.quest, 'Q9');

  const satisfied = findMapChain(edges, 'A', 'C', { quests: { Q9: 'done' } });
  assert.deepEqual(satisfied.maps, ['A', 'B', 'C']);
});

test('crossMapRoute chains per-map legs through portals', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const mapA = mapWithPortals('map_a', 10, 10, [
      { id: 'X1', pos: [8, 5], to: { map_id: 'map_b', portal_id: 'Y1' } },
    ]);
    const mapB = mapWithPortals('map_b', 10, 10, [
      { id: 'Y1', pos: [1, 5], to: { map_id: 'map_a', portal_id: 'X1' } },
    ]);
    await store.save(mapA.base, { walkable: mapA.walkable });
    await store.save(mapB.base, { walkable: mapB.walkable });

    const snapshots = new Map([
      ['map_a', snapshotOf(mapA)],
      ['map_b', snapshotOf(mapB)],
    ]);
    const route = await crossMapRoute({
      store,
      fromMap: 'map_a',
      toMap: 'map_b',
      from: 'S1',
      to: [8, 8],
      load: async (mapId) => {
        const snapshot = snapshots.get(mapId);
        if (snapshot === undefined) throw new Error(`no snapshot ${mapId}`);
        return snapshot;
      },
    });
    assert.equal(route.found, true);
    assert.deepEqual(route.maps, ['map_a', 'map_b']);
    assert.equal(route.legs.length, 2);
    assert.equal(route.legs[0]?.map_id, 'map_a');
    assert.equal(route.legs[0]?.via_portal, 'X1');
    assert.equal(route.legs[1]?.map_id, 'map_b');
    assert.ok(route.cost > 0);
    for (const leg of route.legs) {
      assert.ok(leg.path.length >= 1);
    }
  } finally {
    await cleanup(dir);
  }
});

test('crossMapRoute reports REQUIREMENT when a portal is gated', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const mapA = mapWithPortals('gate_a', 8, 8, [
      {
        id: 'X1',
        pos: [6, 4],
        to: { map_id: 'gate_b', portal_id: 'Y1' },
        req: { quest: 'Q7', state: 'done' },
      },
    ]);
    const mapB = mapWithPortals('gate_b', 8, 8, [
      { id: 'Y1', pos: [1, 4], to: { map_id: 'gate_a', portal_id: 'X1' } },
    ]);
    await store.save(mapA.base, { walkable: mapA.walkable });
    await store.save(mapB.base, { walkable: mapB.walkable });
    const snapshots = new Map([
      ['gate_a', snapshotOf(mapA)],
      ['gate_b', snapshotOf(mapB)],
    ]);
    const route = await crossMapRoute({
      store,
      fromMap: 'gate_a',
      toMap: 'gate_b',
      from: 'S1',
      to: [6, 6],
      load: async (mapId) => snapshots.get(mapId)!,
    });
    assert.equal(route.found, false);
    assert.equal(route.reason, 'REQUIREMENT');
    assert.equal(route.missing?.[0]?.quest, 'Q7');
  } finally {
    await cleanup(dir);
  }
});

test('crossMapRoute uses the requirement-checked portal', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    // Two portals connect the same pair of maps; the first is gated. Picking the first edge by array order would
    // route the player through a door the context does not open.
    const mapA = mapWithPortals('pick_a', 10, 10, [
      {
        id: 'X_BLOCKED',
        pos: [8, 2],
        to: { map_id: 'pick_b', portal_id: 'Y1' },
        req: { quest: 'Q7', state: 'done' },
      },
      { id: 'X_OPEN', pos: [8, 7], to: { map_id: 'pick_b', portal_id: 'Y1' } },
    ]);
    const mapB = mapWithPortals('pick_b', 10, 10, [
      { id: 'Y1', pos: [1, 5], to: { map_id: 'pick_a', portal_id: 'X_OPEN' } },
    ]);
    await store.save(mapA.base, { walkable: mapA.walkable });
    await store.save(mapB.base, { walkable: mapB.walkable });
    const snapshots = new Map([
      ['pick_a', snapshotOf(mapA)],
      ['pick_b', snapshotOf(mapB)],
    ]);
    const route = await crossMapRoute({
      store,
      fromMap: 'pick_a',
      toMap: 'pick_b',
      from: 'S1',
      to: [8, 8],
      load: async (mapId) => snapshots.get(mapId)!,
    });
    assert.equal(route.found, true);
    assert.equal(route.legs[0]?.via_portal, 'X_OPEN');
  } finally {
    await cleanup(dir);
  }
});

test('crossMapRoute reports PORTAL_MISSING when the target portal is absent', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const mapA = mapWithPortals('miss_a', 10, 10, [
      { id: 'X1', pos: [8, 5], to: { map_id: 'miss_b', portal_id: 'Y1' } },
    ]);
    // The edge promises Y1 on miss_b, but that map has no portals. Continuing would keep the old cursor and
    // still report found:true.
    const mapB = mapWithPortals('miss_b', 10, 10, []);
    await store.save(mapA.base, { walkable: mapA.walkable });
    await store.save(mapB.base, { walkable: mapB.walkable });
    const snapshots = new Map([
      ['miss_a', snapshotOf(mapA)],
      ['miss_b', snapshotOf(mapB)],
    ]);
    const route = await crossMapRoute({
      store,
      fromMap: 'miss_a',
      toMap: 'miss_b',
      from: 'S1',
      to: [8, 8],
      load: async (mapId) => snapshots.get(mapId)!,
    });
    assert.equal(route.found, false);
    assert.equal(route.reason, 'PORTAL_MISSING');
  } finally {
    await cleanup(dir);
  }
});
