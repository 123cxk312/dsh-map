import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCanvas,
  canvasTiles,
  InterpretCanvasError,
  judgeCanvas,
  measureCanvas,
} from '../src/image/interpret/canvas.ts';
import { evaluateGates } from '../src/image/interpret/report.ts';

/**
 * P2.5-fix, F1 and F3.
 *
 * F1 is about the difference between "this layout is not a map" and "this run cannot tell you
 * anything". The pipeline used to conflate them: the canvas check threw during construction, so a
 * refused run produced no report, no gates and no numbers �?a module that refuses all of its real
 * inputs and can only be observed from outside as an exception. The measurement and the judgement
 * are now separate, which these tests pin down.
 *
 * F3 is about a gate threshold that referenced a file nobody has. The design document's 75x61 came
 * from a ground-truth dump that a full search of the repository cannot find, so asserting it would
 * be asserting a memory.
 */

/** A pose set that spans `w` by `h` tiles of 32 pixels. */
function posesFor(w: number, h: number): Array<[number, number]> {
  // A 544x416 frame placed so the union is exactly w x h tiles.
  return [[0, 0], [w * 32 - 544, h * 32 - 416]];
}

test('measuring and judging are separate, so a refused canvas still has numbers', () => {
  const extent = measureCanvas(posesFor(26, 16), { w: 544, h: 416 });
  assert.deepEqual(canvasTiles(extent), { w: 26, h: 16 }, 'the extent is measured regardless');

  const verdict = judgeCanvas(extent);
  assert.equal(verdict.ok, false);
  if (verdict.ok) throw new Error('unreachable');
  assert.equal(verdict.reason, 'CANVAS_TOO_SMALL');
  assert.equal(Number(verdict.measured.w.toFixed(1)), 26);
  assert.match(verdict.message, /below the 60x40 minimum/);
});

test('a plausible canvas measures and judges clean', () => {
  const extent = measureCanvas(posesFor(75, 61), { w: 544, h: 416 });
  const verdict = judgeCanvas(extent);
  assert.equal(verdict.ok, true);
  assert.doesNotThrow(() => buildCanvas(posesFor(75, 61), { w: 544, h: 416 }));
});

test('the fail-fast path still throws, with the same numbers', () => {
  assert.throws(
    () => buildCanvas(posesFor(26, 16), { w: 544, h: 416 }),
    (error: unknown) => {
      assert.ok(error instanceof InterpretCanvasError);
      assert.equal(error.code, 'INTERPRET_CANVAS_TOO_SMALL');
      assert.equal(Number(error.measured.w.toFixed(1)), 26);
      return true;
    },
  );
});

test('an oversized canvas is refused by both paths', () => {
  const big = posesFor(200, 200);
  const verdict = judgeCanvas(measureCanvas(big, { w: 544, h: 416 }));
  assert.equal(verdict.ok, false);
  if (verdict.ok) throw new Error('unreachable');
  assert.equal(verdict.reason, 'CANVAS_TOO_LARGE');
  assert.throws(() => buildCanvas(big, { w: 544, h: 416 }), InterpretCanvasError);
});

test('the bounds are still enforced at their real values', () => {
  // The fix moved *when* the failure happens, not what it accepts. 59x50 is still refused.
  assert.equal(judgeCanvas(measureCanvas(posesFor(59, 50), { w: 544, h: 416 })).ok, false);
  assert.equal(judgeCanvas(measureCanvas(posesFor(60, 50), { w: 544, h: 416 })).ok, true);
});

/** Baseline gate input that passes everything measurable. */
function base(): Parameters<typeof evaluateGates>[0] {
  return {
    scaleDetected: true,
    nativeSize: [544, 416],
    phaseStability: 0,
    shiftAgreement: 0.99,
    uniqueViews: 44,
    dupPairs: 26,
    znccMedian: 0.95,
    poseErrorShare: 0,
    canvasTiles: [79, 43],
    unknownToFloor: 0,
    flippedShare: 0.01,
    narrowCorridorRetention: 1,
    deterministic: true,
    provenanceComplete: true,
    lowConfidenceFreeze: undefined,
    legacyHashesUnchanged: undefined,
    loopClosureShare: 1,
    observationDensity: 2.86,
    floorShare: 0.63,
    coverageRatio: 0.79,
    unplacedFrames: 3,
    backboneClosure: 1,
    finalClosure: 1,
    conflicts: 0,
    worldAgreement: 1,
    nonConflictErrorShare: 0,
    worldCoverage: 0.038,
    worldFramesCovered: 0.2619,
  };
}

test('G7 asks about map plausibility, not a remembered size', () => {
  // A canvas big enough to be a map, with plausible density: passes.
  assert.equal(evaluateGates(base()).G7, 'pass');

  // P2.5's actual result: 26x16 and density 15.55. Still fails �?this change is not a waiver.
  assert.equal(evaluateGates({ ...base(), canvasTiles: [26, 16] }).G7, 'fail');
  assert.equal(evaluateGates({ ...base(), observationDensity: 15.55 }).G7, 'fail');

  // Big enough but too dense, and sparse but too small, each fail on their own.
  assert.equal(evaluateGates({ ...base(), canvasTiles: [80, 50], observationDensity: 20 }).G7, 'fail');
  assert.equal(evaluateGates({ ...base(), canvasTiles: [24, 24], observationDensity: 3 }).G7, 'fail');

  // 79x43 specifically: the cell-level measurement from the review passes.
  assert.equal(evaluateGates({ ...base(), canvasTiles: [79, 43], observationDensity: 2.86 }).G7, 'pass');
});

test('G7 no longer depends on 75x61 being exactly right', () => {
  // Sizes well away from the design document's number pass as long as they are plausible.
  for (const size of [[60, 40], [100, 80], [75, 61], [128, 128]] as Array<[number, number]>) {
    assert.equal(
      evaluateGates({ ...base(), canvasTiles: size }).G7,
      'pass',
      `${size.join('x')} should pass`,
    );
  }
});
