import test from 'node:test';
import assert from 'node:assert/strict';
import { astar } from '../src/nav/astar.ts';
import { DStarLite, dstarLite } from '../src/nav/dstar.ts';
import type { Pos } from '../src/map/types.ts';

function grid(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height).fill(1);
}

function pathCost(path: readonly Pos[]): number {
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    const dx = Math.abs(path[i]![0] - path[i - 1]![0]);
    const dy = Math.abs(path[i]![1] - path[i - 1]![1]);
    total += dx !== 0 && dy !== 0 ? Math.SQRT2 : 1;
  }
  return total;
}

test('D* Lite initial plan matches A* on an open grid', () => {
  const width = 12;
  const height = 12;
  const walkable = grid(width, height);
  const reference = astar({ walkable, width, height, start: [0, 0], goal: [11, 11], movement: 'grid8' });
  const result = dstarLite({ width, height, walkable, start: [0, 0], goal: [11, 11] });
  assert.equal(result.found, true);
  assert.equal(result.algorithm, 'dstar');
  assert.ok(Math.abs(result.cost - reference.cost) < 1e-9, `${result.cost} vs ${reference.cost}`);
  assert.deepEqual(result.path[0], [0, 0]);
  assert.deepEqual(result.path[result.path.length - 1], [11, 11]);
});

test('D* Lite repairs the path after a new obstacle appears', () => {
  const width = 12;
  const height = 12;
  const walkable = grid(width, height);
  const planner = new DStarLite({ width, height, walkable, start: [0, 6], goal: [11, 6] });
  const first = planner.replan();
  assert.equal(first.found, true);
  const initialCost = pathCost(first.path);

  // Wall off the direct corridor except a gap one row down.
  for (let y = 0; y < 10; y++) planner.updateCell([6, y], false);
  const repaired = planner.replan();
  assert.equal(repaired.found, true);
  assert.ok(repaired.cost > initialCost);
  for (const [x, y] of repaired.path) {
    assert.equal(walkable[y * width + x], 1, `path crosses the new wall at ${x},${y}`);
  }
  assert.deepEqual(repaired.path[repaired.path.length - 1], [11, 6]);
});

test('D* Lite reports unreachable once the goal is sealed', () => {
  const width = 8;
  const height = 8;
  const walkable = grid(width, height);
  const planner = new DStarLite({ width, height, walkable, start: [0, 0], goal: [7, 7] });
  assert.equal(planner.replan().found, true);
  // Seal the goal on all 8 neighbours (grid8 allows diagonals).
  for (const [dx, dy] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ] as ReadonlyArray<readonly [number, number]>) {
    planner.updateCell([7 + dx, 7 + dy], false);
  }
  const blocked = planner.replan();
  assert.equal(blocked.found, false);
  assert.equal(blocked.path.length, 0);
});

test('D* Lite replans after the start moves without resetting the tree', () => {
  const width = 10;
  const height = 10;
  const walkable = grid(width, height);
  const planner = new DStarLite({ width, height, walkable, start: [0, 0], goal: [9, 9] });
  const first = planner.replan();
  assert.equal(first.found, true);
  planner.moveStart([5, 5]);
  const second = planner.replan();
  assert.equal(second.found, true);
  assert.deepEqual(second.path[0], [5, 5]);
  assert.ok(second.cost <= first.cost);
});

test('D* Lite handles grid4 movement', () => {
  const width = 6;
  const height = 6;
  const walkable = grid(width, height);
  const reference = astar({ walkable, width, height, start: [0, 0], goal: [5, 5], movement: 'grid4' });
  const result = dstarLite({ width, height, walkable, start: [0, 0], goal: [5, 5], movement: 'grid4' });
  assert.equal(result.found, true);
  assert.ok(Math.abs(result.cost - reference.cost) < 1e-9);
  for (let i = 1; i < result.path.length; i++) {
    const dx = Math.abs(result.path[i]![0] - result.path[i - 1]![0]);
    const dy = Math.abs(result.path[i]![1] - result.path[i - 1]![1]);
    assert.equal(dx + dy, 1, 'grid4 path must not move diagonally');
  }
});
