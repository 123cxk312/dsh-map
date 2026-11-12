import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { renderCard } from '../src/card/index.ts';
import { buildImageMap, parseCharacterSeeds } from '../src/image/build.ts';
import { decodeVisualBinary } from '../src/image/visual-format.ts';
import { MapStore } from '../src/map/store.ts';
import { loadDynState } from '../src/map/dyn-store.ts';
import { cleanup, tempDir } from './helpers.ts';

async function syntheticStitched(path: string): Promise<void> {
  const tile = 64;
  const cols = 4;
  const rows = 4;
  const width = cols * tile;
  const height = rows * tile;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cx = Math.floor(x / tile);
      const cy = Math.floor(y / tile);
      const wall = cx === 3 || cy === 0;
      const offset = (y * width + x) * 3;
      data[offset] = wall ? 45 : 178;
      data[offset + 1] = wall ? 78 : 154;
      data[offset + 2] = wall ? 120 : 112;
    }
  }
  for (let y = 76; y < 116; y++) {
    for (let x = 76; x < 116; x++) {
      const offset = (y * width + x) * 3;
      data[offset] = 230;
      data[offset + 1] = 40;
      data[offset + 2] = 50;
    }
  }
  await sharp(data, { raw: { width, height, channels: 3 } }).png().toFile(path);
}

test('character seed parser accepts tile and screen syntax', () => {
  const seeds = parseCharacterSeeds('C1:player:7,6;C2:npc:screen:510,447;C3:npc:tile:2,3');
  assert.ok(seeds);
  assert.deepEqual(seeds[0]?.pos, [7, 6]);
  assert.equal(seeds[0]?.coords, 'tile');
  assert.equal(seeds[1]?.coords, 'screen');
  assert.deepEqual(seeds[1]?.pixel, [510, 447]);
  assert.deepEqual(seeds[2]?.pos, [2, 3]);
  assert.throws(() => parseCharacterSeeds('C1:player:screen:-1,4'), /invalid screen/);
});

test('stitched input without character seeds is rejected', async () => {
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'stitched.png');
    await syntheticStitched(stitched);
    await assert.rejects(
      () =>
        buildImageMap({
          id: 'image_build_no_seeds',
          stitchedPath: stitched,
          tileSize: 64,
          outDir: dir,
        }),
      (error: unknown) =>
        error instanceof Error &&
        (error as Error & { code?: unknown }).code === 'IMAGE_CHARACTERS_REQUIRED',
    );
  } finally {
    await cleanup(dir);
  }
});

test('content bounds crop removes black canvas padding', async () => {
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'bordered.png');
    const tile = 64;
    const width = tile * 4;
    const height = tile * 4;
    const data = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (x < tile || y < tile || x >= tile * 3 || y >= tile * 3) continue;
        const offset = (y * width + x) * 3;
        data[offset] = 178;
        data[offset + 1] = 154;
        data[offset + 2] = 112;
      }
    }
    await sharp(data, { raw: { width, height, channels: 3 } }).png().toFile(stitched);
    const result = await buildImageMap({
      id: 'image_crop_test',
      stitchedPath: stitched,
      tileSize: 64,
      characters: false,
      outDir: dir,
    });
    assert.deepEqual(result.base.coord.size, [2, 2]);
    assert.deepEqual(result.base.coord.screen, [256, 256]);
    assert.deepEqual(result.base.coord.calibration?.matrix, [64, 0, 64, 0, 64, 64]);
    assert.deepEqual(result.manifest.canvas, [128, 128]);
    assert.deepEqual(result.manifest.origin, [0, 0]);
    assert.deepEqual(result.manifest.sourceBounds, [64, 64, 128, 128]);
    assert.deepEqual(result.manifest.contentBounds, [64, 64, 128, 128]);
    const mapDir = join(dir, 'image_crop_test');
    const image = await sharp(join(mapDir, 'map.characters.png')).raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([image.info.width, image.info.height], [128, 128]);
    assert.ok((await stat(join(mapDir, 'chunks', '0_0', 'terrain.rle'))).size > 0);
    const loaded = await new MapStore(dir).load('image_crop_test');
    assert.equal(loaded.terrain?.length, 4);
    assert.deepEqual(loaded.base.layers.terrain?.legend, ['void', 'floor', 'wall']);
  } finally {
    await cleanup(dir);
  }
});

test('screen character seeds are unprojected through the calibration', async () => {
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'stitched.png');
    await syntheticStitched(stitched);
    const result = await buildImageMap({
      id: 'image_screen_seed',
      stitchedPath: stitched,
      tileSize: 64,
      characterSeeds: [{ id: 'C1', kind: 'npc', pos: [96, 96], coords: 'screen', pixel: [96, 96] }],
      spawn: [1, 1],
      outDir: dir,
    });
    assert.deepEqual(result.manifest.characters[0]?.pos, [1, 1]);
    assert.equal(result.manifest.characters[0]?.source?.coords, 'screen');
    assert.deepEqual(result.manifest.characters[0]?.source?.pixel, [96, 96]);
    assert.deepEqual(result.manifest.characters[0]?.source?.tile, [1, 1]);
    assert.deepEqual(result.base.entities.spawns?.[0]?.pos, [1, 1]);
  } finally {
    await cleanup(dir);
  }
});

test('buildImageMap writes unified base, visual and one character image', async () => {
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'stitched.png');
    await syntheticStitched(stitched);
    const result = await buildImageMap({
      id: 'image_build_test',
      name: 'Image build test',
      game: 'test',
      stitchedPath: stitched,
      tileSize: 64,
      characterSeeds: [{ id: 'C1', kind: 'npc', pos: [1, 1] }],
      spawn: [1, 1],
      outDir: dir,
    });
    assert.equal(result.base.id, 'image_build_test');
    assert.deepEqual(result.base.coord.size, [4, 4]);
    assert.deepEqual(result.base.coord.screen, [256, 256]);
    assert.deepEqual(result.base.coord.calibration?.matrix, [64, 0, 0, 0, 64, 0]);
    assert.equal(result.base.coord.calibration?.rmse, 0);
    assert.deepEqual(result.manifest.screen, [256, 256]);
    assert.deepEqual(result.manifest.calibration?.matrix, [64, 0, 0, 0, 64, 0]);
    assert.deepEqual(result.base.entities.spawns?.[0]?.pos, [1, 1]);
    assert.deepEqual(result.base.ext?.visual, {
      manifest: 'visual.json',
      binary: 'visual.bin',
      atlas: 'visual.png',
      renders: { withCharacters: 'map.characters.png' },
    });
    const mapDir = join(dir, 'image_build_test');
    for (const name of [
      'base.json',
      'chunks/0_0/walkable.bin',
      'visual.json',
      'visual.bin',
      'visual.png',
      'map.characters.png',
      'chunks/0_0/terrain.rle',
      'preview.png',
      'preview.svg',
      'validation.json',
      'README.md',
      'meta.json',
    ]) {
      assert.ok((await stat(join(mapDir, name))).size > 0, name);
    }
    const validation = JSON.parse(await readFile(join(mapDir, 'validation.json'), 'utf8'));
    assert.equal(
      validation.summary.fail,
      0,
      JSON.stringify(validation.checks.filter((check: { status: string }) => check.status === 'fail')),
    );
    await assert.rejects(() => stat(join(mapDir, 'map.png')));
    const visual = JSON.parse(await readFile(join(mapDir, 'visual.json'), 'utf8'));
    assert.equal(visual.characters.length, 1);
    assert.deepEqual(visual.characters[0].pos, [1, 1]);
    assert.equal(visual.characters[0].source.kind, 'seed');
    assert.equal(visual.characters[0].source.coords, 'tile');
    assert.deepEqual(visual.characters[0].source.pixel, [64, 64]);
    assert.deepEqual(visual.characters[0].source.tile, [1, 1]);
    assert.deepEqual(visual.renders, { withCharacters: 'map.characters.png' });
    const decoded = decodeVisualBinary(await readFile(join(mapDir, 'visual.bin')));
    assert.equal(decoded.characters.length, 1);
    assert.equal(decoded.characters[0]!.flags & 2, 2);
    const meta = JSON.parse(await readFile(join(mapDir, 'meta.json'), 'utf8'));
    for (const name of [
      'visual.json',
      'visual.bin',
      'visual.png',
      'map.characters.png',
      'preview.png',
      'preview.svg',
      'validation.json',
      'README.md',
    ]) {
      assert.equal(typeof meta.files[name], 'string');
    }
    assert.equal(meta.files['map.png'], undefined);
    const store = new MapStore(dir);
    const loaded = await store.load('image_build_test');
    assert.equal(loaded.base.meta.source, 'vision');
    assert.ok(loaded.walkable);
    assert.equal(loaded.terrain?.length, 16);
    assert.deepEqual(loaded.base.layers.terrain?.legend, ['void', 'floor', 'wall']);
    assert.equal(typeof meta.files['chunks/0_0/terrain.rle'], 'string');
    assert.match(renderCard(loaded, { scope: 'brief' }), /terrain=void\/floor\/wall/);
    const image = await sharp(join(mapDir, 'map.characters.png')).raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([image.info.width, image.info.height], [256, 256]);
    const pixel = ((64 + 25) * 256 + 64 + 25) * image.info.channels;
    assert.deepEqual([...image.data.subarray(pixel, pixel + 3)], [230, 40, 50]);
  } finally {
    await cleanup(dir);
  }
});

test('player seeds are stored in dyn and excluded from static visual', async () => {
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'stitched.png');
    await syntheticStitched(stitched);
    const result = await buildImageMap({
      id: 'image_dyn_player',
      stitchedPath: stitched,
      tileSize: 64,
      characterSeeds: [{ id: 'C1', kind: 'player', pos: [1, 1] }],
      outDir: dir,
    });
    const mapDir = join(dir, 'image_dyn_player');
    const visual = JSON.parse(await readFile(join(mapDir, 'visual.json'), 'utf8'));
    assert.equal(visual.schema, 'dsh-map/visual/3');
    assert.equal(visual.characters.length, 0);
    const base = JSON.parse(await readFile(join(mapDir, 'base.json'), 'utf8'));
    assert.equal(
      (base.entities.pois ?? []).some((poi: { kind: string }) => poi.kind === 'player'),
      false,
    );
    const dynBundle = await loadDynState(new MapStore(dir), 'image_dyn_player');
    assert.ok(dynBundle);
    const dyn = dynBundle.state;
    assert.equal(dyn.schema, 'dsh-map/dyn/2');
    assert.equal(dyn.actors.length, 1);
    assert.equal(dyn.actors[0]?.kind, 'player');
    assert.deepEqual(dyn.actors[0]?.pos, [1, 1]);
    assert.equal(dyn.actors[0]?.sprite?.file, 'player.png');
    assert.ok((await stat(join(mapDir, 'dyn', 'player.png'))).size > 0);
    assert.equal(result.dyn?.dyn_hash, dyn.dyn_hash);
    const meta = JSON.parse(await readFile(join(mapDir, 'meta.json'), 'utf8'));
    assert.equal(meta.files['dyn/state.json'], undefined);
    assert.equal(meta.files['dyn/player.png'], undefined);
    const validation = JSON.parse(await readFile(join(mapDir, 'validation.json'), 'utf8'));
    assert.equal(validation.checks.find((item: { id: string }) => item.id === 'B-23').status, 'pass');
    const loaded = await new MapStore(dir).load('image_dyn_player');
    assert.equal(loaded.base.entities.pois?.[0]?.kind, undefined);
  } finally {
    await cleanup(dir);
  }
});
