import test from 'node:test';
import assert from 'node:assert/strict';
import { RouteCache, routeCacheKey } from '../src/nav/cache.ts';

const base = {
  mapId: 'm1',
  baseHash: 'sha256:a',
  varSetHash: null,
  dynHash: 'sha256:d',
  movement: 'grid8' as const,
  cornerCutting: false,
  from: [0, 0] as [number, number],
  to: [5, 5] as [number, number],
};

test('route cache hits are LRU and stats reflect misses', () => {
  let now = 100;
  const cache = new RouteCache({ capacity: 2, ttlSec: 10, now: () => now });
  assert.equal(cache.get(base), undefined);
  cache.set(base, { found: true, path: [[0, 0], [1, 1]], cost: 1.5 });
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

test('route cache key binds every answer-changing input', () => {
  const key = routeCacheKey(base);
  assert.notEqual(routeCacheKey({ ...base, baseHash: 'sha256:b' }), key);
  assert.notEqual(routeCacheKey({ ...base, dynHash: 'sha256:e' }), key);
  assert.notEqual(routeCacheKey({ ...base, varSetHash: 'sha256:v' }), key);
  assert.notEqual(routeCacheKey({ ...base, cornerCutting: true }), key);
  assert.notEqual(routeCacheKey({ ...base, from: [1, 0] }), key);
  assert.notEqual(routeCacheKey({ ...base, to: [4, 5] }), key);
  assert.notEqual(routeCacheKey({ ...base, movement: 'grid4' }), key);
});

test('route cache invalidates by map and dyn hash, and evicts LRU', () => {
  const cache = new RouteCache({ capacity: 2 });
  cache.set(base, { found: true, path: [[0, 0]], cost: 0 });
  cache.set({ ...base, to: [1, 1] }, { found: true, path: [[0, 0]], cost: 0 });
  cache.set({ ...base, to: [2, 2] }, { found: true, path: [[0, 0]], cost: 0 });
  assert.equal(cache.size, 2);

  assert.equal(cache.invalidateDyn('m1', 'sha256:other'), 2);
  assert.equal(cache.size, 0);

  cache.set(base, { found: true, path: [[0, 0]], cost: 0 });
  assert.equal(cache.invalidateMap('other'), 0);
  assert.equal(cache.invalidateMap('m1'), 1);
  assert.equal(cache.size, 0);
});
