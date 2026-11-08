import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import {
  calibrationFromVisionSummary,
  calibrationFromVisualManifest,
  deriveCalibration,
} from '../src/map/calibrate.ts';

test('visual manifests derive an affine grid calibration', () => {
  const patch = calibrationFromVisualManifest({
    canvas: [1660, 1725],
    tileSize: 64,
    origin: [62, 63],
  });
  assert.ok(patch);
  assert.deepEqual(patch.screen, [1660, 1725]);
  assert.deepEqual(patch.calibration.matrix, [64, 0, 62, 0, 64, 63]);
  assert.equal(patch.calibration.rmse, 0);
  assert.equal(patch.calibration.method, 'grid');
});

test('vision summaries derive a crop-space calibration', () => {
  const patch = calibrationFromVisionSummary({
    crop: { width: 1200, height: 970 },
    tile: { width: 75, height: 70 },
    origin: { x: 38, y: 7 },
  });
  assert.ok(patch);
  assert.deepEqual(patch.screen, [1200, 970]);
  assert.deepEqual(patch.calibration.matrix, [75, 0, 38, 0, 70, 7]);
  assert.equal(patch.calibration.rmse, 0);
});

test('plain maps fall back to an explicit none calibration', () => {
  const base = fixture('empty', { width: 10, height: 10, id: 'calibrate_none' }).base;
  const patch = deriveCalibration(base, undefined);
  assert.equal(patch.calibration.type, 'none');
  assert.deepEqual(patch.calibration.matrix, []);
  assert.equal(patch.screen, undefined);
});
