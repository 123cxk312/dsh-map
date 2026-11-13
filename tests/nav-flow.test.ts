import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFlowField, flowReachable, walkFlow } from '../src/nav/flow.ts';
import type { Pos } from '../src/map/types.ts';

function grid(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height).fill(1);
}

test('flow field points every reachable cell at the goal', () => {
  const width = 10;
  const height = 10;
  const walkable = grid(width, height);
  const field = buildFlowField({ width, height, walkable }, [[9, 9]]);
  assert.equal(field.distances[9 * width + 9], 0);
  assert.equal(field.directions[9 * width + 9], 'stop');

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const walked = walkFlow(field, { at: [x, y] });
      assert.equal(walked.reached, true, `cell ${x},${y} cannot reach the goal`);
      const last = walked.path[walked.path.length - 1]!;
      assert.deepEqual(last, [9, 9]);
      assert.equal(flowReachable(field, [x, y]), true);
    }
  }
});

test('flow field routes around walls and marks unreachable regions', () => {
  const width = 12;
  const height = 12;
  const walkable = grid(width, height);
  // Full vertical wall except one gap at the bottom.
  for (let y = 0; y < 11; y++) walkable[y * width + 6] = 0;
  const field = buildFlowField({ width, height, walkable }, [[10, 5]]);
  const from: Pos = [1, 5];
  const walked = walkFlow(field, { at: from });
  assert.equal(walked.reached, true);
  for (const [x, y] of walked.path) {
    assert.equal(walkable[y * width + x], 1, `path crosses a wall at ${x},${y}`);
  }

  // Seal the left region: now it must be unreachable.
  walkable[11 * width + 6] = 0;
  const sealed = buildFlowField({ width, height, walkable }, [[10, 5]]);
  assert.equal(flowReachable(sealed, [1, 5]), false);
  assert.equal(sealed.directions[5 * width + 1], 'blocked');
});

test('flow field respects blocked overlay and cost weights', () => {
  const width = 6;
  const height = 6;
  const walkable = grid(width, height);
  const blocked = new Uint8Array(width * height);
  blocked[2 * width + 2] = 1;
  const field = buildFlowField({ width, height, walkable, blocked }, [[5, 5]]);
  assert.equal(field.directions[2 * width + 2], 'blocked');
  assert.equal(walkFlow(field, { at: [2, 2] }).reached, false);

  const cost = new Float64Array(width * height).fill(1);
  // Direct row is expensive; the field should detour.
  for (let x = 0; x < 5; x++) cost[5 * width + x] = 20;
  const weighted = buildFlowField({ width, height, walkable, cost }, [[5, 5]]);
  const walked = walkFlow(weighted, { at: [0, 5] });
  assert.equal(walked.reached, true);
  assert.ok(walked.path.length > 5, 'flow should take the cheaper detour');
});

test('flow field supports multiple goals and grid4', () => {
  const width = 8;
  const height = 8;
  const walkable = grid(width, height);
  const field = buildFlowField({ width, height, walkable, movement: 'grid4' }, [
    [0, 0],
    [7, 7],
  ]);
  assert.equal(field.goals.length, 2);
  const corner = walkFlow(field, { at: [4, 4] });
  assert.equal(corner.reached, true);
  const target = corner.path[corner.path.length - 1]!;
  assert.ok(
    (target[0] === 0 && target[1] === 0) || (target[0] === 7 && target[1] === 7),
    `unexpected goal ${target[0]},${target[1]}`,
  );
  for (let i = 1; i < corner.path.length; i++) {
    const dx = Math.abs(corner.path[i]![0] - corner.path[i - 1]![0]);
    const dy = Math.abs(corner.path[i]![1] - corner.path[i - 1]![1]);
    assert.equal(dx + dy, 1, 'grid4 flow must not move diagonally');
  }
});

test('flow field ignores goals on walls and out-of-bounds cells', () => {
  const width = 5;
  const height = 5;
  const walkable = grid(width, height);
  walkable[0] = 0;
  const field = buildFlowField({ width, height, walkable }, [
    [0, 0],
    [99, 99],
    [4, 4],
  ]);
  assert.deepEqual(field.goals, [[4, 4]]);
  assert.equal(flowReachable(field, [0, 0]), false);
});
