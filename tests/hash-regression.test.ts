import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, geometryHash, HASH_PROFILE } from '../src/map/hash.ts';
import { MapStore } from '../src/map/store.ts';

test('existing maps keep their v2 content hash and geometry identity', async () => {
  const store = new MapStore('maps');
  const listed = await store.listWithStatus();
  assert.equal(listed.degraded, false);

  for (const summary of listed.maps) {
    const loaded = await store.load(summary.id);
    const layers = {
      walkable: loaded.walkable,
      solid: loaded.solid,
      terrain: loaded.terrain,
    };
    assert.equal(
      contentHash(loaded.base, layers, { profile: HASH_PROFILE }),
      loaded.base.hash,
      summary.id,
    );

    const clone = structuredClone(loaded.base);
    clone.id = 'geometry_other';
    clone.game = 'geometry_other_game';
    assert.equal(
      geometryHash(loaded.base, layers),
      geometryHash(clone, layers),
      summary.id,
    );
  }
});
