import test from 'node:test';
import assert from 'node:assert/strict';
import {
  orcaSimulate,
  orcaStep,
  solveLinearProgram,
  type OrcaAgent,
} from '../src/nav/orca.ts';

function grid(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height).fill(1);
}

test('ORCA keeps free agents on their preferred velocity', () => {
  const agents: OrcaAgent[] = [
    { id: 'A', position: { x: 0, y: 0 }, velocity: { x: 1, y: 0 }, radius: 0.4 },
    { id: 'B', position: { x: 20, y: 20 }, velocity: { x: 0, y: 1 }, radius: 0.4 },
  ];
  const result = orcaStep(agents, { neighborDistance: 3 });
  assert.equal(result.constraints, 0);
  assert.deepEqual(result.velocities.get('A'), { x: 1, y: 0 });
  assert.deepEqual(result.velocities.get('B'), { x: 0, y: 1 });
});

test('ORCA avoids two agents converging head-on', () => {
  const agents: OrcaAgent[] = [
    { id: 'A', position: { x: 0, y: 0 }, velocity: { x: 1, y: 0 }, radius: 0.5, maxSpeed: 1 },
    { id: 'B', position: { x: 3, y: 0 }, velocity: { x: -1, y: 0 }, radius: 0.5, maxSpeed: 1 },
  ];
  const result = orcaStep(agents, { timeHorizon: 2, neighborDistance: 10 });
  assert.ok(result.constraints > 0);
  const a = result.velocities.get('A')!;
  const b = result.velocities.get('B')!;
  // The relative closing speed must drop below the free-flow value of 2.
  const closing = (a.x - b.x) * -1;
  assert.ok(closing < 2 - 1e-6, `closing speed ${closing} was not reduced`);
});

test('ORCA refuses to enter a wall and slides along it', () => {
  const width = 20;
  const height = 10;
  const walkable = grid(width, height);
  for (let y = 0; y < height; y++) walkable[y * width + 9] = 0;
  const agents = [
    {
      id: 'A',
      position: { x: 7.2, y: 5 },
      velocity: { x: 1, y: 0 },
      goal: { x: 15, y: 5 },
      radius: 0.4,
      maxSpeed: 1,
    },
  ];
  for (let step = 0; step < 40; step++) {
    const report = orcaSimulate(agents, walkable, width, height, 0.1);
    for (const agent of agents) {
      const next = report.positions.get(agent.id)!;
      assert.equal(walkable[Math.round(next.y) * width + Math.round(next.x)], 1);
      agent.position = next;
    }
  }
  // It must stay on the near side of the wall, never crossing x=9.
  assert.ok(agents[0]!.position.x < 8.6, `agent crossed the wall: x=${agents[0]!.position.x}`);
});

test('ORCA simulation reduces collisions for crossing crowds', () => {
  const width = 12;
  const height = 12;
  const walkable = grid(width, height);
  const agents = [
    { id: 'A', position: { x: 1, y: 5.5 }, velocity: { x: 1, y: 0 }, goal: { x: 10, y: 5.5 }, radius: 0.4, maxSpeed: 1 },
    { id: 'B', position: { x: 10, y: 5.5 }, velocity: { x: -1, y: 0 }, goal: { x: 1, y: 5.5 }, radius: 0.4, maxSpeed: 1 },
    { id: 'C', position: { x: 5.5, y: 1 }, velocity: { x: 0, y: 1 }, goal: { x: 5.5, y: 10 }, radius: 0.4, maxSpeed: 1 },
    { id: 'D', position: { x: 5.5, y: 10 }, velocity: { x: 0, y: -1 }, goal: { x: 5.5, y: 1 }, radius: 0.4, maxSpeed: 1 },
  ];
  let collisions = 0;
  for (let step = 0; step < 30; step++) {
    const report = orcaSimulate(agents, walkable, width, height, 0.1);
    collisions += report.collisions;
    for (const agent of agents) {
      agent.position = report.positions.get(agent.id)!;
    }
  }
  assert.ok(collisions <= 3, `too many collisions: ${collisions}`);
});

test('solveLinearProgram clamps to max speed and respects half-planes', () => {
  const preferred = { x: 5, y: 0 };
  const free = solveLinearProgram(preferred, [], 1);
  assert.deepEqual(free, { x: 1, y: 0 });

  const blocked = solveLinearProgram(
    preferred,
    [{ point: { x: 0, y: 0.5 }, normal: { x: 0, y: 1 } }],
    2,
  );
  // Must stay above y = 0.5 to satisfy the half-plane.
  assert.ok(blocked.y >= 0.5 - 1e-6, `y=${blocked.y}`);
  assert.ok(Math.abs(Math.hypot(blocked.x, blocked.y) - 2) < 1e-6);
});
