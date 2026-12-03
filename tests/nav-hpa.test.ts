import test from 'node:test';
import assert from 'node:assert/strict';
import { astar } from '../src/nav/astar.ts';
import { astarHpa, clearHpaCache, walkableSignature } from '../src/nav/hpa.ts';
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

/** A room-and-corridor map: few openings per cluster, so no portal cap is hit. */
function rooms(width: number, height: number): Uint8Array {
  const grid = new Uint8Array(width * height).fill(1);
  const cell = 32;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const onWall = x % cell === 0 || y % cell === 0;
      // One doorway per wall segment, offset so routes must bend.
      const doorway = x % cell === 8 || y % cell === 8;
      if (onWall && !doorway) grid[y * width + x] = 0;
    }
  }
  return grid;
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
  const walkable = rooms(width, height);
  const goal: Pos = [250, 250];
  const result = astarHpa(walkable, width, height, [2, 2], goal, { clusterSize: 32 });
  assert.equal(result.found, true);
  assert.equal(result.algorithm, 'hpa', `fell back: ${result.fallbackReason ?? 'none'}`);
  const last = result.path[result.path.length - 1]!;
  assert.deepEqual(last, goal, `path ended at ${last.join(',')} instead of ${goal.join(',')}`);
});

test('an HPA path on grid4 never contains a diagonal step', () => {
  // The cluster-local planner was hard-coded to `grid8` with corner cutting, so a
  // four-way map received diagonal steps the character cannot take.
  const width = 256;
  const height = 256;
  const walkable = rooms(width, height);
  const result = astarHpa(walkable, width, height, [2, 2], [250, 250], {
    clusterSize: 32,
    movement: 'grid4',
  });
  assert.equal(result.found, true);
  assert.equal(
    result.algorithm,
    'hpa',
    `a grid4 query must not fall back here: ${result.fallbackReason ?? 'none'}`,
  );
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
});

test('a grid4 graph and a grid8 graph are distinct objects', () => {
  // The cache key lacked `movement`, so the second query reused the first graph.
  const width = 256;
  const height = 256;
  const walkable = rooms(width, height);

  clearHpaCache();
  const eight = astarHpa(walkable, width, height, [2, 2], [250, 250], { clusterSize: 32 });
  clearHpaCache();
  const four = astarHpa(walkable, width, height, [2, 2], [250, 250], {
    clusterSize: 32,
    movement: 'grid4',
  });
  assert.equal(eight.algorithm, 'hpa', `grid8 fell back: ${eight.fallbackReason ?? 'none'}`);
  assert.equal(four.algorithm, 'hpa', `grid4 fell back: ${four.fallbackReason ?? 'none'}`);
  // The four-way route cannot be shorter than the eight-way one: diagonals are
  // strictly faster, so equal costs would mean the grid4 query used grid8 edges.
  assert.ok(
    four.cost >= eight.cost - 1e-9,
    `grid4 cost ${four.cost} < grid8 cost ${eight.cost}, which means diagonals leaked in`,
  );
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
  const width = 256;
  const height = 256;
  const walkable = rooms(width, height);
  const result = astarHpa(walkable, width, height, [2, 2], [250, 250], {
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

test('a truncated portal graph falls back instead of answering', () => {
  // Dense obstacles make every cluster hit the six-portal cap. The graph then misses
  // routes, so an answer built on it can be wrong — it used to be labelled HPA and
  // leave the goal unreachable.
  //
  // The map is the one the probe confirmed both truncates (`droppedPortals > 0`) and
  // keeps the endpoints connected, so the query is answerable and the assertion is
  // about the label, not about reachability.
  const width = 256;
  const height = 256;
  const walkable = new Uint8Array(width * height).fill(1);
  for (let i = 0; i < walkable.length; i += 97) walkable[i] = 0;
  clearHpaCache();
  const result = astarHpa(walkable, width, height, [1, 1], [250, 250], { clusterSize: 32 });
  assert.equal(result.found, true, 'the query must still be answered');
  assert.equal(result.algorithm, 'astar', 'an incomplete graph must not claim to be HPA');
  assert.equal(result.fallbackReason, 'portals-truncated');
});

test('a sparse map does not report truncation', () => {
  // The rooms map has few enough openings that the cap is never reached; the stats
  // have to say so, or "truncated" would be reported everywhere.
  const walkable = rooms(256, 256);
  clearHpaCache();
  const result = astarHpa(walkable, 256, 256, [2, 2], [250, 250], { clusterSize: 32 });
  assert.equal(result.algorithm, 'hpa');
  assert.equal(result.hpa?.droppedPortals, 0);
  assert.equal(result.hpa?.truncatedClusters, 0);
  assert.ok((result.hpa?.portalsKept ?? 0) > 0);
  assert.equal(result.hpa?.portals, result.hpa?.portalsKept);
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
});

test('HPA path never crosses a wall and stays within 5% of A* cost', () => {
  const width = 384;
  const height = 384;
  const walkable = openGrid(width, height, 3);
  const start: Pos = [1, 1];
  const goal: Pos = [382, 382];
  const reference = astar({ walkable, width, height, start, goal, movement: 'grid8' });
  assert.equal(reference.found, true);
  clearHpaCache();
  const result = astarHpa(walkable, width, height, start, goal, { clusterSize: 32 });
  assert.equal(result.found, true);
  // Either HPA answered, or it reported why it could not; a silent fallback is the
  // bug this pair of assertions exists to catch.
  if (result.algorithm === 'hpa') {
    assert.ok(!Number.isNaN(result.cost));
    assert.ok(
      result.cost <= reference.cost * 1.05 + 1e-6,
      `hpa ${result.cost} vs astar ${reference.cost}`,
    );
  } else {
    assert.ok(result.fallbackReason !== undefined, 'a fallback must say why');
  }
  for (const point of result.path) {
    assert.equal(walkable[point[1] * width + point[0]], 1, `path crosses a wall at ${point}`);
  }
});

test('HPA reports unreachable when the goal is walled off', () => {
  const width = 256;
  const height = 256;
  const walkable = new Uint8Array(width * height).fill(1);
  const goal: Pos = [200, 200];
  // Seal the goal in a 3x3 box.
  for (let y = goal[1] - 1; y <= goal[1] + 1; y++) {
    for (let x = goal[0] - 1; x <= goal[0] + 1; x++) {
      if (x === goal[0] && y === goal[1]) continue;
      walkable[y * width + x] = 0;
    }
  }
  const result = astarHpa(walkable, width, height, [1, 1], goal, { clusterSize: 32 });
  assert.equal(result.found, false);
});

test('walkable signature is computed once per array identity', () => {
  let reads = 0;
  const proxy = new Proxy(new Uint8Array(16).fill(1), {
    get(target, property, receiver) {
      if (property === 'length' || (typeof property === 'string' && /^\d+$/.test(property))) {
        reads += 1;
      }
      return Reflect.get(target, property, target);
    },
  });
  const walkable = proxy as unknown as Uint8Array;

  const first = walkableSignature(walkable);
  assert.ok(reads > 0, 'the first call has to read the array');
  const afterFirst = reads;

  const second = walkableSignature(walkable);
  assert.equal(second, first);
  assert.equal(reads, afterFirst, 'the second call must not read the array again');
});
