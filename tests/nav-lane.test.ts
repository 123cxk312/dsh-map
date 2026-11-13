import test from 'node:test';
import assert from 'node:assert/strict';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { buildLaneGraph, computeLaneRoute, laneIssues } from '../src/nav/lane.ts';
import type { Lane, LoadedMap } from '../src/map/types.ts';

function laneMap(width: number, height: number, lanes: Lane[]): LoadedMap {
  const walkable = new Uint8Array(width * height).fill(1);
  const base = createBase(width, height, { id: 'lane_map', name: 'Lanes', source: 'manual' });
  attachBinaryLayers(base, { walkable });
  base.profile = {
    perspective: 'lane',
    movement: 'lane',
    gravity: false,
    abilities: [],
    interaction: 'proximity',
    view: 'top_down',
    canonical: 'lane2d',
  };
  base.coord.type = 'grid2d';
  base.rules = { ...base.rules, movement: 'lane' } as typeof base.rules;
  base.entities = {
    spawns: [{ id: 'S1', pos: [0, 0] }],
    lanes,
  };
  return { base, walkable };
}

test('lane graph turns waypoints into directed segments', () => {
  const map = laneMap(20, 20, [
    { id: 'L1', waypoints: [[0, 0], [5, 0], [10, 0]] },
    { id: 'L2', waypoints: [[10, 0], [10, 10]], direction: 'both' },
  ]);
  const graph = buildLaneGraph(map);
  // L1 has 2 segments, L2 has 1 forward + 1 reverse.
  assert.equal(graph.segments.length, 4);
  assert.equal(graph.byLane.get('L1')?.length, 2);
  assert.equal(graph.byLane.get('L2')?.length, 2);
  assert.deepEqual(laneIssues(map), []);
});

test('lane route follows one lane end to end', () => {
  const map = laneMap(20, 20, [{ id: 'L1', waypoints: [[0, 0], [5, 0], [10, 0]] }]);
  const route = computeLaneRoute(map, { from: [0, 0], to: [10, 0] });
  assert.equal(route.found, true);
  assert.deepEqual(route.lanes, ['L1']);
  assert.equal(route.cost, 10);
  assert.deepEqual(route.path[0], [0, 0]);
  assert.deepEqual(route.path[route.path.length - 1], [10, 0]);
});

test('lane route transfers between connected lanes', () => {
  const map = laneMap(20, 20, [
    { id: 'L1', waypoints: [[0, 0], [10, 0]] },
    { id: 'L2', waypoints: [[10, 0], [10, 10]] },
  ]);
  const route = computeLaneRoute(map, { from: [0, 0], to: [10, 10] });
  assert.equal(route.found, true);
  assert.deepEqual(route.lanes, ['L1', 'L2']);
  assert.equal(route.cost, 10 + 2 + 10);
});

test('lane route reports NO_CONNECTION for disconnected lanes', () => {
  const map = laneMap(20, 20, [
    { id: 'L1', waypoints: [[0, 0], [5, 0]] },
    { id: 'L2', waypoints: [[12, 12], [18, 18]] },
  ]);
  const route = computeLaneRoute(map, { from: [0, 0], to: [18, 18] });
  assert.equal(route.found, false);
  assert.equal(route.reason, 'NO_CONNECTION');
});

test('lane route can be requested by lane id', () => {
  const map = laneMap(20, 20, [
    { id: 'L1', waypoints: [[0, 0], [8, 0]] },
    { id: 'L2', waypoints: [[8, 0], [8, 8]] },
  ]);
  const route = computeLaneRoute(map, { fromLane: 'L1', toLane: 'L2' });
  assert.equal(route.found, true);
  assert.deepEqual(route.lanes, ['L1', 'L2']);
});

test('lane validation flags short and out-of-bounds lanes', () => {
  const map = laneMap(10, 10, [
    { id: 'L1', waypoints: [[0, 0]] },
    { id: 'L1', waypoints: [[0, 0], [50, 50]] },
  ]);
  const issues = laneIssues(map);
  assert.ok(issues.some((issue) => issue.includes('at least two waypoints')));
  assert.ok(issues.some((issue) => issue.includes('duplicate lane id')));
  assert.ok(issues.some((issue) => issue.includes('outside the map')));
});
