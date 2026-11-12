import test from 'node:test';
import assert from 'node:assert/strict';
import { astar } from '../src/nav/astar.ts';
import { astarHpa } from '../src/nav/hpa.ts';
import type { Pos } from '../src/map/types.ts';

function openGrid(width: number, height: number, seed = 1): Uint8Array {
  let state = seed;
  const grid = new Uint8Array(width * height).fill(1);
  for (let i = 0; i < grid.length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    if (state % 100 < 22) grid[i] = 0;
  }
  return grid;
}

function pathCost(path: Pos[], movement: 'grid4' | 'grid8'): number {
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    const dx = Math.abs(path[i]![0] - path[i - 1]![0]);
    const dy = Math.abs(path[i]![1] - path[i - 1]![1]);
    total += movement === 'grid4' ? dx + dy : Math.max(dx, dy);
  }
  return total;
}

test('HPA falls back to A* on small maps', () => {
  const walkable = new Uint8Array(16 * 16).fill(1);
  const result = astarHpa(walkable, 16, 16, [0, 0], [15, 15]);
  assert.equal(result.algorithm, 'astar');
  assert.equal(result.found, true);
  assert.ok(Math.abs(result.cost - 15 * Math.SQRT2) < 1e-6);
});

test('HPA finds a path on a large open map', () => {
  const width = 200;
  const height = 200;
  const walkable = new Uint8Array(width * height).fill(1);
  const result = astarHpa(walkable, width, height, [0, 0], [199, 199], {
    clusterSize: 16,
    minArea: 128 * 128,
  });
  assert.equal(result.algorithm, 'hpa');
  assert.equal(result.found, true);
  assert.ok(result.path.length > 1);
  assert.equal(result.path[0]?.[0], 0);
  assert.equal(result.path[0]?.[1], 0);
  const last = result.path[result.path.length - 1];
  assert.equal(last?.[0], 199);
  assert.equal(last?.[1], 199);
  // grid8 diagonal steps cost sqrt(2).
  assert.ok(Math.abs(result.cost - 199 * Math.SQRT2) < 1e-6);
});

test('HPA path never crosses a wall and stays within 5% of A* cost', () => {
  const width = 160;
  const height = 160;
  const walkable = openGrid(width, height, 7);
  // Carve a guaranteed corridor along the top row and right column so the
  // random walls cannot disconnect the endpoints.
  for (let x = 0; x < width; x++) walkable[x] = 1;
  for (let y = 0; y < height; y++) walkable[y * width + (width - 1)] = 1;
  const start: Pos = [0, 0];
  const goal: Pos = [width - 1, height - 1];
  const reference = astar({
    walkable,
    width,
    height,
    start,
    goal,
    movement: 'grid8',
  });
  const result = astarHpa(walkable, width, height, start, goal, {
    clusterSize: 16,
    minArea: 100 * 100,
    movement: 'grid8',
  });
  assert.equal(reference.found, true);
  assert.equal(result.found, true);
  for (const [x, y] of result.path) {
    assert.equal(walkable[y * width + x], 1, `path crosses a wall at ${x},${y}`);
  }
  assert.ok(
    result.cost <= reference.cost * 1.05 + 1e-9,
    `HPA cost ${result.cost} exceeds A* ${reference.cost} by more than 5%`,
  );
  assert.equal(pathCost(result.path, 'grid8') <= result.cost * 1.05 + 1e-9, true);
});

test('HPA reports unreachable when the goal is walled off', () => {
  const width = 200;
  const height = 200;
  const walkable = new Uint8Array(width * height).fill(1);
  for (let y = 0; y < height; y++) walkable[y * width + 100] = 0;
  const reference = astar({ walkable, width, height, start: [0, 0], goal: [199, 199], movement: 'grid8' });
  const result = astarHpa(walkable, width, height, [0, 0], [199, 199], {
    clusterSize: 16,
  });
  assert.equal(reference.found, false);
  assert.equal(result.found, false);
  assert.equal(result.path.length, 0);
});
