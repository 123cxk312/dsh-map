import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { writeExperience } from '../src/map/experience-store.ts';
import { MapStore } from '../src/map/store.ts';
import { emptyExperienceGraph, learnFromTraversal } from '../src/nav/experience.ts';
import { defaultRouteCache } from '../src/nav/cache.ts';
import { handleNav } from '../src/tool/nav.ts';
import { cleanup, tempDir } from './helpers.ts';

/**
 * The experience fast path must actually be reachable, and must not poison the
 * route cache.
 *
 * Two separate defects lived here. The branch tested `landmarkLimit === undefined`
 * after that value had been defaulted to 4, so it never ran: `meta.experience`
 * stayed `null` even with a learned graph on disk. And when it did run, the cache
 * had already stored the A* answer under a key that does not describe the
 * experience graph, so a later call could serve the wrong one of the two.
 */

const WIDTH = 12;
const HEIGHT = 12;

/** A map wide open in the middle with walls, so the learned route is meaningful. */
function openMap(): { base: ReturnType<typeof createBase>; walkable: Uint8Array } {
  const base = createBase(WIDTH, HEIGHT, {
    id: 'exp_route',
    name: 'Experience route',
    source: 'manual',
  });
  const walkable = new Uint8Array(WIDTH * HEIGHT).fill(1);
  // A wall between the two ends, with a single gap: the learned route has to
  // bend, which is what the experience graph records as a turn node.
  for (let y = 0; y < HEIGHT; y++) {
    if (y === 6) continue;
    walkable[y * WIDTH + 6] = 0;
  }
  base.entities = {
    spawns: [{ id: 'S1', pos: [1, 1] }],
    pois: [{ id: 'P1', pos: [10, 10], kind: 'goal', name: 'Goal' }],
  };
  attachBinaryLayers(base, { walkable });
  return { base, walkable };
}

/** A store with the map saved, and optionally a learned graph for it. */
async function storeWithGraph(options: { learn?: boolean } = {}): Promise<{
  store: MapStore;
  dir: string;
  hash: string;
}> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const { base, walkable } = openMap();
  const saved = await store.save(base, { walkable });

  if (options.learn === true) {
    let graph = emptyExperienceGraph('exp_route', saved.hash, saved.version);
    // Two genuine traversals so the edge clears the confidence threshold.
    for (let attempt = 0; attempt < 2; attempt++) {
      graph = learnFromTraversal(
        graph,
        [
          [1, 1],
          [5, 1],
          [5, 6],
          [6, 6],
          [7, 6],
          [10, 10],
        ],
        { time: 3, risk: 0.05 },
        { source: 'player', now: 100 + attempt },
      ).graph;
    }
    await writeExperience(store, graph);
  }

  return { store, dir, hash: saved.hash };
}

function withoutCache(meta: Record<string, unknown>): Record<string, unknown> {
  const { cache: _cache, ...rest } = meta;
  return rest;
}

test('with no learned graph the route is a plain planner answer', async () => {
  defaultRouteCache.clear();
  const { store, dir } = await storeWithGraph();
  try {
    const result = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1' },
      store,
    );
    assert.equal(result.meta.found, true);
    assert.equal(result.meta.cache, 'miss');
    // The graph was actually loaded and is empty, so NO_GRAPH is a fact here.
    const experience = result.meta.experience as { used: boolean; reason: string | null };
    assert.equal(experience.used, false);
    assert.equal(experience.reason, 'NO_GRAPH');
    assert.equal(result.meta.experience_used, undefined);

    const hit = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1' },
      store,
    );
    assert.equal(hit.meta.cache, 'hit');
    assert.equal(hit.text, result.text);
  } finally {
    await cleanup(dir);
  }
});

test('an unreachable target does not claim there is no graph', async () => {
  // With a graph on disk but no route, the earlier shape reported
  // `{used:false, reason:"NO_GRAPH"}` — which said the graph was missing when the
  // truth was that the route did not exist. The reason must distinguish them.
  defaultRouteCache.clear();
  const { store, dir } = await storeWithGraph({ learn: true });
  try {
    const result = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: '6,2' },
      store,
    );
    // (6,2) is inside the wall column (only the y=6 gap is open), so the planner
    // finds no path at all.
    assert.equal(result.meta.found, false);
    const experience = result.meta.experience as { used: boolean; reason: string | null };
    assert.notEqual(experience.reason, 'NO_GRAPH', 'a graph exists, so NO_GRAPH is false');
  } finally {
    await cleanup(dir);
  }
});

test('an unreadable experience graph is reported, not silently ignored', async () => {
  defaultRouteCache.clear();
  const { store, dir } = await storeWithGraph();
  try {
    const navDir = join(dir, 'exp_route', 'nav');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(navDir, { recursive: true });
    await writeFile(join(navDir, 'experience.json'), '{broken');

    const result = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1' },
      store,
    );
    // Routing still succeeds: learning data is optional. But the reason says the
    // look-up failed rather than pretending nothing was tried.
    assert.equal(result.meta.found, true);
    const experience = result.meta.experience as { used: boolean; reason: string | null };
    assert.equal(experience.used, false);
    assert.equal(experience.reason, 'GRAPH_UNREADABLE');
  } finally {
    await cleanup(dir);
  }
});

test('a learned graph is used, and the experience answer is not cached', async () => {
  defaultRouteCache.clear();
  const { store, dir } = await storeWithGraph({ learn: true });
  try {
    const first = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1' },
      store,
    );
    const experience = first.meta.experience as { used: boolean; nodes: number; edges: number };
    assert.equal(experience.used, true, JSON.stringify(first.meta.experience));
    assert.equal(first.meta.experience_used, true);
    assert.equal(first.meta.cache, 'miss');
    assert.match(first.text, /\| exp$/);

    // The experience answer depends on a graph the cache key cannot see, so the
    // second call must recompute rather than report a hit for it.
    const second = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1' },
      store,
    );
    assert.equal(second.meta.cache, 'miss', 'an experience answer must not be served from the cache');
    assert.equal(second.text, first.text);
    assert.deepEqual(withoutCache(second.meta), withoutCache(first.meta));
  } finally {
    await cleanup(dir);
  }
});

test('a cached planner answer does not suppress the experience branch', async () => {
  // Prime the cache with the A* answer by asking for `experience: false`, then
  // ask normally. The graph exists, so the answer must still be the experience
  // route; a cache hit may replace the *planner* answer but never skip the
  // optional fast path.
  defaultRouteCache.clear();
  const { store, dir } = await storeWithGraph({ learn: true });
  try {
    const primed = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1', experience: false },
      store,
    );
    assert.equal(primed.meta.cache, 'miss');

    const withGraph = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1' },
      store,
    );
    const experience = withGraph.meta.experience as { used: boolean };
    assert.equal(withGraph.meta.cache, 'hit', 'the planner answer came from the cache');
    assert.equal(experience.used, true, 'the experience branch must still run on a cache hit');
    assert.equal(withGraph.meta.experience_used, true);
  } finally {
    await cleanup(dir);
  }
});

test('experience: false skips the graph and can use the cache', async () => {
  defaultRouteCache.clear();
  const { store, dir } = await storeWithGraph({ learn: true });
  try {
    const first = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1', experience: false },
      store,
    );
    assert.equal(first.meta.cache, 'miss');
    assert.equal(first.meta.experience, null);
    assert.doesNotMatch(first.text, /exp$/);

    const second = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1', experience: false },
      store,
    );
    assert.equal(second.meta.cache, 'hit');
    assert.equal(second.text, first.text);
  } finally {
    await cleanup(dir);
  }
});

test('landmarks: 2 is a different answer, not a cache bypass', async () => {
  defaultRouteCache.clear();
  const { store, dir } = await storeWithGraph({ learn: true });
  try {
    const result = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1', landmarks: 2 },
      store,
    );
    // An explicit landmark count is a different request: the experience branch
    // is skipped and the landmark limit is respected.
    const experience = result.meta.experience as { used: boolean; reason: string | null };
    assert.equal(experience.used, false);
    assert.equal(experience.reason, 'LANDMARKS_REQUESTED');
    assert.equal((result.meta.landmarks as string[]).length <= 2, true);
    assert.doesNotMatch(result.text, /exp$/);
  } finally {
    await cleanup(dir);
  }
});

test('a graph recorded against another base hash is ignored', async () => {
  defaultRouteCache.clear();
  const { store, dir } = await storeWithGraph({ learn: true });
  try {
    // Bump the map so the stored graph no longer matches its hash. The graph is
    // a cache of past answers; serving it for a changed map would return a route
    // that may no longer exist.
    const loaded = await store.load('exp_route');
    await store.save({ ...loaded.base, name: 'Renamed' }, { walkable: loaded.walkable! });

    const result = await handleNav(
      { op: 'route', map_id: 'exp_route', from: 'S1', to: 'P1' },
      store,
    );
    const experience = result.meta.experience as { used: boolean };
    assert.equal(experience.used, false);
    assert.doesNotMatch(result.text, /exp$/);
  } finally {
    await cleanup(dir);
  }
});
