import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import sharp from 'sharp';
import { detectGrid, loadFrame, stitchFromImage, stitchScreenshots } from '../src/image/stitch.ts';
import { cleanup, tempDir } from './helpers.ts';

const WORLD_WIDTH = 1200;
const WORLD_HEIGHT = 900;
const FRAME_WIDTH = 800;
const FRAME_HEIGHT = 600;
const LATTICE = 96;

function smoothWorld(width: number, height: number): Buffer {
  const cols = Math.ceil(width / LATTICE) + 2;
  const rows = Math.ceil(height / LATTICE) + 2;
  let state = 0x51f15e;
  const random = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const lattice = new Float64Array(cols * rows * 3);
  for (let i = 0; i < lattice.length; i++) lattice[i] = 24 + (random() % 228);

  const data = Buffer.allocUnsafe(width * height * 3);
  const smooth = (t: number): number => t * t * (3 - 2 * t);
  for (let y = 0; y < height; y++) {
    const fy = y / LATTICE;
    const iy = Math.floor(fy);
    const ty = smooth(fy - iy);
    for (let x = 0; x < width; x++) {
      const fx = x / LATTICE;
      const ix = Math.floor(fx);
      const tx = smooth(fx - ix);
      const target = (y * width + x) * 3;
      for (let channel = 0; channel < 3; channel++) {
        const a = lattice[(iy * cols + ix) * 3 + channel]!;
        const b = lattice[(iy * cols + ix + 1) * 3 + channel]!;
        const c = lattice[((iy + 1) * cols + ix) * 3 + channel]!;
        const d = lattice[((iy + 1) * cols + ix + 1) * 3 + channel]!;
        const top = a + (b - a) * tx;
        const bottom = c + (d - c) * tx;
        data[target + channel] = Math.round(top + (bottom - top) * ty);
      }
    }
  }
  return data;
}

function gridPattern(
  width: number,
  height: number,
  tile: number,
  originX: number,
  originY: number,
): Buffer {
  const data = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    const ty = Math.floor((y - originY) / tile);
    for (let x = 0; x < width; x++) {
      const tx = Math.floor((x - originX) / tile);
      const value = (tx + ty) % 2 === 0 ? 224 : 32;
      const index = (y * width + x) * 3;
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
    }
  }
  return data;
}

async function writeWorldFrame(
  dir: string,
  name: string,
  world: Buffer,
  left: number,
  top: number,
): Promise<string> {
  const path = join(dir, name);
  await sharp(world, { raw: { width: WORLD_WIDTH, height: WORLD_HEIGHT, channels: 3 } })
    .extract({ left, top, width: FRAME_WIDTH, height: FRAME_HEIGHT })
    .png()
    .toFile(path);
  return path;
}

test('stitchScreenshots places three synthetic frames at known offsets', async () => {
  const dir = await tempDir();
  try {
    const world = smoothWorld(WORLD_WIDTH, WORLD_HEIGHT);
    const offsets: Array<[number, number]> = [
      [0, 0],
      [100, 60],
      [40, 120],
    ];
    const paths: string[] = [];
    for (let i = 0; i < offsets.length; i++) {
      const [left, top] = offsets[i]!;
      paths.push(await writeWorldFrame(dir, `frame-${i}.png`, world, left, top));
    }

    const result = await stitchScreenshots(paths);
    assert.equal(result.frames.length, 3);
    assert.deepEqual(
      result.placements.map((placement) => [placement.index, placement.x, placement.y]),
      [
        [0, 0, 0],
        [1, 100, 60],
        [2, 40, 120],
      ],
    );
    assert.equal(result.width, 900);
    assert.equal(result.height, 720);
    assert.equal(result.rgb.length, result.width * result.height * 3);
    assert.equal(result.filled.length, result.width * result.height);
    assert.ok(result.coverage > 0.85 && result.coverage <= 1, `coverage ${result.coverage}`);

    const target = (200 * result.width + 200) * 3;
    const expected = (200 * WORLD_WIDTH + 200) * 3;
    assert.deepEqual(
      [result.rgb[target], result.rgb[target + 1], result.rgb[target + 2]],
      [world[expected], world[expected + 1], world[expected + 2]],
    );

    for (const key of ['load', 'align', 'composite', 'total']) {
      assert.equal(typeof result.timings[key], 'number', `missing timing ${key}`);
    }
  } finally {
    await cleanup(dir);
  }
});

test('detectGrid finds the phase of a tiled pattern', async () => {
  const dir = await tempDir();
  try {
    const width = 512;
    const height = 384;
    const path = join(dir, 'grid.png');
    await sharp(gridPattern(width, height, 64, 5, 7), {
      raw: { width, height, channels: 3 },
    })
      .png()
      .toFile(path);

    const frame = await loadFrame(path);
    assert.equal(frame.width, width);
    assert.equal(frame.height, height);
    assert.equal(frame.gray.length, width * height);

    const automatic = detectGrid(frame);
    assert.equal(automatic.tileSize, 64);
    assert.deepEqual(automatic.origin, [5, 7]);
    assert.equal(automatic.cols, Math.floor((width - 5) / 64));
    assert.equal(automatic.rows, Math.floor((height - 7) / 64));
    assert.deepEqual(automatic.canvas, [width, height]);

    const explicit = detectGrid(frame, 64);
    assert.equal(explicit.tileSize, 64);
    assert.deepEqual(explicit.origin, automatic.origin);
  } finally {
    await cleanup(dir);
  }
});

test('stitchFromImage wraps an existing stitched image', async () => {
  const dir = await tempDir();
  try {
    const width = 320;
    const height = 200;
    const path = join(dir, 'stitched.png');
    await sharp(gridPattern(width, height, 64, 0, 0), {
      raw: { width, height, channels: 3 },
    })
      .png()
      .toFile(path);

    const result = await stitchFromImage(path);
    assert.equal(result.width, width);
    assert.equal(result.height, height);
    assert.equal(result.rgb.length, width * height * 3);
    assert.deepEqual(result.frames, []);
    assert.deepEqual(result.placements, []);
    assert.equal(result.coverage, 1);
    assert.equal(result.filled.length, width * height);
    assert.ok(result.filled.every((value) => value === 1));
    assert.deepEqual(Object.keys(result.timings), ['load']);
    assert.equal(typeof result.timings.load, 'number');
  } finally {
    await cleanup(dir);
  }
});
