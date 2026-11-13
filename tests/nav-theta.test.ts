import test from 'node:test';
import assert from 'node:assert/strict';
import { astar } from '../src/nav/astar.ts';
import { astarTheta } from '../src/nav/theta.ts';
import type { Pos } from '../src/map/types.ts';

function grid(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height).fill(1);
}

function pathLength(path: readonly Pos[]): number {
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    total += Math.hypot(path[i]![0] - path[i - 1]![0], path[i]![1] - path[i - 1]![1]);
  }
  return total;
}

function assertWalkable(path: readonly Pos[], walkable: Uint8Array, width: number): void {
  for (const [x, y] of path) {
    assert.equal(walkable[y * width + x], 1, `path crosses a wall at ${x},${y}`);
  }
}

test('Theta* produces a straight line on an empty grid', () => {
  const width = 10;
  const height = 10;
  const walkable = grid(width, height);
  const result = astarTheta({ walkable, width, height, start: [0, 0], goal: [9, 9] });
  assert.equal(result.algorithm, 'theta');
  assert.equal(result.found, true);
  const straight = Math.hypot(9, 9);
  assert.ok(Math.abs(result.cost - straight) < 1e-9, `${result.cost} vs ${straight}`);
  // Rasterised straight line has exactly one cell per step.
  assert.equal(result.path.length, 10);
  assert.deepEqual(result.path[0], [0, 0]);
  assert.deepEqual(result.path[result.path.length - 1], [9, 9]);
  assertWalkable(result.path, walkable, width);
});

test('Theta* is never longer than A* on open maps', () => {
  const width = 16;
  const height = 16;
  const walkable = grid(width, height);
  for (const [start, goal] of [
    [[0, 0], [15, 4]],
    [[2, 13], [14, 1]],
    [[0, 15], [15, 0]],
    [[5, 5], [5, 12]],
  ] as ReadonlyArray<readonly [Pos, Pos]>) {
    const a = astar({ walkable, width, height, start, goal, movement: 'grid8', cornerCutting: true });
    const t = astarTheta({ walkable, width, height, start, goal, cornerCutting: true });
    assert.equal(t.found, true);
    assert.ok(
      t.cost <= a.cost + 1e-9,
      `theta ${t.cost} should not exceed astar ${a.cost} for ${start}->${goal}`,
    );
    assertWalkable(t.path, walkable, width);
  }
});

test('Theta* smooths paths around a single corner', () => {
  const width = 12;
  const height = 12;
  const walkable = grid(width, height);
  // L-shaped wall: vertical barrier plus a horizontal shelf that stops one cell
  // short of the left edge, leaving a gap at (0,6)-(1,6).
  for (let y = 0; y < 6; y++) walkable[y * width + 6] = 0;
  for (let x = 2; x < 7; x++) walkable[6 * width + x] = 0;
  const start: Pos = [1, 1];
  const goal: Pos = [10, 9];
  const a = astar({ walkable, width, height, start, goal, movement: 'grid8', cornerCutting: true });
  const t = astarTheta({ walkable, width, height, start, goal, cornerCutting: true });
  assert.equal(a.found, true);
  assert.equal(t.found, true);
  assert.ok(t.cost <= a.cost + 1e-9, `theta ${t.cost} vs astar ${a.cost}`);
  assertWalkable(t.path, walkable, width);
});

test('Theta* may smooth across a corner only when line of sight exists', () => {
  const width = 10;
  const height = 10;
  const walkable = grid(width, height);
  // Wall block: a straight shortcut from (0,0) to (9,9) must be blocked.
  for (let i = 0; i < 10; i++) walkable[5 * width + i] = 1;
  for (let i = 0; i < 9; i++) walkable[5 * width + i] = 0;
  const t = astarTheta({
    walkable,
    width,
    height,
    start: [0, 0],
    goal: [9, 9],
    cornerCutting: true,
  });
  assert.equal(t.found, true);
  assertWalkable(t.path, walkable, width);
});

test('Theta* declines ineligible configurations', () => {
  const walkable = grid(8, 8);
  const grid4 = astarTheta({
    walkable,
    width: 8,
    height: 8,
    start: [0, 0],
    goal: [7, 7],
    movement: 'grid4',
  });
  assert.equal(grid4.algorithm, 'astar');
  assert.equal(grid4.reason, 'UNSUPPORTED_MOVEMENT');
  assert.equal(grid4.found, false);

  const cost = astarTheta({
    walkable,
    width: 8,
    height: 8,
    start: [0, 0],
    goal: [7, 7],
    cost: new Float64Array(64).fill(1),
  });
  assert.equal(cost.reason, 'COST_LAYER');
});

test('Theta* reports unreachable goals without inventing a path', () => {
  const width = 8;
  const height = 8;
  const walkable = grid(width, height);
  for (let y = 0; y < height; y++) walkable[y * width + 4] = 0;
  const t = astarTheta({ walkable, width, height, start: [0, 0], goal: [7, 7] });
  assert.equal(t.found, false);
  assert.equal(t.path.length, 0);
});
