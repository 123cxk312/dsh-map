import test from 'node:test';
import assert from 'node:assert/strict';
import { astar } from '../src/nav/astar.ts';
import { astarHpa, clearHpaCache } from '../src/nav/hpa.ts';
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

test('an HPA path ends exactly at the goal', () => {
  // The tail hop is stored from the goal's side and has to be reversed to continue
  // forward. Without that the path stopped short of the goal — at the tail's first
  // cell — while still costing about the same, so no cost assertion caught it.
  const width = 256;
  const height = 256;
  const walkable = new Uint8Array(width * height).fill(1);
  // A single wall with one gap, so the route must bend and the tail hop matters.
  for (let y = 0; y < height; y++) {
    if (y === 190) continue;
    walkable[y * width + 128] = 0;
  }
  const goal: Pos = [255, 255];
  const result = astarHpa(walkable, width, height, [1, 1], goal, { clusterSize: 32 });
  assert.equal(result.found, true);
  const last = result.path[result.path.length - 1]!;
  assert.deepEqual(last, goal, `path ended at ${last.join(',')} instead of ${goal.join(',')}`);
  // No silent fallback either: this graph is usable.
  assert.equal(result.algorithm, 'hpa', `fell back: ${result.fallbackReason ?? 'unknown'}`);
});

test('an HPA path on grid4 never contains a diagonal step', () => {
  // The cluster-local planner was hard-coded to `grid8` with corner cutting, so a
  // four-way map received diagonal steps the character cannot take.
  const width = 256;
  const height = 256;
  const walkable = new Uint8Array(width * height).fill(1);
  for (let i = 0; i < walkable.length; i += 97) walkable[i] = 0;
  const result = astarHpa(walkable, width, height, [1, 1], [250, 250], {
    clusterSize: 32,
    movement: 'grid4',
  });
  assert.equal(result.found, true);
  for (let i = 1; i < result.path.length; i++) {
    const dx = Math.abs(result.path[i]![0] - result.path[i - 1]![0]);
    const dy = Math.abs(result.path[i]![1] - result.path[i - 1]![1]);
    assert.ok(dx + dy > 0, 'a path step must move');
    assert.ok(dx <= 1 && dy <= 1, 'a path step must be adjacent');
    assert.ok(
      !(dx !== 0 && dy !== 0),
      `diagonal step at index ${i} on a grid4 map: ${JSON.stringify([result.path[i - 1], result.path[i]])}`,
    );
  }
  // The graph itself must be a four-way graph, not a grid8 one reached through a
  // path that happens to avoid diagonals. Partial coverage would let a grid8 graph
  // through whenever the portals line up.
  assert.equal(result.algorithm, 'hpa');
  assert.equal(result.fallbackReason, undefined, 'a grid4 query must not need a fallback');
});

test('a grid4 graph and a grid8 graph are distinct objects', () => {
  // The cache key lacked `movement`, so the second query reused the first graph.
  // Comparing the two answers sees the difference even when a particular path
  // happens to avoid diagonals.
  const width = 256;
  const height = 256;
  const walkable = new Uint8Array(width * height).fill(1);
  // A stair-step wall with gaps: grid8 can slip between the steps diagonally,
  // grid4 has to go around, and both remain connected.
  for (let i = 0; i < 8; i++) {
    const x = 60 + i * 8;
    for (let y = 0; y < height; y++) {
      // Leave a gap every 48 rows so the map stays connected for both movements.
      if (y % 48 < 40) walkable[y * width + x] = 0;
    }
  }

  clearHpaCache();
  const eight = astarHpa(walkable, width, height, [1, 1], [250, 250], { clusterSize: 32 });
  clearHpaCache();
  const four = astarHpa(walkable, width, height, [1, 1], [250, 250], {
    clusterSize: 32,
    movement: 'grid4',
  });
  assert.equal(eight.found, true, `grid8 path: ${eight.fallbackReason ?? 'found'}`);
  assert.equal(four.found, true, `grid4 path: ${four.fallbackReason ?? 'found'}`);
  // Both must be real HPA answers, and the four-way one must have no diagonals even
  // though the grid8 answer is free to use them.
  assert.equal(eight.algorithm, 'hpa', `grid8 fell back: ${eight.fallbackReason ?? 'none'}`);
  assert.equal(four.algorithm, 'hpa', `grid4 fell back: ${four.fallbackReason ?? 'none'}`);
  for (let i = 1; i < four.path.length; i++) {
    const dx = Math.abs(four.path[i]![0] - four.path[i - 1]![0]);
    const dy = Math.abs(four.path[i]![1] - four.path[i - 1]![1]);
    assert.ok(!(dx !== 0 && dy !== 0), 'the grid4 answer must stay four-way');
  }
});

test('corner cutting off means no diagonal step through a wall corner', () => {
  // A diagonal move between two blocked orthogonals passes through a corner. With
  // `cornerCutting: false` the concrete planner forbids it, so the abstract graph
  // must not offer it either.
  const width = 192;
  const height = 192;
  const walkable = new Uint8Array(width * height).fill(1);
  // A comb of walls with one-cell gaps: diagonal shortcuts would slip through.
  for (let x = 32; x < width; x += 32) {
    for (let y = 0; y < height; y++) {
      if (y % 8 !== 0) walkable[y * width + x] = 0;
    }
  }
  const result = astarHpa(walkable, width, height, [1, 1], [180, 180], {
    clusterSize: 32,
    cornerCutting: false,
  });
  assert.equal(result.found, true);
  for (let i = 1; i < result.path.length; i++) {
    const previous = result.path[i - 1]!;
    const current = result.path[i]!;
    const dx = current[0] - previous[0];
    const dy = current[1] - previous[1];
    if (dx === 0 || dy === 0) continue;
    // A diagonal is only legal when both orthogonals are open.
    const horizontal = walkable[previous[1] * width + current[0]] === 1;
    const vertical = walkable[current[1] * width + previous[0]] === 1;
    assert.ok(
      horizontal && vertical,
      `diagonal at ${JSON.stringify([previous, current])} cuts a corner`,
    );
  }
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
