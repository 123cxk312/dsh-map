import test from 'node:test';
import assert from 'node:assert/strict';
import { astar, dijkstra } from '../src/nav/astar.ts';

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function randomGrid(width: number, height: number, seed: number): Uint8Array {
  const random = rng(seed);
  const grid = new Uint8Array(width * height).fill(1);
  for (let i = 0; i < grid.length; i++) {
    if (random() < 0.28) grid[i] = 0;
  }
  grid[0] = 1;
  grid[width - 1] = 1;
  grid[(height - 1) * width] = 1;
  grid[height * width - 1] = 1;
  return grid;
}

function assertValidPath(grid: Uint8Array, width: number, path: Array<[number, number]>, cornerCutting: boolean): void {
  for (const [x, y] of path) {
    assert.equal(grid[y * width + x], 1, `path cell (${x},${y}) must be walkable`);
  }
  for (let i = 1; i < path.length; i++) {
    const [ax, ay] = path[i - 1]!;
    const [bx, by] = path[i]!;
    const dx = Math.abs(ax - bx);
    const dy = Math.abs(ay - by);
    assert.ok(dx <= 1 && dy <= 1 && dx + dy > 0, 'path steps must be adjacent');
    if (dx === 1 && dy === 1 && !cornerCutting) {
      assert.equal(grid[ay * width + bx], 1, 'diagonal path cannot cut a blocked corner');
      assert.equal(grid[by * width + ax], 1, 'diagonal path cannot cut a blocked corner');
    }
  }
}

test('A* and Dijkstra agree on random grid maps', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const width = 14;
    const height = 14;
    const grid = randomGrid(width, height, seed);
    const start: [number, number] = [0, 0];
    const goal: [number, number] = [width - 1, height - 1];
    for (const movement of ['grid4', 'grid8'] as const) {
      const options = { walkable: grid, width, height, start, goal, movement, cornerCutting: false };
      const a = astar(options);
      const d = dijkstra(options);
      assert.equal(a.found, d.found, `seed ${seed} ${movement}: reachability must match`);
      if (a.found) {
        assert.ok(Math.abs(a.cost - d.cost) < 1e-9, `seed ${seed} ${movement}: cost must match`);
        assertValidPath(grid, width, a.path, false);
      } else {
        assert.equal(a.cost, Number.POSITIVE_INFINITY);
      }
    }
  }
});

test('grid4 and grid8 use the expected step costs', () => {
  const grid = new Uint8Array(25).fill(1);
  const base = { walkable: grid, width: 5, height: 5, start: [0, 0] as [number, number], goal: [4, 4] as [number, number] };
  const four = astar({ ...base, movement: 'grid4' });
  const eight = astar({ ...base, movement: 'grid8' });
  assert.equal(four.found, true);
  assert.equal(eight.found, true);
  assert.equal(four.cost, 8);
  assert.ok(Math.abs(eight.cost - 4 * Math.SQRT2) < 1e-9);
  assert.equal(four.path.length, 9);
  assert.equal(eight.path.length, 5);
});

test('A* reports unreachable goals without inventing a path', () => {
  const grid = Uint8Array.from([
    1, 0, 1,
    1, 0, 1,
    1, 0, 1,
  ]);
  const result = astar({ walkable: grid, width: 3, height: 3, start: [0, 0], goal: [2, 0], movement: 'grid4' });
  assert.equal(result.found, false);
  assert.deepEqual(result.path, []);
  assert.equal(result.cost, Number.POSITIVE_INFINITY);
});

test('corner cutting is opt-in', () => {
  const grid = Uint8Array.from([
    1, 0,
    0, 1,
  ]);
  const blocked = astar({ walkable: grid, width: 2, height: 2, start: [0, 0], goal: [1, 1], movement: 'grid8' });
  const cutting = astar({
    walkable: grid,
    width: 2,
    height: 2,
    start: [0, 0],
    goal: [1, 1],
    movement: 'grid8',
    cornerCutting: true,
  });
  assert.equal(blocked.found, false);
  assert.equal(cutting.found, true);
  assert.ok(Math.abs(cutting.cost - Math.SQRT2) < 1e-9);
});

test('cost layers prefer a cheaper detour', () => {
  const grid = new Uint8Array(9).fill(1);
  const cost = new Float32Array(9).fill(1);
  cost[4] = 100;
  const result = astar({
    walkable: grid,
    width: 3,
    height: 3,
    start: [0, 1],
    goal: [2, 1],
    movement: 'grid4',
    cost,
  });
  assert.equal(result.found, true);
  assert.equal(result.cost, 4);
  assert.ok(Math.abs(result.cost - 2) > 1);
});
