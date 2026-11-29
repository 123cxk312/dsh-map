import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCanvas, frameOriginOnCanvas } from '../src/image/interpret/canvas.ts';
import { dedupeFrames, duplicatePairs } from '../src/image/interpret/dedupe.ts';
import { correlateFrames, solveGlobalPose, zncc } from '../src/image/interpret/pose.ts';
import type { FrameObs } from '../src/image/interpret/types.ts';

/**
 * P1: dedupe, global pose, and a derived canvas.
 *
 * The tests use synthetic frames with known offsets, because the real capture lives in
 * `%TEMP%` and a test that needs it cannot run on a fresh checkout. The synthetic frames
 * are built from a shared world so the expected offsets are exact.
 */

/**
 * A 64x64 world with smooth, non-repeating structure.
 *
 * Pure random noise cannot be matched across a shift: two windows cut from different
 * offsets share no pattern, so the correlation is noise. Real map textures are smooth —
 * a tile pattern repeats and gradients continue — and that is what makes correlation work,
 * so the fixture has to model it.
 */
function world(): Uint8Array {
  const size = 64;
  const out = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Two incommensurate sinusoids plus a coarse checker: smooth everywhere, distinct
      // at every offset, so a shifted window matches only at the true shift.
      const s = Math.sin(x / 3.1) * Math.cos(y / 4.7) * 60;
      const t = Math.sin((x + y) / 7.3) * 40;
      const checker = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2) * 40;
      out[y * size + x] = Math.max(0, Math.min(255, Math.round(80 + s + t + checker)));
    }
  }
  return out;
}

/** A frame of `w x h` cut from the world at `(ox, oy)`, zero-padded outside. */
function frameAt(
  source: Uint8Array,
  worldSize: number,
  ox: number,
  oy: number,
  w: number,
  h: number,
  index: number,
): FrameObs {
  const rgb = Buffer.alloc(w * h * 3);
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = ox + x;
      const sy = oy + y;
      const value =
        sx >= 0 && sy >= 0 && sx < worldSize && sy < worldSize ? source[sy * worldSize + sx]! : 0;
      gray[y * w + x] = value;
      const offset = (y * w + x) * 3;
      rgb[offset] = value;
      rgb[offset + 1] = value;
      rgb[offset + 2] = value;
    }
  }
  return { index, name: `f${String(index)}.png`, width: w, height: h, rgb, gray, scale: 1 };
}

test('zncc is 1 for identical buffers and 0 for a flat one', () => {
  const a = new Float64Array([1, 2, 3, 4, 5]);
  assert.ok(Math.abs(zncc(a, a) - 1) < 1e-9);
  assert.equal(zncc(a, new Float64Array(5)), 0);
});

test('duplicate frames are merged and distinct ones kept', () => {
  const source = world();
  // Two identical frames, then a third from a different position.
  const frames = [
    frameAt(source, 64, 0, 0, 40, 40, 1),
    frameAt(source, 64, 0, 0, 40, 40, 2),
    frameAt(source, 64, 24, 24, 40, 40, 3),
  ];
  const pairs = duplicatePairs(frames);
  assert.deepEqual(pairs.map((pair) => [pair.a, pair.b]), [[1, 2]]);

  const result = dedupeFrames(frames);
  assert.deepEqual(
    result.unique.map((frame) => frame.index),
    [1, 3],
  );
  assert.deepEqual(result.dupPairs, [[1, 2]]);
});

test('correlation recovers a known offset', () => {
  const source = world();
  // A 40x40 frame with a 60% window is 24x24; a 16 pixel shift leaves only 8 pixels of
  // real overlap, which noise beats. Use a larger frame and a smaller step so the
  // overlapping area is substantial.
  const a = frameAt(source, 64, 0, 0, 60, 60, 1);
  const b = frameAt(source, 64, 8, 4, 60, 60, 2);
  const measured = correlateFrames(a, b, { maxShift: 24, coarseStep: 4, minScore: 0.5, refine: 1 });
  assert.ok(measured !== undefined, 'the pair must correlate');
  // `offset` maps a to b, so b sits 8,4 further along.
  assert.deepEqual(measured.offset, [8, 4]);
  assert.ok(measured.score > 0.95, `score=${measured.score}`);
});

test('a frame with no overlap is rejected rather than placed', () => {
  // Two frames cut from unrelated noise: they cannot correlate, and the solver must say
  // so instead of inventing a position.
  const a = frameAt(world(), 64, 0, 0, 40, 40, 1);
  const other = new Uint8Array(64 * 64);
  let seed = 999;
  for (let i = 0; i < other.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    other[i] = (seed >>> 16) & 0xff;
  }
  const b = frameAt(other, 64, 0, 0, 40, 40, 2);
  const solved = solveGlobalPose([a, b], { minZncc: 0.9 });
  assert.ok(solved.rejected.includes(2), `rejected=${JSON.stringify(solved.rejected)}`);
});

test('the solved layout reproduces a known chain of offsets', () => {
  const source = world();
  // Three frames along a path with known 8 pixel steps, each overlapping the next by 52
  // of 60 pixels so the measurement is not dominated by the non-overlapping edge.
  const frames = [
    frameAt(source, 64, 0, 0, 60, 60, 1),
    frameAt(source, 64, 8, 0, 60, 60, 2),
    frameAt(source, 64, 16, 0, 60, 60, 3),
  ];
  const solved = solveGlobalPose(frames, { minZncc: 0.5, maxIterations: 3, maxShift: 24 });
  const p1 = solved.poses.get(1);
  const p2 = solved.poses.get(2);
  const p3 = solved.poses.get(3);
  assert.ok(p1 !== undefined && p2 !== undefined && p3 !== undefined);
  assert.deepEqual([p2[0] - p1[0], p2[1] - p1[1]], [8, 0]);
  assert.deepEqual([p3[0] - p1[0], p3[1] - p1[1]], [16, 0]);
  assert.deepEqual(solved.rejected, []);
  assert.ok(solved.residual < 1, `residual=${solved.residual}`);
});

test('the canvas is the union of every footprint', () => {
  const canvas = buildCanvas(
    [
      [0, 0],
      [100, 0],
      [0, 50],
    ],
    { w: 40, h: 40 },
    // The bounds are about the *capture*, not about this arithmetic, so they are stated
    // explicitly here rather than inherited from the production defaults.
    { minSize: { w: 1, h: 1 } },
  );
  assert.deepEqual(canvas.origin, [0, 0]);
  assert.deepEqual(canvas.size, [140, 90]);
});

test('the canvas handles negative origins', () => {
  const canvas = buildCanvas(
    [
      [-32, -16],
      [64, 64],
    ],
    { w: 32, h: 32 },
    { minSize: { w: 1, h: 1 } },
  );
  assert.deepEqual(canvas.origin, [-32, -16]);
  assert.deepEqual(canvas.size, [128, 112]);
  assert.deepEqual(frameOriginOnCanvas([-32, -16], canvas), [0, 0]);
  assert.deepEqual(frameOriginOnCanvas([64, 64], canvas), [96, 80]);
});

test('an empty pose set still yields a valid canvas', () => {
  // Pure arithmetic about the fallback, so the bounds are disabled: an empty set is not a
  // capture and must not be judged as one. (40x30 is smaller than one 32-pixel tile, which is
  // exactly why the production minimum would reject it.)
  const canvas = buildCanvas([], { w: 40, h: 30 }, { minSize: { w: 0, h: 0 } });
  assert.deepEqual(canvas.origin, [0, 0]);
  assert.deepEqual(canvas.size, [40, 30]);
});
