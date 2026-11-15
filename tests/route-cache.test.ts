import test from 'node:test';
import assert from 'node:assert/strict';
import { RouteCache, routeCacheKey, type RouteCacheKey, type RouteCacheValue } from '../src/nav/cache.ts';

const base: RouteCacheKey = {
  mapId: 'm1',
  baseHash: 'sha256:a',
  varSetHash: null,
  dynHash: 'sha256:d',
  movement: 'grid8',
  cornerCutting: false,
  theta: false,
  hpa: true,
  jps: true,
  landmarkLimit: 4,
  from: [0, 0],
  to: [5, 5],
};

function value(overrides: Partial<RouteCacheValue> = {}): RouteCacheValue {
  return {
    found: true,
    path: [[0, 0], [1, 1]],
    cost: 1.5,
    steps: 1,
    landmarkIds: ['K1'],
    algorithm: 'astar',
    ...overrides,
  };
}

test('route cache hits are LRU and stats reflect misses', () => {
  let now = 100;
  const cache = new RouteCache({ capacity: 2, ttlSec: 10, now: () => now });
  assert.equal(cache.get(base), undefined);
  cache.set(base, value());
  const hit = cache.get({ ...base });
  assert.ok(hit);
  assert.equal(hit.cost, 1.5);
  assert.equal(hit.hits, 1);

  const stats = cache.stats();
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 1);
  assert.equal(stats.hitRate, 0.5);

  now += 11;
  assert.equal(cache.get(base), undefined);
  assert.equal(cache.size, 0);
});

test('an entry keeps the whole semantic answer, not just the path', () => {
  const cache = new RouteCache();
  cache.set(
    base,
    value({
      steps: 1,
      landmarkIds: ['K1', 'K2'],
      algorithm: 'jps',
      theta: { used: false, reason: 'COST_LAYER' },
    }),
  );
  const hit = cache.get(base);
  assert.ok(hit);
  // Recomputing these from `path.length` on a hit is exactly how a cache hit
  // used to report a different route than the miss that filled it.
  assert.equal(hit.steps, 1);
  assert.deepEqual(hit.landmarkIds, ['K1', 'K2']);
  assert.equal(hit.algorithm, 'jps');
  assert.deepEqual(hit.theta, { used: false, reason: 'COST_LAYER' });
});

test('route cache key binds every answer-changing input', () => {
  const key = routeCacheKey(base);
  assert.notEqual(routeCacheKey({ ...base, baseHash: 'sha256:b' }), key);
  assert.notEqual(routeCacheKey({ ...base, dynHash: 'sha256:e' }), key);
  assert.notEqual(routeCacheKey({ ...base, varSetHash: 'sha256:v' }), key);
  assert.notEqual(routeCacheKey({ ...base, cornerCutting: true }), key);
  // Planner switches describe the request. `theta` was missing from the key, so
  // a plain A* result could be returned for a Theta* request (and vice versa).
  assert.notEqual(routeCacheKey({ ...base, theta: true }), key);
  assert.notEqual(routeCacheKey({ ...base, hpa: false }), key);
  assert.notEqual(routeCacheKey({ ...base, jps: false }), key);
  // The landmark count changes the answer's landmark list.
  assert.notEqual(routeCacheKey({ ...base, landmarkLimit: 2 }), key);
  assert.notEqual(routeCacheKey({ ...base, from: [1, 0] }), key);
  assert.notEqual(routeCacheKey({ ...base, to: [4, 5] }), key);
  assert.notEqual(routeCacheKey({ ...base, movement: 'grid4' }), key);
});

test('route cache invalidates by map and dyn hash, and evicts LRU', () => {
  const cache = new RouteCache({ capacity: 2 });
  cache.set(base, value({ path: [[0, 0]] }));
  cache.set({ ...base, to: [1, 1] }, value({ path: [[0, 0]] }));
  cache.set({ ...base, to: [2, 2] }, value({ path: [[0, 0]] }));
  assert.equal(cache.size, 2);

  assert.equal(cache.invalidateDyn('m1', 'sha256:other'), 2);
  assert.equal(cache.size, 0);

  cache.set(base, value({ path: [[0, 0]] }));
  assert.equal(cache.invalidateMap('other'), 0);
  assert.equal(cache.invalidateMap('m1'), 1);
  assert.equal(cache.size, 0);
});
