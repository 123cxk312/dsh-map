import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeFrames } from '../src/image/interpret/dedupe.ts';
import { solveGlobalPose } from '../src/image/interpret/pose.ts';
import { derivePhase } from '../src/image/interpret/pipeline.ts';
import { LABEL_CODE, type CellLabel } from '../src/image/interpret/types.ts';

/**
 * The parts of P2 that are about the *pipeline* rather than one module: how the phase is
 * derived, and the properties the gates depend on. The module-level behaviour is covered by
 * `interpret-evidence.test.ts`.
 */

test('derivePhase recovers a lattice from poses on a shifted grid', () => {
  // Frames placed at 32k - 4 share the residue 28, so the lattice sits at 28: sampling at
  // `phase + x*tile` in every frame lands on the same pixels. The residue is the phase; its
  // complement was tried first and measured worse (see `derivePhase`).
  const poses: Array<[number, number]> = [];
  for (let k = 0; k < 12; k++) poses.push([32 * k - 4, 32 * k - 12]);
  const result = derivePhase(poses, 32, [0, 0]);
  assert.equal(result.phase[0], 28);
  assert.equal(result.phase[1], 20);
  assert.equal(result.spread, 0, 'poses that all share a residue are perfectly consistent');
});

test('derivePhase reports a large spread when poses do not share a grid', () => {
  // Residues scattered over the tile: no lattice explains them.
  const poses: Array<[number, number]> = [
    [0, 0],
    [9, 11],
    [17, 21],
    [27, 5],
  ];
  const result = derivePhase(poses, 32, [0, 0]);
  assert.ok(result.spread >= 3, `spread=${result.spread}`);
});

test('derivePhase falls back to the given phase with no poses', () => {
  const result = derivePhase([], 32, [7, 9]);
  assert.deepEqual(result.phase, [7, 9]);
  assert.equal(result.spread, Number.POSITIVE_INFINITY);
});

test('label codes round-trip for every label', () => {
  const labels: CellLabel[] = ['void', 'floor', 'wall', 'unknown'];
  const seen = new Set<number>();
  for (const label of labels) {
    const code = LABEL_CODE[label];
    seen.add(code);
  }
  assert.equal(seen.size, 4, 'every label must have its own byte');
});

test('the solver keeps a frame it cannot place out of the pose map', () => {
  // Two unrelated synthetic frames: no edge, so both are rejected and neither is placed at
  // an invented origin. A planted frame would become a wall on the map.
  const make = (index: number, offset: number): Parameters<typeof solveGlobalPose>[0][number] => {
    const w = 64;
    const h = 64;
    const gray = new Uint8Array(w * h);
    const rgb = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Two different plaid patterns: unrelated, so correlation finds nothing.
        const value = Math.round(128 + 60 * Math.sin((x + offset) / 3) + 40 * Math.cos((y * offset) / 2.5));
        gray[y * w + x] = Math.max(0, Math.min(255, value));
        const o = (y * w + x) * 3;
        rgb[o] = gray[y * w + x]!;
        rgb[o + 1] = gray[y * w + x]!;
        rgb[o + 2] = gray[y * w + x]!;
      }
    }
    return { index, name: `f${String(index)}.png`, width: w, height: h, rgb, gray, scale: 1 };
  };

  const solved = solveGlobalPose([make(1, 1), make(2, 29)], { minZncc: 0.95 });
  assert.equal(solved.edges.length, 0);
  assert.deepEqual(solved.rejected.sort((a, b) => a - b), [1, 2]);
});

test('dedupe reports pairs in capture order and keeps every unique frame', () => {
  const make = (index: number, value: number): Parameters<typeof dedupeFrames>[0][number] => {
    const w = 32;
    const h = 32;
    const gray = new Uint8Array(w * h).fill(value);
    const rgb = Buffer.alloc(w * h * 3).fill(value);
    return { index, name: `f${String(index)}.png`, width: w, height: h, rgb, gray, scale: 1 };
  };
  const frames = [make(1, 10), make(2, 10.5), make(3, 200)];
  const result = dedupeFrames(frames);
  assert.deepEqual(result.dupPairs, [[1, 2]]);
  assert.deepEqual(result.unique.map((frame) => frame.index), [1, 3]);
});
