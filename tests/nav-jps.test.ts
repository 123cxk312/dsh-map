import test from 'node:test';
import assert from 'node:assert/strict';
import { astar } from '../src/nav/astar.ts';
import { astarJps } from '../src/nav/jps.ts';
import type { Pos } from '../src/map/types.ts';

function openGrid(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height).fill(1);
}

function randomGrid(width: number, height: number, seed: number, density = 0.22): Uint8Array {
  let state = seed;
  const grid = new Uint8Array(width * height).fill(1);
  for (let i = 0; i < grid.length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    if (state / 0x7fffffff < density) grid[i] = 0;
  }
  return grid;
}

function assertWalkablePath(path: Pos[], walkable: Uint8Array, width: number): void {
  for (const [x, y] of path) {
    assert.equal(walkable[y * width + x], 1, `path crosses a wall at ${x},${y}`);
  }
}

test('JPS matches A* cost on an open 8-connected grid', () => {
  const width = 20;
  const height = 20;
  const walkable = openGrid(width, height);
  const reference = astar({
    walkable,
    width,
    height,
    start: [0, 0],
    goal: [19, 19],
    movement: 'grid8',
    cornerCutting: true,
  });
  const jps = astarJps({ walkable, width, height, start: [0, 0], goal: [19, 19], cornerCutting: true });
  assert.equal(jps.algorithm, 'jps');
  assert.equal(jps.found, true);
  assert.ok(Math.abs(jps.cost - reference.cost) < 1e-9, `${jps.cost} vs ${reference.cost}`);
  assert.deepEqual(jps.path[0], [0, 0]);
  assert.deepEqual(jps.path[jps.path.length - 1], [19, 19]);
  assertWalkablePath(jps.path, walkable, width);
  assert.ok(jps.expanded <= reference.expanded, 'JPS should not expand more states than A*');
});

test('JPS routes around a wall with the same cost as A*', () => {
  const width = 20;
  const height = 20;
  const walkable = openGrid(width, height);
  for (let y = 0; y < 10; y++) walkable[y * width + 6] = 0;
  const reference = astar({
    walkable,
    width,
    height,
    start: [1, 5],
    goal: [10, 5],
    movement: 'grid8',
    cornerCutting: true,
  });
  const jps = astarJps({ walkable, width, height, start: [1, 5], goal: [10, 5], cornerCutting: true });
  assert.equal(jps.found, true);
  assert.ok(Math.abs(jps.cost - reference.cost) < 1e-9, `${jps.cost} vs ${reference.cost}`);
  assertWalkablePath(jps.path, walkable, width);
});

test('JPS agrees with A* across random 24x24 obstacle maps', () => {
  const width = 24;
  const height = 24;
  for (let seed = 1; seed <= 30; seed++) {
    const walkable = randomGrid(width, height, seed);
    const start: Pos = [1 + (seed % 8), 2 + ((seed * 3) % 9)];
    const goal: Pos = [10 + (seed % 9), 12 + ((seed * 5) % 8)];
    walkable[start[1] * width + start[0]] = 1;
    walkable[goal[1] * width + goal[0]] = 1;
    const reference = astar({
      walkable,
      width,
      height,
      start,
      goal,
      movement: 'grid8',
      cornerCutting: true,
    });
    const jps = astarJps({ walkable, width, height, start, goal, cornerCutting: true });
    assert.equal(jps.found, reference.found, `reachability differs at seed ${seed}`);
    if (reference.found) {
      assert.ok(
        Math.abs(jps.cost - reference.cost) < 1e-6,
        `cost differs at seed ${seed}: ${jps.cost} vs ${reference.cost}`,
      );
      assertWalkablePath(jps.path, walkable, width);
    }
  }
});

test('JPS reports unreachable goals', () => {
  const width = 8;
  const height = 8;
  const walkable = openGrid(width, height);
  for (let y = 0; y < height; y++) walkable[y * width + 4] = 0;
  const jps = astarJps({ walkable, width, height, start: [0, 0], goal: [7, 7], cornerCutting: true });
  assert.equal(jps.found, false);
  assert.equal(jps.path.length, 0);
});

test('JPS declines ineligible configurations', () => {
  const walkable = openGrid(8, 8);
  const grid4 = astarJps({
    walkable,
    width: 8,
    height: 8,
    start: [0, 0],
    goal: [7, 7],
    movement: 'grid4',
    cornerCutting: true,
  });
  assert.equal(grid4.algorithm, 'astar');
  assert.equal(grid4.reason, 'UNSUPPORTED_MOVEMENT');
  assert.equal(grid4.found, false);

  const noCut = astarJps({
    walkable,
    width: 8,
    height: 8,
    start: [0, 0],
    goal: [7, 7],
    cornerCutting: false,
  });
  assert.equal(noCut.reason, 'CORNER_CUTTING');

  const cost = astarJps({
    walkable,
    width: 8,
    height: 8,
    start: [0, 0],
    goal: [7, 7],
    cornerCutting: true,
    cost: new Float64Array(64).fill(1),
  });
  assert.equal(cost.reason, 'COST_LAYER');
});
