import test from 'node:test';
import assert from 'node:assert/strict';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { computeRoute } from '../src/nav/route.ts';
import { MapIndex, MapQueryError } from '../src/query/index.ts';
import type { LoadedMap } from '../src/map/types.ts';

function routeMap(): LoadedMap {
  const walkable = new Uint8Array(25).fill(1);
  const base = createBase(5, 5, { id: 'route_map', name: 'Route map', source: 'manual' });
  attachBinaryLayers(base, { walkable });
  base.entities = {
    spawns: [{ id: 'S1', pos: [0, 0] }],
    pois: [
      { id: 'P1', pos: [4, 4], kind: 'shop', name: 'Target' },
      { id: 'P2', pos: [4, 0], kind: 'home', name: 'Home' },
      { id: 'P3', pos: [4, 1], kind: 'shop', name: 'Side Shop' },
    ],
  };
  base.derived = { chokes: [{ id: 'K1', pos: [2, 2], width: 1 }] };
  return { base, walkable };
}

test('route returns cost, steps, landmarks and a compact text', () => {
  const map = routeMap();
  const index = new MapIndex(map);
  const route = computeRoute(index, 'S1', 'P1');
  assert.equal(route.found, true);
  assert.equal(route.steps, 4);
  assert.ok(Math.abs(route.cost - 4 * Math.SQRT2) < 1e-9);
  assert.deepEqual(route.landmarks.map((entity) => entity.id), ['K1']);
  assert.equal(route.text, 'R S1 -> P1 via K1 | 5.7t | 4 steps');
  assert.equal(route.path.length, 5);
});

test('route can suppress landmarks', () => {
  const index = new MapIndex(routeMap());
  const route = computeRoute(index, 'S1', 'P1', { landmarks: 0 });
  assert.equal(route.found, true);
  assert.deepEqual(route.landmarks, []);
  assert.equal(route.text, 'R S1 -> P1 | 5.7t | 4 steps');
});

test('landmark radius controls how far entities can be included', () => {
  const index = new MapIndex(routeMap());
  const narrow = computeRoute(index, 'S1', 'P1', { landmarkRadius: 1.5 });
  assert.deepEqual(narrow.landmarks.map((entity) => entity.id), ['K1']);
  const wide = computeRoute(index, 'S1', 'P1', { landmarkRadius: 3 });
  assert.ok(wide.landmarks.some((entity) => entity.id === 'P3'));
});

test('route reports NO_PATH and unknown ids', () => {
  const walkable = Uint8Array.from([
    1, 0, 1,
    1, 0, 1,
    1, 0, 1,
  ]);
  const base = createBase(3, 3, { id: 'blocked_map', name: 'Blocked', source: 'manual' });
  attachBinaryLayers(base, { walkable });
  base.entities = { spawns: [{ id: 'S1', pos: [0, 0] }], pois: [{ id: 'P1', pos: [2, 0], kind: 'shop' }] };
  const index = new MapIndex({ base, walkable });
  const route = computeRoute(index, 'S1', 'P1');
  assert.equal(route.found, false);
  assert.equal(route.reason, 'NO_PATH');
  assert.deepEqual(route.path, []);
  assert.throws(
    () => computeRoute(index, 'NOPE', 'P1'),
    (error: unknown) => error instanceof MapQueryError && error.code === 'UNKNOWN_ID',
  );
});

test('route selects HPA on large maps and exposes the algorithm', () => {
  const width = 200;
  const height = 200;
  const walkable = new Uint8Array(width * height).fill(1);
  const base = createBase(width, height, { id: 'route_hpa', name: 'HPA', source: 'manual' });
  attachBinaryLayers(base, { walkable });
  base.entities = {
    spawns: [{ id: 'S1', pos: [0, 0] }],
    pois: [{ id: 'P1', pos: [199, 199], kind: 'shop' }],
  };
  const index = new MapIndex({ base, walkable });
  const hpa = computeRoute(index, 'S1', 'P1', { landmarks: 0 });
  assert.equal(hpa.found, true);
  assert.equal(hpa.algorithm, 'hpa');
  assert.equal(hpa.path[0]?.[0], 0);
  assert.equal(hpa.path[hpa.path.length - 1]?.[0], 199);

  const plain = computeRoute(index, 'S1', 'P1', { landmarks: 0, hpa: false });
  assert.equal(plain.found, true);
  assert.equal(plain.algorithm, 'astar');
  assert.ok(hpa.cost <= plain.cost * 1.05);

  const small = computeRoute(new MapIndex(routeMap()), 'S1', 'P1');
  assert.equal(small.algorithm, 'astar');
});

test('route reports missing walkable and unsupported movement', () => {
  const map = routeMap();
  const noWalkable: LoadedMap = { base: map.base };
  const missing = computeRoute(new MapIndex(noWalkable), 'S1', 'P1');
  assert.equal(missing.reason, 'NO_WALKABLE');

  const free = routeMap();
  free.base.profile.movement = 'free2d';
  free.base.rules.movement = 'free2d';
  const unsupported = computeRoute(new MapIndex(free), 'S1', 'P1');
  assert.equal(unsupported.reason, 'UNSUPPORTED_MOVEMENT');
});
