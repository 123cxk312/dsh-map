import test from 'node:test';
import assert from 'node:assert/strict';
import { MapStore } from '../src/map/store.ts';
import { MapIndex } from '../src/query/index.ts';
import { computePlatformRoute } from '../src/nav/platform.ts';

/**
 * The shipped side-view map must be unaffected by fail-closed link filtering.
 *
 * `smb1_1_1` records 274 jump links with abilities `jump`/`run` and no `requires`
 * entries, so every link stays usable. Asserting the exact route here is what
 * catches an over-eager filter: a filter that rejected valid edges would still
 * pass a synthetic test but change this number.
 */
test('the shipped side-view map keeps its reference route', async () => {
  const store = new MapStore('maps');
  let loaded;
  try {
    loaded = await store.load('smb1_1_1');
  } catch {
    // The map library is a runtime artifact; skip rather than fail on a fresh
    // checkout that has not generated `maps/` yet.
    return;
  }
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, true);
  assert.equal(route.jumps, 21, 'reference ridge count for S1 -> G1');
  assert.equal(route.cost, 35.4);
  assert.equal(route.rejected, undefined, 'no recorded link may be filtered out');
});
