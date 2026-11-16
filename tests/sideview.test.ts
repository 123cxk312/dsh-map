import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { affineCalibration } from '../src/map/coord.ts';
import { MapStore, MapStoreError } from '../src/map/store.ts';
import { errorsOnly, validateBase } from '../src/map/validate.ts';
import { cleanup, tempDir, writePassingValidation } from './helpers.ts';

function sideViewMap(): { base: ReturnType<typeof createBase>; solid: Uint8Array } {
  const base = createBase(8, 6, {
    id: 'sideview_map',
    name: 'Side view',
    source: 'vision',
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
  base.coord.screen = [80, 60];
  base.coord.calibration = affineCalibration(10, 10, [0, 0]);
  const solid = new Uint8Array(48);
  for (let x = 0; x < 8; x++) solid[5 * 8 + x] = 1;
  for (let x = 2; x <= 4; x++) solid[3 * 8 + x] = 1;
  attachBinaryLayers(base, { solid });
  base.entities = {
    spawns: [{ id: 'S1', pos: [1, 4] }],
    objectives: [{ id: 'G1', pos: [7, 4], kind: 'goal' }],
    platforms: [
      { id: 'PLAT_1', pos: [0, 5], size: [8, 1] },
      { id: 'PLAT_2', pos: [2, 3], size: [3, 1] },
    ],
    jump_links: [{ from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 2, dy: 2 }],
    pipes: [{ id: 'PIPE_1', pos: [6, 4], size: [1, 1], direction: 'up' }],
  };
  return { base, solid };
}

test('side-view solid layer validates and round-trips', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const { base, solid } = sideViewMap();
    const issues = errorsOnly(validateBase(base, { solid }));
    assert.deepEqual(issues, []);
    const saved = await store.save(base, { solid });
    assert.ok(saved.layers.solid);
    assert.equal(saved.layers.solid?.path, 'chunks');

    const loaded = await store.load('sideview_map');
    assert.deepEqual(loaded.solid, solid);
    assert.deepEqual(loaded.base.entities.platforms, base.entities.platforms);
    assert.deepEqual(loaded.base.entities.pipes, base.entities.pipes);
  } finally {
    await cleanup(dir);
  }
});

test('side-view solid layer is covered by freeze hashes', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const { base, solid } = sideViewMap();
    await store.save(base, { solid });
    await writePassingValidation(store, 'sideview_map');
    const frozen = await store.freeze('sideview_map', 'tester');
    assert.equal(frozen.meta.status, 'completed');

    const solidPath = join(dir, 'sideview_map', 'chunks', '0_0', 'solid.bin');
    const original = await readFile(solidPath);
    await writeFile(solidPath, new Uint8Array(original.length));
    await assert.rejects(
      () => store.load('sideview_map'),
      (error: unknown) => error instanceof MapStoreError && error.code === 'FREEZE_HASH_MISMATCH',
    );
  } finally {
    await cleanup(dir);
  }
});

test('solid length and platform bounds are validated', () => {
  const { base, solid } = sideViewMap();
  const short = errorsOnly(validateBase(base, { solid: solid.slice(0, 10) }));
  assert.ok(short.some((issue) => issue.path === 'solid'));

  base.entities.platforms = [{ id: 'PLAT_BAD', pos: [7, 5], size: [3, 1] }];
  const bad = errorsOnly(validateBase(base, { solid }));
  assert.ok(bad.some((issue) => issue.message === 'platform is outside map bounds'));
});

test('store rejects a layer reference without its binary', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const { base } = sideViewMap();
    await assert.rejects(
      () => store.save(base),
      (error: unknown) => error instanceof MapStoreError && error.code === 'LAYER_MISSING',
    );
  } finally {
    await cleanup(dir);
  }
});

test('world2d solid stride and dangling jump links are validated', () => {
  const { base, solid } = sideViewMap();
  base.layers.solid = { format: 'bitboard', path: 'chunks', chunked: true, stride: 999 };
  const stride = errorsOnly(validateBase(base, { solid }));
  assert.ok(stride.some((issue) => issue.path === 'layers.solid.stride'));

  const { base: dangling, solid: danglingSolid } = sideViewMap();
  dangling.entities.jump_links = [{ from: 'NOPE', to: 'ALSO', type: 'jump', dx: 1, dy: 1 }];
  const references = errorsOnly(validateBase(dangling, { solid: danglingSolid }));
  assert.ok(references.some((issue) => /jump link must reference/.test(issue.message)));

  dangling.entities.platforms = [];
  const noPlatforms = errorsOnly(validateBase(dangling, { solid: danglingSolid }));
  assert.ok(noPlatforms.some((issue) => issue.message === 'jump links require platforms'));
});
