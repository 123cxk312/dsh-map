import test from 'node:test';
import assert from 'node:assert/strict';
import { bitboardStride, decodeWalkable, encodeWalkable } from '../src/map/bitboard.ts';

function randomGrid(width: number, height: number, seed = 1): Uint8Array {
  const grid = new Uint8Array(width * height);
  let state = seed;
  for (let i = 0; i < grid.length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    grid[i] = state & 1;
  }
  return grid;
}

test('bitboard round-trips across widths', () => {
  for (const [width, height] of [
    [1, 1],
    [7, 3],
    [8, 8],
    [9, 5],
    [64, 48],
    [127, 65],
  ]) {
    const grid = randomGrid(width!, height!);
    const encoded = encodeWalkable(grid, width!, height!);
    assert.equal(encoded.length, bitboardStride(width!) * height!);
    assert.deepEqual(decodeWalkable(encoded, width!, height!), grid);
  }
});

test('bitboard stride rounds up to whole bytes', () => {
  assert.equal(bitboardStride(1), 1);
  assert.equal(bitboardStride(8), 1);
  assert.equal(bitboardStride(9), 2);
  assert.equal(bitboardStride(64), 8);
});

test('bitboard rejects mismatched buffer size', () => {
  assert.throws(() => decodeWalkable(new Uint8Array(3), 8, 8), /size mismatch/);
});

test('bitboard rejects non-binary grid values', () => {
  const grid = new Uint8Array([0, 2]);
  assert.throws(() => encodeWalkable(grid, 2, 1), /must be 0 or 1/);
});
