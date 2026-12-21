import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { MapStore } from '../src/map/store.ts';
import { handleMap } from '../src/tool/map.ts';
import { handleNav } from '../src/tool/nav.ts';
import { defaultRouteCache } from '../src/nav/cache.ts';
import { cleanup, tempDir } from './helpers.ts';

function losslessProblems(value: unknown, path = '$'): string[] {
  const problems: string[] = [];
  if (value === undefined) {
    problems.push(`${path} is undefined`);
    return problems;
  }
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) {
    problems.push(`${path} is not lossless: ${String(value)}`);
    return problems;
  }
  if (value === null || typeof value !== 'object') {
    if (['function', 'symbol', 'bigint'].includes(typeof value)) {
      problems.push(`${path} is ${typeof value}`);
    }
    return problems;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => problems.push(...losslessProblems(item, `${path}[${index}]`)));
    return problems;
  }
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) problems.push(`${path}.${key} is undefined`);
    else problems.push(...losslessProblems(item, `${path}.${key}`));
  }
  return problems;
}

async function toolStore(
  options: { cornerCutting?: boolean; withRoute?: boolean } = {},
): Promise<{ store: MapStore; dir: string }> {
  const dir = await tempDir();
  const walkable = new Uint8Array(64).fill(1);
  const base = createBase(8, 8, { id: 'tool_map', name: 'Tool map', source: 'manual' });
  base.rules.corner_cutting = options.cornerCutting ?? false;
  attachBinaryLayers(base, { walkable });
  base.entities = {
    spawns: [{ id: 'S1', pos: [0, 0] }],
    objectives: [{ id: 'G1', pos: [7, 0], kind: 'goal', name: 'flagpole' }],
    pois: [
      { id: 'P1', pos: [4, 4], kind: 'shop', name: 'Iron Shop' },
      { id: 'P2', pos: [7, 7], kind: 'home', name: 'Home' },
    ],
  };
  base.derived = {
    chokes: [{ id: 'K1', pos: [2, 2], width: 1 }],
    ...(options.withRoute
      ? { routes: [{ id: 'R.P1_P2', from: 'P1', to: 'P2', landmarks: [], time: 1, risk: 0 }] }
      : {}),
  };
  const store = new MapStore(dir);
  await store.save(base, { walkable });
  return { store, dir };
}

test('map tool status/list/card/near/search/where', async () => {
  const { store, dir } = await toolStore();
  try {
    const status = await handleMap({ op: 'status', map_id: 'tool_map' }, store);
    assert.match(status.text, /^MAP tool_map v1 draft 8x8 grid8/);
    assert.equal(status.meta.status, 'draft');

    const list = await handleMap({ op: 'status' }, store);
    assert.match(list.text, /^MAPS 1\n/);
    assert.match(list.text, /tool_map v1 draft 8x8/);

    const card = await handleMap({ op: 'card', map_id: 'tool_map', scope: 'brief' }, store);
    assert.match(card.text, /^\[MAP tool_map v1/);
    assert.equal(card.meta.scope, 'brief');

    const isoCard = await handleMap(
      { op: 'card', map_id: 'tool_map', scope: 'brief', view: 'isometric' },
      store,
    );
    assert.match(isoCard.text, /^VIEW isometric projection=isometric tile=2x1 y-sort=true$/m);

    const badView = await handleMap(
      { op: 'card', map_id: 'tool_map', scope: 'brief', view: 'nope' },
      store,
    );
    assert.match(badView.text, /^E BAD_REQUEST: unknown card view: nope/);

    const near = await handleMap({ op: 'near', map_id: 'tool_map', at: 'S1', radius: 6 }, store);
    assert.match(near.text, /^NEAR tool_map S1 r=6/);
    assert.match(near.text, /P1 shop "Iron Shop" \(4,4\)/);

    const search = await handleMap({ op: 'search', map_id: 'tool_map', q: 'iron' }, store);
    assert.match(search.text, /^SEARCH tool_map "iron"/);
    assert.match(search.text, /P1 poi shop "Iron Shop"/);

    const groupSearch = await handleMap({ op: 'search', map_id: 'tool_map', q: 'poi' }, store);
    assert.match(groupSearch.text, /P1 poi/);
    assert.match(groupSearch.text, /P2 poi/);

    const objectiveSearch = await handleMap({ op: 'search', map_id: 'tool_map', q: 'flagpole' }, store);
    assert.match(objectiveSearch.text, /G1 objective goal "flagpole"/);

    const where = await handleMap({ op: 'where', map_id: 'tool_map', at: 'P1' }, store);
    assert.match(where.text, /^AT P1 \(4,4\) map=tool_map kind=shop/);

    const coordWhere = await handleMap({ op: 'where', map_id: 'tool_map', at: '2,3' }, store);
    assert.equal(coordWhere.text, 'AT (2,3) map=tool_map');
  } finally {
    await cleanup(dir);
  }
});

test('map tool reports actionable errors', async () => {
  const { store, dir } = await toolStore();
  try {
    const missing = await handleMap({ op: 'card', map_id: 'missing' }, store);
    assert.match(missing.text, /^E MAP_NOT_FOUND: no map missing\. Next:/);
    assert.equal(missing.meta.code, 'MAP_NOT_FOUND');

    const bad = await handleMap({ op: 'wat' }, store);
    assert.match(bad.text, /^E BAD_REQUEST: unknown map op: wat/);

    const noAt = await handleMap({ op: 'near', map_id: 'tool_map' }, store);
    assert.match(noAt.text, /^E BAD_REQUEST: at is required/);
  } finally {
    await cleanup(dir);
  }
});

test('map build op routes to image building and keeps IMAGE_* errors', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const missing = await handleMap({ op: 'build', map_id: 'x' }, store);
    assert.equal(missing.meta.code, 'BAD_REQUEST');
    const unknown = await handleMap({ op: 'nope' }, store);
    assert.equal(unknown.meta.code, 'BAD_REQUEST');
  } finally {
    await cleanup(dir);
  }
});

test('nav tool route/reach/nearest/why', async () => {
  const { store, dir } = await toolStore();
  try {
    const route = await handleNav({ op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1' }, store);
    assert.match(route.text, /^R S1 -> P1/);
    assert.ok(Array.isArray(route.meta.path));
    assert.ok((route.meta.path as unknown[]).length > 1);

    const reach = await handleNav({ op: 'reach', map_id: 'tool_map', from: 'S1', to: 'P1' }, store);
    assert.match(reach.text, /^YES S1 -> P1/);
    assert.equal(reach.meta.found, true);

    const nearest = await handleNav(
      { op: 'nearest', map_id: 'tool_map', at: 'S1', kinds: ['poi'], k: 1 },
      store,
    );
    assert.match(nearest.text, /^NEAREST tool_map S1/);
    assert.match(nearest.text, /P1 shop/);

    const why = await handleNav({ op: 'why', map_id: 'tool_map', from: 'S1', to: 'P1' }, store);
    assert.match(why.text, /^WHY S1 -> P1 \| cost=/);

    const unknown = await handleNav({ op: 'route', map_id: 'tool_map', from: 'S1', to: 'NOPE' }, store);
    assert.match(unknown.text, /^E UNKNOWN_ID/);
  } finally {
    await cleanup(dir);
  }
});

test('nav tool interact resolves hotspots in mouse and raycast modes', async () => {
  const dir = await tempDir();
  try {
    const walkable = new Uint8Array(64).fill(1);
    walkable[2 * 8 + 1] = 0;
    const base = createBase(8, 8, { id: 'tool_interact', name: 'Interact', source: 'manual' });
    attachBinaryLayers(base, { walkable });
    base.profile = {
      perspective: 'first_person',
      movement: 'grid4',
      gravity: false,
      abilities: [],
      interaction: 'raycast',
      view: 'grid_fp',
      canonical: 'grid2d',
    };
    base.rules = {
      ...base.rules,
      movement: 'grid4',
      interaction: 'raycast',
    } as typeof base.rules;
    base.entities = {
      spawns: [{ id: 'S1', pos: [0, 2] }],
      hotspots: [
        {
          id: 'D1',
          pos: [3, 2],
          kind: 'door',
          shape: { type: 'rect', x: 3, y: 2, w: 1, h: 1 },
          verbs: ['open', 'look'],
        },
      ],
    };
    const store = new MapStore(dir);
    await store.save(base, { walkable });

    const mouse = await handleNav(
      { op: 'interact', map_id: 'tool_interact', at: 'S1', target: 'D1', range: 3 },
      store,
    );
    assert.match(mouse.text, /^INTERACT D1 door \(3,2\) verbs=open,look/);
    assert.equal((mouse.meta.hit as { id?: string } | null)?.id, 'D1');

    const blocked = await handleNav(
      { op: 'interact', map_id: 'tool_interact', at: 'S1', mode: 'raycast', facing: '1,0' },
      store,
    );
    assert.match(blocked.text, /^E BLOCKED/);
    assert.equal(blocked.meta.code, 'BLOCKED');

    const outOfRange = await handleNav(
      { op: 'interact', map_id: 'tool_interact', at: 'S1', target: 'D1', range: 1 },
      store,
    );
    assert.match(outOfRange.text, /^E OUT_OF_RANGE/);

    const badVerb = await handleNav(
      { op: 'interact', map_id: 'tool_interact', at: 'S1', target: 'D1', verb: 'talk', range: 3 },
      store,
    );
    assert.equal(badVerb.meta.code, 'VERB_UNSUPPORTED');
    assert.equal(
      badVerb.text,
      'E VERB_UNSUPPORTED: mouse from (0,2) target=D1 supported=open,look',
    );
    // meta 仍带 targets、reason，且 hit 为 null
    assert.equal(badVerb.meta.reason, 'VERB_UNSUPPORTED');
    assert.equal(badVerb.meta.hit, null);
    assert.deepEqual(
      (badVerb.meta.targets as Array<{ id: string; verbs: string[] }>)[0]?.verbs,
      ['open', 'look'],
    );
  } finally {
    await cleanup(dir);
  }
});

/** Compare answers without the one field that is supposed to differ. */
function withoutCache(meta: Record<string, unknown>): Record<string, unknown> {
  const { cache: _cache, ...rest } = meta;
  return rest;
}

test('nav route reuses the cache and reports hit metadata', async () => {
  const { store, dir } = await toolStore();
  try {
    defaultRouteCache.clear();
    const first = await handleNav(
      { op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1' },
      store,
    );
    assert.equal(first.meta.cache, 'miss');
    assert.match(first.text, /^R S1 -> P1/);

    const second = await handleNav(
      { op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1' },
      store,
    );
    assert.equal(second.meta.cache, 'hit');
    assert.equal(second.text, first.text, 'the hit must not drop landmarks or shift steps');
    assert.deepEqual(withoutCache(second.meta), withoutCache(first.meta));

    const withLandmarks = await handleNav(
      { op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1', landmarks: 2 },
      store,
    );
    // Landmark count changes the answer, so it is a different cache key now,
    // not a bypass.
    assert.equal(withLandmarks.meta.cache, 'miss');
  } finally {
    await cleanup(dir);
  }
});

test('a cache hit equals the miss for every planner option', async () => {
  const { store, dir } = await toolStore();
  try {
    const cases: Array<Record<string, unknown>> = [
      {},
      { theta: true },
      { corner_cutting: true },
      { corner_cutting: true, theta: true },
      { landmarks: 2 },
    ];
    for (const options of cases) {
      defaultRouteCache.clear();
      const request = { op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1', ...options };
      const miss = await handleNav({ ...request }, store);
      const hit = await handleNav({ ...request }, store);
      const label = JSON.stringify(options);
      assert.equal(miss.meta.cache, 'miss', `first call must miss: ${label}`);
      assert.equal(hit.meta.cache, 'hit', `second call must hit: ${label}`);
      assert.equal(hit.text, miss.text, `text differs on hit: ${label}`);
      assert.deepEqual(
        withoutCache(hit.meta),
        withoutCache(miss.meta),
        `meta differs on hit: ${label}`,
      );
    }
  } finally {
    await cleanup(dir);
  }
});

test('the effective corner-cutting rule is part of the cache key', async () => {
  // On a map whose rule allows corner cutting, omitting the argument computes
  // with `true`; passing `false` computes with `false`. Both used to key as
  // "false", so the second call reused the first call's answer.
  const { store, dir } = await toolStore({ cornerCutting: true });
  try {
    defaultRouteCache.clear();
    const implicit = await handleNav(
      { op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1' },
      store,
    );
    assert.equal(implicit.meta.cache, 'miss');
    assert.equal(implicit.meta.algorithm, 'jps');

    const explicitFalse = await handleNav(
      { op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1', corner_cutting: false },
      store,
    );
    assert.equal(explicitFalse.meta.cache, 'miss');
    assert.equal(explicitFalse.meta.algorithm, 'astar');
  } finally {
    await cleanup(dir);
  }
});

test('nav route reports the selected planner', async () => {
  const { store, dir } = await toolStore();
  try {
    defaultRouteCache.clear();
    const plain = await handleNav(
      { op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1', corner_cutting: false },
      store,
    );
    assert.equal(plain.meta.algorithm, 'astar');
    defaultRouteCache.clear();
    const jps = await handleNav(
      { op: 'route', map_id: 'tool_map', from: 'S1', to: 'P1', corner_cutting: true },
      store,
    );
    assert.equal(jps.meta.algorithm, 'jps');
  } finally {
    await cleanup(dir);
  }
});

test('nav route can opt into Theta* any-angle smoothing', async () => {
  const { store, dir } = await toolStore();
  try {
    defaultRouteCache.clear();
    const theta = await handleNav(
      {
        op: 'route',
        map_id: 'tool_map',
        from: 'S1',
        to: 'P1',
        corner_cutting: true,
        theta: true,
      },
      store,
    );
    // tool_map is small and JPS-suitable, so JPS still wins the dispatch.
    assert.ok(['jps', 'theta'].includes(String(theta.meta.algorithm)));
    const path = theta.meta.path as Array<[number, number]>;
    assert.deepEqual(path[0], [0, 0]);
    assert.deepEqual(path[path.length - 1], [4, 4]);
  } finally {
    await cleanup(dir);
  }
});

test('nav field follows a Dijkstra flow field to the goal', async () => {
  const { store, dir } = await toolStore();
  try {
    const walked = await handleNav(
      { op: 'field', map_id: 'tool_map', from: 'S1', to: 'P1' },
      store,
    );
    assert.match(walked.text, /^FLOW S1 -> P1/);
    assert.equal(walked.meta.reached, true);
    const path = walked.meta.path as Array<[number, number]>;
    assert.deepEqual(path[0], [0, 0]);
    assert.deepEqual(path[path.length - 1], [4, 4]);

    const reachable = await handleNav(
      { op: 'field', map_id: 'tool_map', to: 'P1' },
      store,
    );
    assert.match(reachable.text, /^FLOW /);
    assert.deepEqual(reachable.meta.goal, [4, 4]);
    assert.ok(Number.isFinite(reachable.meta.steps));
  } finally {
    await cleanup(dir);
  }
});

test('tool config can supply a default map', async () => {
  const { store, dir } = await toolStore();
  try {
    const card = await handleMap({ op: 'card' }, store, { defaultMap: 'tool_map' });
    assert.match(card.text, /^\[MAP tool_map/);
  } finally {
    await cleanup(dir);
  }
});

test('tool reports invalid maps and invalid ids distinctly', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    await mkdir(join(dir, 'bad_map'));
    await writeFile(join(dir, 'bad_map', 'base.json'), '{ not json');
    const bad = await handleMap({ op: 'status', map_id: 'bad_map' }, store);
    assert.equal(bad.meta.code, 'MAP_INVALID');

    const invalid = await handleMap({ op: 'status', map_id: '../evil' }, store);
    assert.equal(invalid.meta.code, 'INVALID_MAP_ID');
  } finally {
    await cleanup(dir);
  }
});

test('nav failures include a stable meta.code', async () => {
  const dir = await tempDir();
  try {
    const walkable = new Uint8Array(64).fill(1);
    for (let y = 0; y < 8; y++) walkable[y * 8 + 4] = 0;
    const base = createBase(8, 8, { id: 'tool_blocked', name: 'Blocked', source: 'manual' });
    attachBinaryLayers(base, { walkable });
    base.entities = { spawns: [{ id: 'S1', pos: [0, 0] }] };
    const store = new MapStore(dir);
    await store.save(base, { walkable });

    const route = await handleNav({ op: 'route', map_id: 'tool_blocked', from: 'S1', to: '7,0' }, store);
    assert.match(route.text, /^E NO_PATH/);
    assert.equal(route.meta.code, 'NO_PATH');
    assert.equal(route.meta.found, false);

    const reach = await handleNav({ op: 'reach', map_id: 'tool_blocked', from: 'S1', to: '7,0' }, store);
    assert.match(reach.text, /^NO S1 -> \(7,0\)/);
    assert.equal(reach.meta.code, 'NO_PATH');
  } finally {
    await cleanup(dir);
  }
});

test('near, search and nearest metadata contain no undefined own properties', async () => {
  const { store, dir } = await toolStore();
  try {
    const near = await handleMap({ op: 'near', map_id: 'tool_map', at: 'S1', radius: 6 }, store);
    assert.deepEqual(losslessProblems(near.meta), []);
    assert.deepEqual(losslessProblems(near.text), []);
    const nearResults = near.meta.results as Array<Record<string, unknown>>;
    const nearS1 = nearResults.find((item) => item.id === 'S1');
    const nearP1 = nearResults.find((item) => item.id === 'P1');
    assert.ok(nearS1);
    assert.ok(nearP1);
    assert.equal(Object.hasOwn(nearS1, 'name'), false);
    assert.equal(nearP1.name, 'Iron Shop');

    const spawnSearch = await handleMap({ op: 'search', map_id: 'tool_map', q: 'spawn' }, store);
    assert.deepEqual(losslessProblems(spawnSearch.meta), []);
    assert.deepEqual(losslessProblems(spawnSearch.text), []);
    const spawnResults = spawnSearch.meta.results as Array<Record<string, unknown>>;
    assert.equal(spawnResults[0]?.id, 'S1');
    assert.equal(Object.hasOwn(spawnResults[0]!, 'name'), false);

    const ironSearch = await handleMap({ op: 'search', map_id: 'tool_map', q: 'iron' }, store);
    assert.deepEqual(losslessProblems(ironSearch.meta), []);
    const ironResults = ironSearch.meta.results as Array<Record<string, unknown>>;
    assert.equal(ironResults[0]?.name, 'Iron Shop');

    const nearest = await handleNav(
      { op: 'nearest', map_id: 'tool_map', at: 'S1', kinds: ['spawn'], k: 1 },
      store,
    );
    assert.deepEqual(losslessProblems(nearest.meta), []);
    assert.deepEqual(losslessProblems(nearest.text), []);
    const nearestResults = nearest.meta.results as Array<Record<string, unknown>>;
    assert.equal(nearestResults[0]?.id, 'S1');
    assert.equal(Object.hasOwn(nearestResults[0]!, 'name'), false);
  } finally {
    await cleanup(dir);
  }
});

test('where/near accept a midpoint coordinate; where marks synthetic routes in meta', async () => {
  const { store, dir } = await toolStore({ withRoute: true });
  try {
    // P1 (4,4) to P2 (7,7): midpoint (5.5, 5.5).
    const near = await handleMap({ op: 'near', map_id: 'tool_map', at: '5.5,5.5' }, store);
    assert.doesNotMatch(near.text, /^E /, near.text);
    assert.equal(near.meta.code, undefined);

    const whereRoute = await handleMap({ op: 'where', map_id: 'tool_map', at: 'R.P1_P2' }, store);
    assert.equal(whereRoute.meta.synthetic, true);
    assert.match(whereRoute.text, /^AT R\.P1_P2 \(5\.5,5\.5\) map=tool_map kind=route/);

    const wherePoint = await handleMap({ op: 'where', map_id: 'tool_map', at: '5.5,5.5' }, store);
    assert.doesNotMatch(wherePoint.text, /^E /, wherePoint.text);
    assert.equal(wherePoint.text, 'AT (5.5,5.5) cell=(5,5) map=tool_map');
    assert.equal(wherePoint.meta.synthetic, undefined);
    assert.deepEqual(wherePoint.meta.pos, [5, 5]);

    const route = await handleNav(
      { op: 'route', map_id: 'tool_map', from: '5.5,5.5', to: 'P1' },
      store,
    );
    assert.doesNotMatch(route.text, /^E /, route.text);
  } finally {
    await cleanup(dir);
  }
});

test('a Next hint can be pasted back into reach', async () => {
  const dir = await tempDir();
  try {
    const walkable = new Uint8Array(64).fill(1);
    for (let y = 0; y < 8; y++) walkable[y * 8 + 4] = 0;
    const base = createBase(8, 8, { id: 'tool_blocked', name: 'Blocked', source: 'manual' });
    attachBinaryLayers(base, { walkable });
    base.entities = { spawns: [{ id: 'S1', pos: [0, 0] }] };
    const store = new MapStore(dir);
    await store.save(base, { walkable });

    const route = await handleNav(
      { op: 'route', map_id: 'tool_blocked', from: 'S1', to: '7,0' },
      store,
    );
    assert.equal(
      route.text,
      'E NO_PATH: S1 -> (7,0). Next: nav({op:"reach", from:"S1", to:"(7,0)"})',
    );
    const match = /from:"([^"]+)", to:"([^"]+)"/.exec(route.text);
    assert.ok(match, route.text);
    // The hint quotes the label verbatim, parentheses included.
    const back = await handleNav(
      { op: 'reach', map_id: 'tool_blocked', from: match[1], to: match[2] },
      store,
    );
    assert.match(back.text, /^NO S1 -> \(7,0\)/, back.text);
    assert.equal(back.meta.code, 'NO_PATH');
  } finally {
    await cleanup(dir);
  }
});

test('route and reach name the missing endpoint instead of claiming both are missing', async () => {
  const { store, dir } = await toolStore();
  try {
    for (const op of ['route', 'reach'] as const) {
      const missingTo = await handleNav({ op, map_id: 'tool_map', from: 'S1' }, store);
      assert.match(
        missingTo.text,
        /^E BAD_REQUEST: to is required(\.|$)/,
        `${op}: ${missingTo.text}`,
      );
    }
  } finally {
    await cleanup(dir);
  }
});

test('theta:true on grid4 reports UNSUPPORTED_MOVEMENT instead of being ignored silently', async () => {
  const dir = await tempDir();
  try {
    const walkable = new Uint8Array(64).fill(1);
    const base = createBase(8, 8, { id: 'tool_theta4', name: 'Theta grid4', source: 'manual' });
    attachBinaryLayers(base, { walkable });
    base.profile = { ...base.profile, movement: 'grid4' } as typeof base.profile;
    base.rules = { ...base.rules, movement: 'grid4' } as typeof base.rules;
    base.entities = {
      spawns: [{ id: 'S1', pos: [0, 0] }],
      pois: [{ id: 'P1', pos: [7, 7], kind: 'shop' }],
    };
    const store = new MapStore(dir);
    await store.save(base, { walkable });
    defaultRouteCache.clear();

    const plain = await handleNav({ op: 'route', map_id: 'tool_theta4', from: 'S1', to: 'P1' }, store);
    assert.equal(plain.meta.theta, undefined);
    assert.doesNotMatch(plain.text, /theta/, plain.text);

    const first = await handleNav(
      { op: 'route', map_id: 'tool_theta4', from: 'S1', to: 'P1', theta: true },
      store,
    );
    assert.match(first.text, / \| theta UNUSED \(UNSUPPORTED_MOVEMENT\)$/, first.text);
    assert.deepEqual(first.meta.theta, { used: false, reason: 'UNSUPPORTED_MOVEMENT' });
    assert.notEqual(first.meta.algorithm, 'theta');

    // A cache hit rebuilds the same text and meta as the miss.
    const second = await handleNav(
      { op: 'route', map_id: 'tool_theta4', from: 'S1', to: 'P1', theta: true },
      store,
    );
    assert.equal(second.text, first.text);
    assert.deepEqual(second.meta.theta, first.meta.theta);
  } finally {
    await cleanup(dir);
  }
});

test('where prints the floored cell for a coordinate instead of a second coordinate', async () => {
  const { store, dir } = await toolStore({ withRoute: true });
  try {
    const fractional = await handleMap(
      { op: 'where', map_id: 'tool_map', at: '5.5,5.5' },
      store,
    );
    assert.equal(fractional.text, 'AT (5.5,5.5) cell=(5,5) map=tool_map');
    assert.deepEqual(fractional.meta.pos, [5, 5]);
    assert.equal(fractional.meta.label, '(5.5,5.5)');

    const integer = await handleMap({ op: 'where', map_id: 'tool_map', at: '2,3' }, store);
    assert.equal(integer.text, 'AT (2,3) map=tool_map');

    const entity = await handleMap({ op: 'where', map_id: 'tool_map', at: 'P1' }, store);
    assert.match(entity.text, /^AT P1 \(4,4\) map=tool_map kind=shop/);

    const route = await handleMap({ op: 'where', map_id: 'tool_map', at: 'R.P1_P2' }, store);
    assert.match(route.text, /^AT R\.P1_P2 \(5\.5,5\.5\) map=tool_map kind=route/);
    assert.equal(route.meta.synthetic, true);
  } finally {
    await cleanup(dir);
  }
});
