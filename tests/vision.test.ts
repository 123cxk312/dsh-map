import test from 'node:test';
import assert from 'node:assert/strict';
import { TileAccumulator } from '../src/vision/accumulate.ts';
import { estimateShift } from '../src/vision/align.ts';
import { classifyTile } from '../src/vision/classify.ts';
import { buildVisionMap } from '../src/vision/build.ts';
import { derivePipes, derivePlatforms, solidFromStats } from '../src/vision/geometry.ts';
import type { TileLabel, TileStat, VisionConfig } from '../src/vision/types.ts';

function solidFrame(r: number, g: number, b: number): Buffer {
  const size = 16 * 16 * 3;
  const frame = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 3) {
    frame[i] = r;
    frame[i + 1] = g;
    frame[i + 2] = b;
  }
  return frame;
}

function config(): VisionConfig {
  return {
    crop: { x: 0, y: 0, width: 200, height: 100 },
    tile: { width: 10, height: 10 },
    origin: { x: 0, y: 0 },
    fps: 10,
    hudRows: 0,
    height: 10,
    minConfidence: 0.5,
    maxShiftTiles: 5,
    jumpHeight: 4,
    jumpDistance: 5,
  };
}

function stat(label: TileLabel, confidence = 1): TileStat {
  return { label, confidence, total: 2, counts: { [label]: 2 } };
}

test('tile classifier separates the SMB1 color families', () => {
  const cases: Array<[number, number, number, TileLabel]> = [
    [92, 147, 244, 'empty'],
    [149, 58, 14, 'solid'],
    [110, 212, 43, 'pipe'],
    [10, 155, 6, 'hill'],
    [255, 170, 0, 'coin'],
    [255, 255, 255, 'cloud'],
    [200, 40, 40, 'player'],
    [20, 20, 20, 'unknown'],
  ];
  for (const [r, g, b, expected] of cases) {
    const result = classifyTile(solidFrame(r, g, b), 16, 0, 0, 16, 16);
    assert.equal(result.label, expected, `${r},${g},${b}`);
  }
});

test('tile accumulator keeps a majority label', () => {
  const accumulator = new TileAccumulator();
  accumulator.observe(1, 2, 'solid');
  accumulator.observe(1, 2, 'solid');
  accumulator.observe(1, 2, 'empty');
  const stats = accumulator.resolve(0.5);
  const tile = stats.get('1,2');
  assert.equal(tile?.label, 'solid');
  assert.ok(Math.abs((tile?.confidence ?? 0) - 2 / 3) < 1e-9);
  assert.equal(tile?.counts.empty, 1);
});

test('shift estimation aligns an edge profile', () => {
  const previous = new Float32Array(200);
  const current = new Float32Array(200);
  previous[150] = 255;
  current[140] = 255;
  const estimate = estimateShift(previous, current, config());
  assert.equal(estimate.shift, 10);
  assert.equal(estimate.uncertain, false);
});

test('solid/platform/pipe derivation uses the tile stats', () => {
  const stats = new Map<string, TileStat>([
    ['0,5', stat('solid')],
    ['1,5', stat('solid')],
    ['0,3', stat('solid')],
    ['2,4', stat('pipe')],
    ['2,5', stat('pipe')],
  ]);
  const solid = solidFromStats(stats, 4, 6);
  assert.equal(solid[5 * 4 + 0], 1);
  assert.equal(solid[5 * 4 + 1], 1);
  assert.equal(solid[5 * 4 + 2], 1);
  assert.equal(solid[5 * 4 + 3], 0);
  const platforms = derivePlatforms(solid, 4, 6);
  assert.ok(platforms.length >= 2);
  const pipes = derivePipes(stats, 4, 6);
  assert.deepEqual(pipes[0]?.pos, [1, 4]);
  assert.deepEqual(pipes[0]?.size, [2, 2]);
});

test('buildVisionMap creates a side-view base with spawn and goal', () => {
  const stats = new Map<string, TileStat>([
    ['0,5', stat('solid')],
    ['1,5', stat('solid')],
    ['2,5', stat('solid')],
  ]);
  const built = buildVisionMap(stats, {
    id: 'vision_map',
    name: 'Vision map',
    width: 4,
    height: 6,
    config: config(),
    video: 'test.mp4',
    frames: 10,
    minShift: 0,
    maxShift: 10,
    uncertainShifts: 0,
    flagpole: { x: 3, y: 4, detected: true },
  });
  assert.equal(built.base.profile.perspective, 'side_view');
  assert.equal(built.base.profile.movement, 'platformer');
  assert.deepEqual(built.base.coord.screen, [200, 100]);
  assert.deepEqual(built.base.coord.calibration?.matrix, [10, 0, 0, 0, 10, 0]);
  assert.equal(built.base.coord.calibration?.rmse, 0);
  assert.equal(built.base.entities.spawns?.[0]?.id, 'S1');
  assert.deepEqual(built.base.entities.objectives?.[0]?.pos, [3, 4]);
  assert.ok(built.base.entities.platforms && built.base.entities.platforms.length > 0);
  assert.equal(built.summary.flagpole?.detected, true);
});
