import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTextureSignature,
  clusterTextureCells,
  textureSimilarity,
} from '../src/image/dedup.ts';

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
