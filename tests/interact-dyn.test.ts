import test from 'node:test';
import assert from 'node:assert/strict';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { writeDynState } from '../src/map/dyn-store.ts';
import { MapStore } from '../src/map/store.ts';
import { handleNav } from '../src/tool/nav.ts';
import { cleanup, tempDir } from './helpers.ts';

/**
 * Interaction origins can be DYN actors.
 *
 * `nav({op:"interact"})` defaults `at` to the world player, and the player lives
 * in `dyn/`, not `base.json`. `resolveInteraction` used to rebuild a static
 * `MapIndex` internally, so the default origin — the player's own id — was an
 * unknown id and every interact without an explicit `at` failed.
 */

const WIDTH = 8;
const HEIGHT = 8;

async function dynStore(): Promise<{ store: MapStore; dir: string }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const base = createBase(WIDTH, HEIGHT, {
    id: 'dyn_interact',
    name: 'DYN interact',
    source: 'manual',
  });
  const walkable = new Uint8Array(WIDTH * HEIGHT).fill(1);
  attachBinaryLayers(base, { walkable });
  base.entities = {
    spawns: [{ id: 'S1', pos: [0, 0] }],
    pois: [
      { id: 'P0', pos: [0, 1], kind: 'chest', name: 'Chest by the spawn' },
      { id: 'P1', pos: [3, 3], kind: 'shop', name: 'Shop' },
    ],
  };
  const saved = await store.save(base, { walkable });
  const now = Date.now() / 1000;
  await writeDynState(
    store,
    'dyn_interact',
    {
      schema: 'dsh-map/dyn/2',
      map_id: 'dyn_interact',
      base_hash: saved.hash as `sha256:${string}`,
      rev: 1,
      actors: [
        {
          id: 'C1',
          kind: 'player',
          pos: [2, 3],
          state: 'current',
          conf: 1,
          version: 1,
          last_seen: now,
          ttl: 3600,
          source: 'manual',
          blocking: true,
        },
      ],
      changes: [],
    },
    {},
  );
  return { store, dir };
}

test('a DYN player is the default interact origin', async () => {
  const { store, dir } = await dynStore();
  try {
    const result = await handleNav({ op: 'interact', map_id: 'dyn_interact' }, store);
    assert.deepEqual(result.meta.from, [2, 3], 'the origin must come from the DYN player');
    assert.equal((result.meta.hit as { id?: string } | null)?.id, 'P1');
    assert.match(result.text, /^INTERACT P1 shop/);
    assert.equal(result.meta.code, undefined);
  } finally {
    await cleanup(dir);
  }
});

test('a DYN player works when named explicitly', async () => {
  const { store, dir } = await dynStore();
  try {
    const result = await handleNav(
      { op: 'interact', map_id: 'dyn_interact', at: 'C1' },
      store,
    );
    assert.deepEqual(result.meta.from, [2, 3]);
    assert.equal((result.meta.hit as { id?: string } | null)?.id, 'P1');
  } finally {
    await cleanup(dir);
  }
});

test('a static spawn still resolves as an interact origin', async () => {
  const { store, dir } = await dynStore();
  try {
    const result = await handleNav(
      { op: 'interact', map_id: 'dyn_interact', at: 'S1' },
      store,
    );
    assert.deepEqual(result.meta.from, [0, 0]);
    // Spawns are interactive entities themselves, so the nearest target from the
    // spawn is the spawn; the point is that a static id still resolves.
    assert.equal((result.meta.hit as { id?: string } | null)?.id, 'S1');
  } finally {
    await cleanup(dir);
  }
});
