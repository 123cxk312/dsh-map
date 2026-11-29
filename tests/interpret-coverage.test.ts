import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertCoverage,
  estimateCoverage,
  InterpretCoverageError,
  type CoverageEstimate,
} from '../src/image/interpret/coverage.ts';

/**
 * P2.6 step 3: coverage arithmetic.
 *
 * The one thing this module must get right is the *denominator*. Observations per covered cell, not
 * per canvas area: with the canvas area as the denominator, a layout that pushes frames apart
 * increases the denominator and so makes the density look healthier, which is backwards — spreading
 * frames out is one of the failures the number exists to detect.
 */

/** One frame's grid, used by every test here. */
const CELLS = { cols: 17, rows: 13 };

test('a clean layout measures coverage and density', () => {
  // Four frames in a row, each 17x13, placed so they tile a 68x13 strip with no overlap: every
  // canvas cell is seen exactly once, so density is 1.
  const poses = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [17, 0]],
    [3, [34, 0]],
    [4, [51, 0]],
  ]);
  const estimate = estimateCoverage(poses, CELLS, { w: 68, h: 13 });

  assert.equal(estimate.area, 68 * 13);
  assert.equal(estimate.covered, 68 * 13, 'the four frames tile the canvas exactly');
  assert.equal(estimate.ratio, 1);
  assert.equal(estimate.observations, 4 * 17 * 13);
  assert.equal(estimate.density, 1, 'each cell is observed once');
});

test('overlapping frames raise density without raising coverage', () => {
  const stacked = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [0, 0]],
    [3, [0, 0]],
    [4, [0, 0]],
  ]);
  const estimate = estimateCoverage(stacked, CELLS, { w: 17, h: 13 });
  assert.equal(estimate.covered, 17 * 13);
  assert.equal(estimate.ratio, 1);
  assert.equal(estimate.density, 4, 'four frames over the same cells');
});

test('the density denominator is the covered area, not the canvas area', () => {
  // Two frames covering 17x13 out of a 100x100 canvas. Coverage is low by construction.
  const sparse = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [0, 0]],
  ]);
  const estimate = estimateCoverage(sparse, CELLS, { w: 100, h: 100 });

  assert.equal(estimate.covered, 17 * 13);
  assert.equal(estimate.observations, 2 * 17 * 13);
  // Correct: observations over covered cells.
  assert.equal(estimate.density, 2);
  // The wrong denominator would give 442/10000 = 0.044, which reads as "barely any observations"
  // for a layout that in fact sees every one of its cells twice.
  assert.notEqual(Number(estimate.density.toFixed(3)), Number((estimate.observations / estimate.area).toFixed(3)));
});

test('the prototype layout is inside the accepted band', () => {
  // The review's numbers: 79x43 canvas, density 2.86. Reconstructed from the placed frames: 41
  // frames of 17x13 over a 79x43 canvas with 79% coverage.
  const estimate: CoverageEstimate = {
    covered: Math.round(79 * 43 * 0.79),
    area: 79 * 43,
    ratio: 0.79,
    observations: 41 * 17 * 13,
    density: (41 * 17 * 13) / Math.round(79 * 43 * 0.79),
  };
  assert.ok(estimate.density > 1 && estimate.density < 8, `density ${estimate.density.toFixed(2)}`);
  assert.doesNotThrow(() => assertCoverage(estimate));
});

test('a layout that observes too little of its canvas is refused', () => {
  // 30% coverage: the frames are spread out, so the canvas is mostly empty.
  const poses = new Map<number, readonly [number, number]>([[1, [0, 0]]]);
  const estimate = estimateCoverage(poses, CELLS, { w: 50, h: 50 });
  assert.ok(estimate.ratio < 0.55, `ratio ${estimate.ratio.toFixed(2)}`);

  assert.throws(
    () => assertCoverage(estimate),
    (error: unknown) => {
      assert.ok(error instanceof InterpretCoverageError);
      assert.equal(error.code, 'INTERPRET_COVERAGE_TOO_LOW');
      // The measured numbers travel with the error so a caller can report them.
      assert.equal(error.estimate.covered, estimate.covered);
      return true;
    },
  );
});

test('a collapsed layout is refused on density', () => {
  // Forty frames all over the same cells: density 40, the signature of a compressed layout.
  const poses = new Map<number, readonly [number, number]>();
  for (let index = 1; index <= 40; index++) poses.set(index, [0, 0]);
  const estimate = estimateCoverage(poses, CELLS, { w: 17, h: 13 });

  assert.equal(estimate.covered, 17 * 13);
  assert.equal(estimate.ratio, 1, 'coverage alone looks perfect');
  assert.equal(estimate.density, 40);
  assert.throws(
    () => assertCoverage(estimate),
    (error: unknown) => {
      assert.ok(error instanceof InterpretCoverageError);
      assert.equal(error.code, 'INTERPRET_COVERAGE_DENSITY');
      return true;
    },
  );
});

test('a layout whose frames barely overlap is refused on density', () => {
  // Density below 1 cannot happen for whole frames, but the bound is checked in both directions so
  // a hand-built estimate cannot slip through.
  const estimate: CoverageEstimate = { covered: 100, area: 200, ratio: 0.5, observations: 50, density: 0.5 };
  assert.throws(
    () => assertCoverage(estimate, { minRatio: 0.4 }),
    (error: unknown) => {
      assert.ok(error instanceof InterpretCoverageError);
      assert.equal(error.code, 'INTERPRET_COVERAGE_DENSITY');
      return true;
    },
  );
});

test('the thresholds are overridable for a capture that is known to be sparse', () => {
  const estimate: CoverageEstimate = { covered: 30, area: 100, ratio: 0.3, observations: 60, density: 2 };
  assert.throws(() => assertCoverage(estimate), InterpretCoverageError);
  assert.doesNotThrow(() => assertCoverage(estimate, { minRatio: 0.25 }));
});

test('frames clipped by the canvas are counted only where they land', () => {
  // A frame placed partly outside the canvas: the clipped part is not covered area and its
  // observations are not counted, so neither ratio nor density is inflated.
  const poses = new Map<number, readonly [number, number]>([[1, [-8, -6]]]);
  const estimate = estimateCoverage(poses, CELLS, { w: 17, h: 13 });
  // The frame covers x in [-8, 9) and y in [-6, 7): 9 columns by 7 rows inside the canvas.
  assert.equal(estimate.covered, 9 * 7);
  assert.equal(estimate.observations, 9 * 7, 'observations are counted only inside the canvas');
  assert.equal(estimate.density, 1);
});

test('an empty layout reports zero rather than dividing by zero', () => {
  const estimate = estimateCoverage(new Map(), CELLS, { w: 10, h: 10 });
  assert.equal(estimate.covered, 0);
  assert.equal(estimate.density, 0);
  assert.equal(estimate.ratio, 0);
});
