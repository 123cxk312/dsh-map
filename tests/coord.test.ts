import test from 'node:test';
import assert from 'node:assert/strict';
import {
  affineCalibration,
  affineForward,
  affineInverse,
  calibrationFromGrid,
  gridToIso,
  hexDistance,
  homographyForward,
  homographyInverse,
  inBounds,
  isoToGrid,
  maxRoundTripError,
  project,
  roundTripStats,
  unproject,
  validateCalibration,
} from '../src/map/coord.ts';
import type { CoordSpec, Pos } from '../src/map/types.ts';

function close(a: Pos, b: Pos, tolerance = 1e-9): void {
  assert.ok(Math.abs(a[0] - b[0]) <= tolerance, `${a[0]} vs ${b[0]}`);
  assert.ok(Math.abs(a[1] - b[1]) <= tolerance, `${a[1]} vs ${b[1]}`);
}

test('affine transform round-trips', () => {
  const matrix = [2, 0.5, 10, 0.25, 3, -4];
  for (const point of [
    [0, 0],
    [1, 2],
    [63, 47],
  ] as Pos[]) {
    close(affineInverse(matrix, affineForward(matrix, point)), point);
  }
});

test('singular affine matrix is rejected', () => {
  assert.throws(() => affineInverse([1, 2, 0, 2, 4, 0], [0, 0]), /singular/);
});

test('homography transform round-trips', () => {
  const matrix = [1.1, 0.2, 5, -0.1, 1.05, 7, 0.001, 0.002, 1];
  for (const point of [
    [0, 0],
    [3, 8],
    [61, 44],
  ] as Pos[]) {
    close(homographyInverse(matrix, homographyForward(matrix, point)), point, 1e-6);
  }
});

test('isometric transform round-trips', () => {
  const tileWidth = 32;
  const tileHeight = 16;
  for (const point of [
    [0, 0],
    [4, 9],
    [31, 21],
  ] as Pos[]) {
    close(isoToGrid(gridToIso(point, tileWidth, tileHeight), tileWidth, tileHeight), point);
  }
});

test('hex distance is symmetric', () => {
  assert.equal(hexDistance([0, 0], [0, 0]), 0);
  assert.equal(hexDistance([0, 0], [1, 0]), 1);
  assert.equal(hexDistance([0, 0], [1, 1]), 2);
  assert.equal(hexDistance([3, -1], [-2, 4]), hexDistance([-2, 4], [3, -1]));
});

test('bounds checking respects coord type', () => {
  const grid: CoordSpec = { type: 'grid2d', unit: 'tile', size: [10, 5], origin: [0, 0] };
  assert.equal(inBounds(grid, [0, 0]), true);
  assert.equal(inBounds(grid, [9, 4]), true);
  assert.equal(inBounds(grid, [10, 4]), false);
  assert.equal(inBounds(grid, [-1, 0]), false);
  assert.equal(inBounds(grid, [1.5, 2]), false);
  const graph: CoordSpec = { type: 'graph2d', unit: 'node', size: [10, 5], origin: [0, 0] };
  assert.equal(inBounds(graph, [999, 999]), true);
  assert.equal(inBounds(undefined, [999, 999]), true);
});

test('round-trip error is zero for exact calibrations', () => {
  const affine: CoordSpec = {
    type: 'grid2d',
    unit: 'tile',
    size: [64, 48],
    origin: [0, 0],
    calibration: { type: 'affine2d', matrix: [2, 0.5, 10, 0.25, 3, -4], rmse: 0.2 },
  };
  assert.ok(maxRoundTripError(affine) < 1e-9);
  const iso: CoordSpec = { type: 'isometric2d', unit: 'tile', size: [64, 48], origin: [0, 0], screen: [800, 600] };
  assert.ok(maxRoundTripError(iso) < 1e-9);
  close(unproject(affine, project(affine, [7, 9])), [7, 9]);
});

test('grid calibration maps tile corners to canvas pixels', () => {
  const calibration = calibrationFromGrid({ tileSize: 64, origin: [62, 63] });
  assert.deepEqual(calibration.matrix, [64, 0, 62, 0, 64, 63]);
  assert.equal(calibration.rmse, 0);
  const coord: CoordSpec = {
    type: 'grid2d',
    unit: 'tile',
    size: [24, 25],
    origin: [0, 0],
    screen: [1660, 1725],
    calibration,
  };
  close(project(coord, [7, 6]), [510, 447]);
  close(project(coord, [14, 18]), [958, 1215]);
  close(unproject(coord, [510, 447]), [7, 6]);
});

test('B-02 round-trip stats use 1000 samples', () => {
  const coord: CoordSpec = {
    type: 'grid2d',
    unit: 'tile',
    size: [24, 25],
    origin: [0, 0],
    screen: [1660, 1725],
    calibration: calibrationFromGrid({ tileSize: 64, origin: [62, 63] }),
  };
  const stats = roundTripStats(coord, 1000);
  assert.ok(stats.samples >= 1000);
  assert.ok(stats.max <= 1);
  assert.ok(stats.p95 <= 0.5);
  assert.ok(stats.max < 1e-9);
});

test('calibration validation rejects missing rmse and singular matrices', () => {
  assert.ok(
    validateCalibration({ type: 'affine2d', matrix: [1, 2, 0, 2, 4, 0], rmse: 0 }).some((error) =>
      /singular/.test(error),
    ),
  );
  assert.ok(
    validateCalibration({
      type: 'affine2d',
      matrix: [1, 0, 0, 0, 1, 0],
    } as never).some((error) => /rmse/.test(error)),
  );
  assert.deepEqual(validateCalibration(affineCalibration(64, 64, [62, 63])), []);
});
