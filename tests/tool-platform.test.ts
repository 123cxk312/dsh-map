import test from 'node:test';
import assert from 'node:assert/strict';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { MapStore } from '../src/map/store.ts';
import { handleMap } from '../src/tool/map.ts';
import { handleNav } from '../src/tool/nav.ts';
import { cleanup, tempDir } from './helpers.ts';

test('nav tool dispatches platform maps to the platform graph', async () => {
  const dir = await tempDir();
  try {
    const base = createBase(14, 6, {
      id: 'tool_platform',
      name: 'Tool platform',
      source: 'manual',
      profile: {
        perspective: 'side_view',
        movement: 'platformer',
        gravity: true,
        abilities: ['jump'],
        interaction: 'proximity',
        view: 'side_view',
        canonical: 'world2d',
      },
    });
    const solid = new Uint8Array(14 * 6);
    for (let x = 0; x <= 4; x++) solid[5 * 14 + x] = 1;
    for (let x = 8; x < 14; x++) solid[5 * 14 + x] = 1;
    attachBinaryLayers(base, { solid });
    base.entities = {
      spawns: [{ id: 'S1', pos: [1, 4] }],
      objectives: [{ id: 'G1', pos: [10, 4], kind: 'goal' }],
      platforms: [
        { id: 'PLAT_1', pos: [0, 5], size: [5, 1], kind: 'ground' },
        { id: 'PLAT_2', pos: [8, 5], size: [6, 1], kind: 'ground' },
      ],
      jump_links: [
        { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0 },
        { from: 'PLAT_2', to: 'PLAT_1', type: 'jump', dx: 3, dy: 0 },
      ],
    };
    const store = new MapStore(dir);
    await store.save(base, { solid });

    const card = await handleMap({ op: 'card', map_id: 'tool_platform', scope: 'full' }, store);
    assert.match(card.text, /\nPLATFORM\n/);
    assert.match(card.text, /PLAT_1 \(0,5\) w=5 ground/);

    const route = await handleNav(
      { op: 'route', map_id: 'tool_platform', from: 'S1', to: 'G1' },
      store,
    );
    assert.match(route.text, /^R S1 -> G1 via PLAT_1,PLAT_2/);
    assert.equal(route.meta.jumps, 1);
  } finally {
    await cleanup(dir);
  }
});
