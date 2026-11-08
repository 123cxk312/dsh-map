import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { renderMapImage } from '../src/image/render.ts';
import type { RenderMapInput } from '../src/image/render.ts';
import type { RgbaImage, VisualManifest } from '../src/image/types.ts';

const TILE = 64;
const TERRAIN_COLOR: [number, number, number] = [10, 20, 30];
const SPRITE_TOP: [number, number, number] = [0, 255, 0];
const SPRITE_BOTTOM: [number, number, number] = [255, 0, 0];

interface RawImage {
  width: number;
  height: number;
  data: Buffer;
}

function manifest(): VisualManifest {
  return {
    schema: 'dsh-map/visual/2',
    canvas: [TILE * 2, TILE * 2],
    tileSize: TILE,
    origin: [0, 0],
    grid: [2, 2],
    atlas: {
      file: 'visual.png',
      width: 144,
      height: 80,
      terrainCount: 1,
      entries: [
        { index: 0, kind: 'terrain', rect: [0, 0, 64, 64], hash: 'terrain-solid' },
        {
          index: 1,
          kind: 'character',
          rect: [64, 0, 80, 80],
          hash: 'character-test',
          characterId: 'test',
        },
      ],
    },
    binary: {
      file: 'visual.bin',
      terrainOffset: 0,
      characterOffset: 4 * 2,
      characterCount: 2,
      terrainCount: 4,
    },
    coverage: { canvas: 1, content: 1, walkable: 1 },
    characters: [],
    renders: { withCharacters: 'map.characters.png' },
    source: { kind: 'screenshots', images: [] },
    timings: {},
    warnings: [],
  };
}

function atlas(): RgbaImage {
  const width = 144;
  const height = 80;
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const p = (y * width + x) * 4;
      data[p] = TERRAIN_COLOR[0];
      data[p + 1] = TERRAIN_COLOR[1];
      data[p + 2] = TERRAIN_COLOR[2];
      data[p + 3] = 255;
    }
  }
  for (let y = 0; y < 80; y++) {
    for (let x = 64; x < 144; x++) {
      const p = (y * width + x) * 4;
      const color = y < 40 ? SPRITE_TOP : SPRITE_BOTTOM;
      data[p] = color[0];
      data[p + 1] = color[1];
      data[p + 2] = color[2];
      data[p + 3] = y < 40 ? 255 : 128;
    }
  }
  return { width, height, data };
}

function input(): RenderMapInput {
  return {
    manifest: manifest(),
    atlas: atlas(),
    terrain: Uint16Array.from([0, 0, 0, 0xffff]),
    characters: [
      { x: 1, y: 0, atlasIndex: 1, flags: 0 },
      { x: 1, y: 1, atlasIndex: 1, flags: 0 },
    ],
  };
}

async function decode(png: Buffer): Promise<RawImage> {
  const { data, info } = await sharp(png)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 3);
  return { width: info.width, height: info.height, data };
}

function pixel(image: RawImage, x: number, y: number): [number, number, number] {
  assert.ok(x >= 0 && x < image.width && y >= 0 && y < image.height, `pixel ${x},${y}`);
  const p = (y * image.width + x) * 3;
  return [image.data[p]!, image.data[p + 1]!, image.data[p + 2]!];
}

function blend(
  source: [number, number, number],
  background: [number, number, number],
  alpha: number,
): [number, number, number] {
  return source.map((value, i) =>
    Math.round((value * alpha + background[i]! * (255 - alpha)) / 255),
  ) as [number, number, number];
}

test('renderMapImage draws terrain and keeps empty tiles black', async () => {
  const png = await renderMapImage(input(), { characters: false });
  const metadata = await sharp(png).metadata();
  assert.equal(metadata.format, 'png');
  assert.equal(metadata.width, TILE * 2);
  assert.equal(metadata.height, TILE * 2);

  const image = await decode(png);
  assert.equal(image.width, TILE * 2);
  assert.equal(image.height, TILE * 2);

  assert.deepEqual(pixel(image, 0, 0), TERRAIN_COLOR);
  assert.deepEqual(pixel(image, 63, 63), TERRAIN_COLOR);

  assert.deepEqual(pixel(image, 70, 5), TERRAIN_COLOR);
  assert.deepEqual(pixel(image, 70, 40), TERRAIN_COLOR);
  assert.deepEqual(pixel(image, 40, 100), TERRAIN_COLOR);

  assert.deepEqual(pixel(image, 100, 100), [0, 0, 0]);
  assert.deepEqual(pixel(image, 127, 127), [0, 0, 0]);
});

test('renderMapImage draws character sprites at tile positions with alpha blending', async () => {
  const png = await renderMapImage(input(), { characters: true });
  const image = await decode(png);

  assert.deepEqual(pixel(image, 63, 5), TERRAIN_COLOR);
  assert.deepEqual(pixel(image, 64, 5), SPRITE_TOP);
  assert.deepEqual(pixel(image, 70, 39), SPRITE_TOP);

  assert.deepEqual(
    pixel(image, 70, 40),
    blend(SPRITE_BOTTOM, TERRAIN_COLOR, 128),
  );

  assert.deepEqual(pixel(image, 100, 64), SPRITE_TOP);
  assert.deepEqual(
    pixel(image, 120, 120),
    blend(SPRITE_BOTTOM, [0, 0, 0], 128),
  );
  assert.deepEqual(
    pixel(image, 127, 127),
    blend(SPRITE_BOTTOM, [0, 0, 0], 128),
  );

  assert.deepEqual(pixel(image, 40, 40), TERRAIN_COLOR);
});
