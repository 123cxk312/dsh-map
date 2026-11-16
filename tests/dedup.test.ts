import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTextureSignature,
  clusterTextureCells,
  textureSimilarity,
} from '../src/image/dedup.ts';
import { dedupOptionsFor } from '../src/image/build.ts';

const TILE = 64;

function patternCell(shiftX: number, shiftY = 0): Buffer {
  const cell = Buffer.alloc(TILE * TILE * 3);
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      const sx = (x + shiftX) % TILE;
      const sy = (y + shiftY) % TILE;
      const value =
        128 +
        80 * Math.sin((2 * Math.PI * sx) / 16) * Math.sin((2 * Math.PI * sy) / 16);
      const offset = (y * TILE + x) * 3;
      cell[offset] = value;
      cell[offset + 1] = value;
      cell[offset + 2] = value;
    }
  }
  return cell;
}

/** A texture with a different structure (not a shift of the first one). */
function stripeCell(period: number): Buffer {
  const cell = Buffer.alloc(TILE * TILE * 3);
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      const value = 128 + 80 * Math.sin((2 * Math.PI * x) / period);
      const offset = (y * TILE + x) * 3;
      cell[offset] = value;
      cell[offset + 1] = value;
      cell[offset + 2] = value;
    }
  }
  return cell;
}

test('--dedup 100 disables the histogram shortcut', () => {
  // The mapping is the contract: 100 means "identical only", which requires the
  // bonus off. Checking it directly is the only way to cover the build option
  // without constructing an image with two near-identical textures.
  assert.equal(dedupOptionsFor(0), false);
  assert.deepEqual(dedupOptionsFor(95), { ssimThreshold: 0.95, allowBonus: true });
  assert.deepEqual(dedupOptionsFor(100), { ssimThreshold: 1, allowBonus: false });
  assert.deepEqual(dedupOptionsFor(50), { ssimThreshold: 0.5, allowBonus: true });
});

test('an explicit ssim threshold cannot be bypassed by the histogram bonus', () => {
  // Two textures that are similar but not identical: a high histogram score with
  // SSIM well below 1. Both bonus thresholds are zeroed so the *only* thing under
  // test is `allowBonus` — otherwise the default 0.96 histogram gate would block
  // the pair on its own and the assertion would prove nothing.
  const shifted = buildTextureSignature(stripeCell(16), TILE, 'floor');
  const base = buildTextureSignature(stripeCell(13), TILE, 'floor');
  const isolated = {
    ssimThreshold: 1,
    histogramThreshold: 0,
    phashThreshold: 64,
    bonusHistogramThreshold: 0,
    bonusSsimThreshold: 0,
  };

  const bonusOn = textureSimilarity(base, shifted, TILE, isolated);
  const bonusOff = textureSimilarity(base, shifted, TILE, { ...isolated, allowBonus: false });

  assert.ok(bonusOn.ssim < 1, 'the SSIM must be below an exact threshold');
  assert.equal(bonusOn.same, true, 'the bonus is on by default; that is the defect');
  assert.equal(bonusOff.same, false, 'allowBonus:false must disable the shortcut');
});

test('dedup 100 only merges identical textures', () => {
  const identical = patternCell(0);
  const result = clusterTextureCells(
    [identical, Buffer.from(identical), stripeCell(13)],
    ['floor', 'floor', 'floor'],
    TILE,
    { ssimThreshold: 1, allowBonus: false, histogramThreshold: 0 },
  );
  // The two identical cells merge; the different structure does not.
  assert.equal(result.representativeIndices.length, 2);
  assert.equal(result.merged, 1);
});

test('perceptual dedup merges shifted texture variants transitively', () => {
  const a = patternCell(0);
  const b = patternCell(2);
  const c = patternCell(4);
  const result = clusterTextureCells([a, b, c], ['floor', 'floor', 'floor'], TILE, {
    maxShiftPx: 2,
    bonusHistogramThreshold: 1.01,
  });
  assert.equal(result.representativeIndices.length, 1);
  assert.equal(result.merged, 2);
  assert.equal(result.auditPairs, 0);
  assert.deepEqual(result.clusters, [0, 0, 0]);
});

test('perceptual similarity never merges different semantic kinds', () => {
  const floor = buildTextureSignature(patternCell(0), TILE, 'floor');
  const wall = buildTextureSignature(patternCell(0), TILE, 'wall');
  const similarity = textureSimilarity(floor, wall, TILE);
  assert.equal(similarity.same, false);
});

test('exact-only dedup keeps shifted variants separate', () => {
  const a = patternCell(0);
  const b = patternCell(2);
  const result = clusterTextureCells([a, b], ['floor', 'floor'], TILE, {
    enabled: false,
  });
  assert.equal(result.representativeIndices.length, 2);
  assert.equal(result.merged, 0);
});
