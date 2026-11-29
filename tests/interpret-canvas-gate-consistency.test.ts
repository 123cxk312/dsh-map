import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeCanvas, measureCanvas, buildCanvas, InterpretCanvasError } from '../src/image/interpret/canvas.ts';
import { evaluateGates } from '../src/image/interpret/report.ts';

/**
 * F7: the construction path and the report path must agree.
 *
 * They are separate functions on purpose �?a refused run still has to report its own numbers,
 * which is what `measureCanvas`/`judgeCanvas` exist for �?and that separateness is exactly how
 * the two thresholds drifted apart. `report.ts` asked for `h >= 40` while `canvas.ts` still
 * defaulted to `h: 50`, so a 79x43 canvas was refused at construction while the report called it
 * a pass. Neither function was wrong in isolation, which is why no per-function test caught it.
 *
 * This file tests the *relation* between them, over the whole size range including both bounds,
 * because a single-sided check would have missed the upper edge.
 */

/** The ten sizes that bracket both thresholds. */
const SIZES: Array<[number, number]> = [
  [26, 16], // well below: both must fail
  [59, 40], // one tile under the width bound
  [60, 39], // one tile under the height bound
  [60, 40], // exactly the minimum: both must pass
  [75, 61], // the design document's remembered size
  [79, 43], // P2.6's prototype: the reason this fix exists
  [100, 80],
  [128, 128], // exactly the maximum
  [129, 128], // one tile over in width
  [128, 129], // one tile over in height
];

/**
 * A gate input that passes everything except the canvas judgement, so G7's size check is the
 * only thing under test. Density 2.86 is the P2.6 prototype value and sits inside [1, 8].
 */
function base(density = 2.86) {
  return {
    scaleDetected: true,
    nativeSize: [544, 416] as const,
    phaseStability: 0,
    shiftAgreement: 0.99,
    uniqueViews: 44,
    dupPairs: 26,
    znccMedian: 0.95,
    poseErrorShare: 0,
    canvasTiles: [79, 43] as const,
    unknownToFloor: 0,
    flippedShare: 0.01,
    narrowCorridorRetention: 1,
    deterministic: true,
    provenanceComplete: true,
    lowConfidenceFreeze: undefined,
    legacyHashesUnchanged: undefined,
    loopClosureShare: 1,
    observationDensity: density,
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

/** The extent a capture of `w` x `h` tiles would produce from 544x416 frames. */
function extentFor(w: number, h: number): { origin: readonly [number, number]; size: readonly [number, number] } {
  return measureCanvas(
    [[0, 0], [(w - 17) * 32, (h - 13) * 32]],
    { w: 17 * 32, h: 13 * 32 },
  );
}

test('judgeCanvas and G7 reach the same verdict for every canvas size', { skip: false }, () => {
  // Reproduce the reported symptom first, so a regression here fails loudly rather than quietly.
  const footprint = { w: 17 * 32, h: 13 * 32 };
  const reported = measureCanvas([[0, 0], [(79 - 17) * 32, (43 - 13) * 32]], footprint);
  assert.deepEqual(
    { w: reported.size[0] / 32, h: reported.size[1] / 32 },
    { w: 79, h: 43 },
    'the reported case must measure as 79x43',
  );

  for (const [w, h] of SIZES) {
    const construction = judgeCanvas(extentFor(w, h)).ok;
    const report = evaluateGates({ ...base(), canvasTiles: [w, h] }).G7 === 'pass';
    assert.equal(
      construction,
      report,
      `${w}x${h}: judgeCanvas says ok=${String(construction)}, G7 says pass=${String(report)} �?the two paths disagree`,
    );
  }
});

test('the ten sizes land on the verdicts the thresholds imply', () => {
  // Stating the expected table explicitly means a change to either threshold has to be a
  // deliberate edit here too, rather than a silently consistent drift.
  const expected: Array<[number, number, boolean]> = [
    [26, 16, false],
    [59, 40, false],
    [60, 39, false],
    [60, 40, true],
    [75, 61, true],
    [79, 43, true],
    [100, 80, true],
    [128, 128, true],
    [129, 128, false],
    [128, 129, false],
  ];
  for (const [w, h, ok] of expected) {
    assert.equal(judgeCanvas(extentFor(w, h)).ok, ok, `${w}x${h} should be ${ok ? 'accepted' : 'refused'}`);
    assert.equal(
      evaluateGates({ ...base(), canvasTiles: [w, h] }).G7 === 'pass',
      ok,
      `${w}x${h} should be ${ok ? 'pass' : 'fail'} in the report too`,
    );
  }
});

test('26x16 is still refused by both paths', () => {
  // The synchronisation must not have been achieved by loosening the bound: P2.5's collapsed
  // layout is the thing the limit exists to catch.
  const ext = extentFor(26, 16);
  assert.deepEqual(judgeCanvas(ext).ok, false);
  const verdict = judgeCanvas(ext);
  if (verdict.ok) throw new Error('unreachable');
  assert.equal(verdict.reason, 'CANVAS_TOO_SMALL');
  assert.equal(Number(verdict.measured.w.toFixed(1)), 26);

  assert.equal(evaluateGates({ ...base(), canvasTiles: [26, 16] }).G7, 'fail');
  assert.throws(() => buildCanvas([[0, 0], [(26 - 17) * 32, (16 - 13) * 32]], { w: 17 * 32, h: 13 * 32 }), InterpretCanvasError);
});

test('79x43 is accepted by both paths, which is the point of the fix', () => {
  // This is P2.6's entry ticket. It was refused at construction while the report said pass.
  assert.equal(judgeCanvas(extentFor(79, 43)).ok, true);
  assert.equal(evaluateGates({ ...base(), canvasTiles: [79, 43] }).G7, 'pass');
});

test('the upper bound is enforced by both paths', () => {
  for (const size of [[129, 128], [128, 129], [200, 200]] as Array<[number, number]>) {
    const ext = extentFor(...size);
    assert.equal(judgeCanvas(ext).ok, false, `${size.join('x')} must be refused at construction`);
    const verdict = judgeCanvas(ext);
    if (verdict.ok) throw new Error('unreachable');
    assert.equal(verdict.reason, 'CANVAS_TOO_LARGE');
    assert.equal(
      evaluateGates({ ...base(), canvasTiles: size }).G7 === 'pass',
      false,
      `${size.join('x')} must fail G7`,
    );
  }
});

test('the two paths agree when density is the only failing criterion', () => {
  // A size both paths accept, so any disagreement can only come from the density term.
  const ext = extentFor(79, 43);
  assert.equal(judgeCanvas(ext).ok, true, 'the size alone must be acceptable');

  for (const density of [0.5, 1, 2.86, 8, 8.5, 15.55]) {
    const pass = evaluateGates({ ...base(density), canvasTiles: [79, 43] }).G7 === 'pass';
    assert.equal(
      pass,
      density >= 1 && density <= 8,
      `density ${String(density)}: G7 said pass=${String(pass)}`,
    );
  }
});

test('G16 agrees with G7 about density', () => {
  // Both gates consult the same bound; a run where they disagree would be another two-path
  // drift, one level down.
  for (const density of [0.5, 1, 4, 8, 8.5, 15.55]) {
    const gates = evaluateGates({ ...base(density), canvasTiles: [79, 43] });
    assert.equal(
      gates.G16,
      gates.G7 === 'fail' && (density < 1 || density > 8) ? 'fail' : gates.G16,
      `density ${String(density)}`,
    );
    assert.equal(
      gates.G16 === 'pass',
      density >= 1 && density <= 8,
      `G16 on density ${String(density)}`,
    );
  }
});

test('the limits are the documented ones, not incidental values', () => {
  // Read them off the behaviour rather than the source, so this test does not just restate the
  // implementation: the smallest accepted and largest accepted sizes are the contract.
  assert.equal(judgeCanvas(extentFor(60, 40)).ok, true, '60x40 is the minimum');
  assert.equal(judgeCanvas(extentFor(59, 40)).ok, false, '59 is below the minimum width');
  assert.equal(judgeCanvas(extentFor(60, 39)).ok, false, '39 is below the minimum height');
  assert.equal(judgeCanvas(extentFor(128, 128)).ok, true, '128x128 is the maximum');
  assert.equal(judgeCanvas(extentFor(129, 128)).ok, false, '129 is above the maximum width');
});
