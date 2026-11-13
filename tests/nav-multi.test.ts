import test from 'node:test';
import assert from 'node:assert/strict';
import {
  multiAgentConflicts,
  planMultiAgent,
  type MultiAgent,
} from '../src/nav/multi.ts';
import type { Pos } from '../src/map/types.ts';

function grid(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height).fill(1);
}

test('CBS finds collision-free paths for two crossing agents', () => {
  const width = 10;
  const height = 10;
  const walkable = grid(width, height);
  const agents: MultiAgent[] = [
    { id: 'A', start: [0, 5], goal: [9, 5] },
    { id: 'B', start: [9, 5], goal: [0, 5] },
  ];
  const result = planMultiAgent({ walkable, width, height, agents });
  assert.equal(result.found, true);
  assert.equal(result.algorithm, 'cbs');
  assert.equal(multiAgentConflicts(agents, result.paths), 0);
  assert.equal(result.paths.length, 2);
  for (const path of result.paths) {
    const first = path.path[0]!;
    const last = path.path[path.path.length - 1]!;
    assert.deepEqual(first, agents.find((agent) => agent.id === path.id)!.start);
    assert.deepEqual(last, agents.find((agent) => agent.id === path.id)!.goal);
  }
});

test('CBS resolves a three-agent head-on conflict in a corridor', () => {
  const width = 12;
  const height = 5;
  const walkable = grid(width, height);
  const agents: MultiAgent[] = [
    { id: 'A', start: [0, 2], goal: [11, 2] },
    { id: 'B', start: [11, 2], goal: [0, 2] },
    { id: 'C', start: [5, 0], goal: [5, 4] },
  ];
  const result = planMultiAgent({ walkable, width, height, agents, allowWait: true });
  assert.equal(result.found, true);
  assert.equal(multiAgentConflicts(agents, result.paths), 0);
});

test('CBS reports NO_PATH when an agent is sealed off', () => {
  const width = 8;
  const height = 8;
  const walkable = grid(width, height);
  for (let y = 0; y < height; y++) walkable[y * width + 4] = 0;
  const agents: MultiAgent[] = [
    { id: 'A', start: [0, 0], goal: [7, 7] },
  ];
  const result = planMultiAgent({ walkable, width, height, agents });
  assert.equal(result.found, false);
  assert.equal(result.reason, 'NO_PATH');
});

test('CBS respects blocked overlay and never routes through walls', () => {
  const width = 10;
  const height = 6;
  const walkable = grid(width, height);
  const blocked = new Uint8Array(width * height);
  blocked[2 * width + 5] = 1;
  const agents: MultiAgent[] = [
    { id: 'A', start: [0, 2], goal: [9, 2] },
    { id: 'B', start: [0, 3], goal: [9, 3] },
  ];
  const result = planMultiAgent({ walkable, width, height, agents, blocked });
  assert.equal(result.found, true);
  assert.equal(multiAgentConflicts(agents, result.paths), 0);
  for (const path of result.paths) {
    for (const [x, y] of path.path) {
      assert.equal(blocked[y * width + x], 0, `path crosses a blocked cell at ${x},${y}`);
    }
  }
});

test('CBS falls back to prioritized planning after the expansion cap', () => {
  const width = 10;
  const height = 10;
  const walkable = grid(width, height);
  const agents: MultiAgent[] = [
    { id: 'A', start: [0, 5], goal: [9, 5] },
    { id: 'B', start: [9, 5], goal: [0, 5] },
  ];
  const result = planMultiAgent({
    walkable,
    width,
    height,
    agents,
    maxExpansions: 1,
  });
  assert.equal(result.algorithm, 'prioritized');
  assert.equal(result.reason, 'TIMEOUT');
});

test('CBS handles an eight-agent squad inside the documented limit', () => {
  const width = 16;
  const height = 16;
  const walkable = grid(width, height);
  const agents: MultiAgent[] = Array.from({ length: 8 }, (_, index) => ({
    id: `A${index}`,
    start: [index % 4, Math.floor(index / 4) * 2] as Pos,
    goal: [12 + (index % 4), 12 + Math.floor(index / 4) * 2] as Pos,
  }));
  const result = planMultiAgent({ walkable, width, height, agents, maxExpansions: 2000 });
  assert.equal(result.found, true);
  assert.equal(multiAgentConflicts(agents, result.paths), 0);
});
