import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyExperienceGraph,
  experienceIssues,
  invalidateExperience,
  learnFromTraversal,
  pruneBlockedEdges,
  pruneStaleEdges,
  routeWithExperience,
  turnsOf,
} from '../src/nav/experience.ts';
import type { Pos } from '../src/map/types.ts';

const MAP = 'exp_map';
const BASE = 'sha256:a';
const VERSION = 1;

function alwaysClear(): boolean {
  return true;
}

function learned(
  path: Pos[],
  observation: { time?: number; risk?: number; ok?: boolean } = {},
) {
  const graph = emptyExperienceGraph(MAP, BASE, VERSION);
  return learnFromTraversal(graph, path, observation, { source: 'player' });
}

test('learning a traversal creates turn nodes and edges', () => {
  const path: Pos[] = [
    [0, 0],
    [1, 0],
    [2, 0],
    [2, 1],
    [2, 2],
  ];
  assert.deepEqual(turnsOf(path), [[2, 0]]);
  const { graph, nodes, edges } = learned(path, { time: 4 });
  assert.equal(graph.schema, 'dsh-map/experience/1');
  assert.equal(nodes, 3);
  assert.equal(edges, 2);
  assert.deepEqual(graph.nodes.map((node) => node.pos), [[0, 0], [2, 0], [2, 2]]);
  assert.deepEqual(experienceIssues(graph), []);
  assert.equal(graph.edges[0]?.time, 2);
  assert.equal(graph.edges[0]?.success, 1);
  assert.equal(graph.edges[0]?.conf, 0.2);
});

test('repeated traversals raise confidence and smooth time', () => {
  const path: Pos[] = [
    [0, 0],
    [2, 0],
    [2, 2],
  ];
  let graph = emptyExperienceGraph(MAP, BASE, VERSION);
  for (let i = 0; i < 5; i++) {
    graph = learnFromTraversal(graph, path, { time: 10 + i, risk: 0.1 }, { now: 100 + i }).graph;
  }
  const edge = graph.edges[0]!;
  assert.equal(edge.hits, 5);
  assert.equal(edge.conf, 1);
  // 10..14 seconds over two segments, exponentially smoothed.
  assert.ok(edge.time >= 5 && edge.time <= 7.5, `edge.time=${edge.time}`);
  assert.ok(Math.abs(edge.risk - 0.1) < 1e-6);
  assert.equal(graph.nodes[0]?.conf, 1);
});

test('failed traversal lowers success below the avoid threshold', () => {
  const path: Pos[] = [
    [0, 0],
    [1, 0],
  ];
  let graph = emptyExperienceGraph(MAP, BASE, VERSION);
  for (let i = 0; i < 4; i++) {
    graph = learnFromTraversal(graph, path, { ok: false }).graph;
  }
  assert.equal(graph.edges[0]?.success, 0);
  const routed = routeWithExperience(graph, {
    start: [0, 0],
    goal: [1, 0],
    mapVersion: VERSION,
    baseHash: BASE,
    baseCost: 10,
    isClear: alwaysClear,
  });
  assert.equal(routed.used, false);
  assert.equal(routed.reason, 'NO_PATH');
});

test('experience route is used when cheaper than the tolerance budget', () => {
  let graph = emptyExperienceGraph(MAP, BASE, VERSION);
  const path: Pos[] = [
    [0, 0],
    [2, 0],
    [2, 2],
  ];
  for (let i = 0; i < 5; i++) {
    graph = learnFromTraversal(graph, path, { time: 2, risk: 0.05 }).graph;
  }
  const routed = routeWithExperience(graph, {
    start: [0, 0],
    goal: [2, 2],
    mapVersion: VERSION,
    baseHash: BASE,
    baseCost: 4.5,
    isClear: alwaysClear,
  });
  assert.equal(routed.found, true);
  assert.equal(routed.used, true);
  assert.deepEqual(routed.path[0], [0, 0]);
  assert.deepEqual(routed.path[routed.path.length - 1], [2, 2]);
  assert.ok(routed.risk <= 0.2);
});

test('connector distance and edge time share one weighted unit', () => {
  const learned = learnFromTraversal(
    emptyExperienceGraph(MAP, BASE, VERSION),
    [
      [0, 0],
      [2, 0],
    ],
    { time: 2, risk: 0 },
    { now: 100 },
  );
  const graph = {
    ...learned.graph,
    edges: learned.graph.edges.map((edge) => ({ ...edge, conf: 1 })),
  };
  const result = routeWithExperience(graph, {
    start: [-1, 0],
    goal: [3, 0],
    mapVersion: VERSION,
    baseHash: BASE,
    profile: 'safe',
    baseCost: 10,
    isClear: alwaysClear,
  });
  assert.equal(result.found, true);
  // 0.6 (start connector, 1 tile) + 1.2 (edge time 2 * 0.6) + 0.6 (goal connector) = 2.4 weighted seconds.
  assert.ok(Math.abs(result.cost - 2.4) < 1e-9, `cost was ${result.cost}`);
});

test('experience route is refused when stale, too slow or too risky', () => {
  let graph = emptyExperienceGraph(MAP, BASE, VERSION);
  for (let i = 0; i < 5; i++) {
    graph = learnFromTraversal(graph, [[0, 0], [2, 0], [2, 2]], { time: 2, risk: 0.5 }).graph;
  }
  const base = {
    start: [0, 0] as Pos,
    goal: [2, 2] as Pos,
    baseHash: BASE,
    isClear: alwaysClear,
  };
  assert.equal(
    routeWithExperience(graph, { ...base, mapVersion: 2, baseCost: 4 }).reason,
    'STALE',
  );
  assert.equal(
    routeWithExperience(graph, { ...base, mapVersion: VERSION, baseCost: 0.5 }).reason,
    'SLOWER',
  );
  const risky = routeWithExperience(graph, {
    ...base,
    mapVersion: VERSION,
    baseCost: 10,
    profile: 'stealth',
  });
  assert.equal(risky.used, false);
  assert.equal(risky.reason, 'RISK');
});

test('blocked and stale edges are pruned', () => {
  let graph = emptyExperienceGraph(MAP, BASE, VERSION);
  graph = learnFromTraversal(graph, [[0, 0], [2, 0], [2, 2]], { time: 5 }).graph;
  const blocked = pruneBlockedEdges(graph, (from) => from[0] !== 0);
  assert.equal(blocked.removed, 1);
  assert.equal(blocked.graph.edges.length, 1);

  const eightDays = Date.now() / 1000 + 8 * 24 * 60 * 60;
  const stale = pruneStaleEdges(graph, eightDays);
  assert.equal(stale.removed, 2);
  assert.equal(stale.graph.edges.length, 0);
});

test('invalidateExperience clears the graph when the base changes', () => {
  let graph = emptyExperienceGraph(MAP, BASE, VERSION);
  graph = learnFromTraversal(graph, [[0, 0], [1, 0]], {}).graph;
  const same = invalidateExperience(graph, VERSION, BASE);
  assert.equal(same.invalidated, false);
  const changed = invalidateExperience(graph, VERSION + 1, BASE);
  assert.equal(changed.invalidated, true);
  assert.equal(changed.graph.nodes.length, 0);
  const rebased = invalidateExperience(graph, VERSION, 'sha256:b');
  assert.equal(rebased.invalidated, true);
});
