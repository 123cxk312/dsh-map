import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { loadFrames } from '../src/image/interpret/frames.ts';
import { dedupeFrames } from '../src/image/interpret/dedupe.ts';
import { cellGridOf, type CellGrid } from '../src/image/interpret/cells.ts';
import { solveCellPoses } from '../src/image/interpret/cell-poses.ts';
import { overlapPixelOffset } from '../src/image/interpret/pixel-overlap.ts';
import type { FrameObs } from '../src/image/interpret/types.ts';

/**
 * F6: the two error shares, and the overlap-aware pixel baseline.
 *
 * G6 used to compare a single number — the share of *all* edges that disagree with the layout —
 * against 5%. On this capture that number is 6.33%, but four of the five disagreeing edges are the
 * ones a gauge conflict already explains. Counting them made the gate measure ambiguity rather than
 * failure, and because the error was *caused* by the conflict, a conflicted run could never reach the
 * middle state at all. The share G6 compares now excludes them: 1.33%.
 *
 * The pixel baseline changed for a different reason. `correlateFrames` samples a fixed central window
 * and zero-pads outside it, so its scores are only meaningful within about ±3.4 cells. Asking it for
 * an 8-cell range returns noise, which is why it called five correctly-placed pairs a MISS.
 */

const DIR = process.env.TEMP + '\\mapwork\\seq';
const available = existsSync(DIR);

/** A synthetic frame from a luminance function. */
function frameFrom(w: number, h: number, paint: (x: number, y: number) => number, index = 1): FrameObs {
  const gray = new Uint8Array(w * h);
  const rgb = Buffer.allocUnsafe(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const value = Math.max(0, Math.min(255, Math.round(paint(x, y))));
      gray[y * w + x] = value;
      const offset = (y * w + x) * 3;
      rgb[offset] = value;
      rgb[offset + 1] = value;
      rgb[offset + 2] = value;
    }
  }
  return { index, name: `f${String(index)}.png`, width: w, height: h, rgb, gray, scale: 1 };
}

/** A large world with unique structure everywhere. */
function world(size: number): Uint8Array {
  const out = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const a = Math.sin(x / 3.9 + y / 12.7) * 55;
      const b = Math.cos((x * 1.4 - y * 0.8) / 7.3) * 45;
      const c = Math.sin((x * x) / 1200 + y / 5.1) * 30;
      out[y * size + x] = Math.max(0, Math.min(255, Math.round(125 + a + b + c)));
    }
  }
  return out;
}

/** Cut a window out of the world. */
function cut(source: Uint8Array, worldSize: number, ox: number, oy: number, w: number, h: number, index: number): FrameObs {
  return frameFrom(w, h, (x, y) => {
    const sx = ox + x;
    const sy = oy + y;
    return sx >= 0 && sy >= 0 && sx < worldSize && sy < worldSize ? source[sy * worldSize + sx]! : 0;
  }, index);
}

test('overlapPixelOffset recovers a known translation', () => {
  const source = world(400);
  const a = cut(source, 400, 40, 40, 200, 200, 1);
  const b = cut(source, 400, 40 + 96, 40 + 64, 200, 200, 2);
  const measured = overlapPixelOffset(a, b, { factor: 8, minOverlap: 0.3, maxCells: 11, tile: 32 });
  assert.ok(measured !== undefined, 'the pair must be measurable');
  assert.equal(measured.dx, 96, `dx ${String(measured.dx)}`);
  assert.equal(measured.dy, 64, `dy ${String(measured.dy)}`);
  assert.ok(measured.score > 0.95, `score ${measured.score.toFixed(3)}`);
});

test('overlapPixelOffset finds displacements well beyond the legacy window', () => {
  // 256 pixels is 8 cells: far outside the ±3.4 cells `correlateFrames` can see, and still leaves 144
  // of a 400-pixel frame overlapping. The range is limited by real overlap, which is the point.
  const source = world(700);
  const a = cut(source, 700, 100, 100, 400, 400, 1);
  const b = cut(source, 700, 100 + 256, 100, 400, 400, 2);
  const measured = overlapPixelOffset(a, b, { factor: 8, minOverlap: 0.2, maxCells: 11, tile: 32 });
  assert.ok(measured !== undefined, 'the pair must still be measurable');
  assert.equal(measured.dx, 256, `dx ${String(measured.dx)}`);
  assert.equal(measured.dy, 0, `dy ${String(measured.dy)}`);
});

test('zero overlap returns undefined rather than a score', () => {
  // Frames that share no content cannot be measured. Returning a low score instead would let a
  // baseline treat "not measurable" as "measured badly", which is the distinction the function exists
  // to preserve.
  const source = world(200);
  const a = cut(source, 200, 0, 0, 100, 100, 1);
  const b = cut(source, 200, 150, 150, 100, 100, 2);
  const measured = overlapPixelOffset(a, b, { factor: 8, minOverlap: 0.3, maxCells: 11, tile: 32 });
  assert.equal(measured, undefined);
});

test('a minOverlap above one returns nothing', () => {
  // The floor is a real requirement: at `minOverlap: 1.01` no candidate can qualify.
  const source = world(400);
  const a = cut(source, 400, 40, 40, 200, 200, 1);
  const b = cut(source, 400, 136, 104, 200, 200, 2);
  assert.equal(overlapPixelOffset(a, b, { factor: 8, minOverlap: 1.01, maxCells: 11 }), undefined);
});

test('unrelated frames are refused by the score floor', () => {
  // Two frames of different noise: overlap is ample, but nothing correlates.
  const a = frameFrom(200, 200, (x, y) => 128 + Math.sin(x * 3.1 + y * 1.7) * 90, 1);
  const b = frameFrom(200, 200, (x, y) => 128 + Math.cos(x * 2.3 - y * 5.1) * 90, 2);
  const measured = overlapPixelOffset(a, b, { factor: 8, minOverlap: 0.3, maxCells: 11, minScore: 0.9 });
  assert.equal(measured, undefined);
});

test('the baseline is not zero-padded outside the overlap', () => {
  // A frame offset so far that only a corner overlaps. A padded implementation would correlate against
  // a large region of fabricated zeros; this must either find the true offset or refuse.
  const source = world(500);
  const a = cut(source, 500, 0, 0, 300, 300, 1);
  const b = cut(source, 500, 200, 0, 300, 300, 2);
  const measured = overlapPixelOffset(a, b, { factor: 8, minOverlap: 0.25, maxCells: 11, tile: 32 });
  if (measured !== undefined) {
    assert.ok(
      Math.abs(measured.dx - 200) <= 8 && Math.abs(measured.dy) <= 8,
      `got ${String(measured.dx)},${String(measured.dy)}, expected about 200,0`,
    );
  }
});

test('the real capture produces the documented error shares', { skip: !available }, async () => {
  // F6.1's acceptance criterion, measured on the capture: 6.33% across all edges, 1.33% once the four
  // conflict-explained edges are excluded. The two numbers are asserted separately because the point of
  // the fix is that they differ — a test that only checked G6's verdict would pass even if the pipeline
  // fed the gate the wrong share.
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));
  const solved = solveCellPoses(grids, { rounds: 6 });

  const disagree = (edge: { a: number; b: number; dx: number; dy: number }): boolean => {
    const from = solved.poses.get(edge.a);
    const to = solved.poses.get(edge.b);
    if (from === undefined || to === undefined) return false;
    return Math.hypot(to[0] - from[0] - edge.dx, to[1] - from[1] - edge.dy) > 1;
  };

  const all = solved.edges;
  const nonConflict = all.filter((edge) => edge.conflicting !== true);
  const allShare = all.filter(disagree).length / all.length;
  const nonConflictShare = nonConflict.filter(disagree).length / nonConflict.length;

  assert.equal(all.length, 79, `total edges ${String(all.length)}`);
  assert.equal(nonConflict.length, 75, `conflict-free edges ${String(nonConflict.length)}`);
  assert.ok(Math.abs(allShare - 0.0633) < 0.001, `all-edge share ${(allShare * 100).toFixed(2)}%`);
  assert.ok(
    Math.abs(nonConflictShare - 0.0133) < 0.001,
    `conflict-free share ${(nonConflictShare * 100).toFixed(2)}%`,
  );
  // The two must differ: if they did not, the exclusion would not be doing anything.
  assert.ok(nonConflictShare < allShare, 'excluding conflicts must lower the share');
});

test('the legacy correlator is what the overlap baseline replaced', { skip: !available }, async () => {
  // The five pairs the task note lists as MISS under `correlateFrames`, all of which the overlap
  // measurement resolves. This pins the reason the baseline was changed, not just the new number.
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const byIndex = new Map(frames.map((frame) => [frame.index, frame]));
  const cases: Array<{ a: number; b: number; expected: [number, number] }> = [
    { a: 7, b: 9, expected: [0, -4] },
    { a: 9, b: 11, expected: [-1, -5] },
    { a: 18, b: 20, expected: [1, 7] },
    { a: 27, b: 29, expected: [-8, -2] },
    { a: 25, b: 27, expected: [-1, -9] },
  ];

  let resolved = 0;
  for (const item of cases) {
    const a = byIndex.get(item.a);
    const b = byIndex.get(item.b);
    if (a === undefined || b === undefined) continue;
    const measured = overlapPixelOffset(a, b, { factor: 8, minOverlap: 0.3, maxCells: 11, tile: 32 });
    if (measured === undefined) continue;
    const cells: [number, number] = [Math.round(measured.dx / 32), Math.round(measured.dy / 32)];
    assert.deepEqual(cells, item.expected, `pair ${String(item.a)}-${String(item.b)}`);
    resolved += 1;
  }
  assert.equal(resolved, 5, 'all five documented pairs must be measurable');
});
