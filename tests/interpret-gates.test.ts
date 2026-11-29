import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGates } from '../src/image/interpret/report.ts';

/**
 * P2.5.4: the three new gates.
 *
 * G16 (observation density) and G17 (floor share) are the only checks that catch a
 * *self-consistent* wrong layout. G15 (loop closure) catches a layout that was propagated from a
 * spanning tree without ever checking the edges it skipped. Each is exercised at its boundary in
 * both directions, because a gate that only ever passes is decoration.
 */

/** Baseline input that passes every gate, so each test can move one value. */
function base() {
  return {
    scaleDetected: true,
    nativeSize: [544, 416] as const,
    phaseStability: 0,
    shiftAgreement: 0.99,
    uniqueViews: 44,
    dupPairs: 26,
    znccMedian: 0.95,
    poseErrorShare: 0,
    canvasTiles: [75, 61] as const,
    unknownToFloor: 0,
    flippedShare: 0.01,
    narrowCorridorRetention: 1,
    deterministic: true,
    provenanceComplete: true,
    lowConfidenceFreeze: undefined,
    legacyHashesUnchanged: undefined,
    loopClosureShare: 1,
    observationDensity: 3.7,
    floorShare: 0.63,
    coverageRatio: 0.79,
    unplacedFrames: 3,
    backboneClosure: 1,
    finalClosure: 1,
    conflicts: 0,
    worldAgreement: 1,
    nonConflictErrorShare: 0,
    worldCoverage: 0.038,
    // A baseline is a run where every gate passes, so frame coverage must clear its floor here. The
    // shipped capture measures 0.2619 and therefore fails G21 — a fact asserted in its own test, not
    // by weakening this baseline.
    worldFramesCovered: 0.8,
  };
}

test('the baseline passes every measurable gate', () => {
  const gates = evaluateGates(base());
  for (const [id, status] of Object.entries(gates)) {
    if (id === 'G13' || id === 'G14') continue;
    assert.equal(status, 'pass', `${id} should pass on the baseline`);
  }
  assert.equal(gates.G13, 'skip');
  assert.equal(gates.G14, 'skip');
});

test('G16 rejects a compressed layout and accepts the ground-truth density', () => {
  assert.equal(evaluateGates({ ...base(), observationDensity: 3.66 }).G16, 'pass');
  assert.equal(evaluateGates({ ...base(), observationDensity: 8 }).G16, 'pass', '8 is the inclusive bound');
  assert.equal(evaluateGates({ ...base(), observationDensity: 8.01 }).G16, 'fail');
  // The measured P2 result.
  assert.equal(evaluateGates({ ...base(), observationDensity: 19.4 }).G16, 'fail');
  // Below 1 would mean some observation counted nowhere at all.
  assert.equal(evaluateGates({ ...base(), observationDensity: 0.5 }).G16, 'fail');
});

test('G17 rejects a floor share outside the plausible band', () => {
  assert.equal(evaluateGates({ ...base(), floorShare: 0.63 }).G17, 'pass', 'ground truth is 63%');
  assert.equal(evaluateGates({ ...base(), floorShare: 0.35 }).G17, 'pass', 'inclusive lower bound');
  assert.equal(evaluateGates({ ...base(), floorShare: 0.75 }).G17, 'pass', 'inclusive upper bound');
  assert.equal(evaluateGates({ ...base(), floorShare: 0.349 }).G17, 'fail');
  assert.equal(evaluateGates({ ...base(), floorShare: 0.751 }).G17, 'fail');
  // The measured P2 result: floor squeezed to a sixth of classified cells.
  assert.equal(evaluateGates({ ...base(), floorShare: 0.146 }).G17, 'fail');
});

test('G15 rejects a layout whose loops do not close', () => {
  assert.equal(evaluateGates({ ...base(), loopClosureShare: 1 }).G15, 'pass');
  assert.equal(evaluateGates({ ...base(), loopClosureShare: 0.95 }).G15, 'pass', 'inclusive bound');
  assert.equal(evaluateGates({ ...base(), loopClosureShare: 0.949 }).G15, 'fail');
  assert.equal(evaluateGates({ ...base(), loopClosureShare: 0.5 }).G15, 'fail');
});

test('the new gates do not disturb the old ones', () => {
  // A run that fails only G16 must not also fail G8 or G11.
  const gates = evaluateGates({ ...base(), observationDensity: 19.4 });
  assert.equal(gates.G16, 'fail');
  assert.equal(gates.G8, 'pass');
  assert.equal(gates.G11, 'pass');
  assert.equal(gates.G12, 'pass');
});

test('G18 requires the frames to observe most of their canvas', () => {
  assert.equal(evaluateGates({ ...base(), coverageRatio: 0.79 }).G18, 'pass', 'the prototype measured 79%');
  assert.equal(evaluateGates({ ...base(), coverageRatio: 0.55 }).G18, 'pass', 'inclusive lower bound');
  assert.equal(evaluateGates({ ...base(), coverageRatio: 0.549 }).G18, 'fail');
  assert.equal(evaluateGates({ ...base(), coverageRatio: 0.3 }).G18, 'fail', 'a spread-out layout');
});

test('G19 allows exactly the frames the capture cannot place', () => {
  assert.equal(evaluateGates({ ...base(), unplacedFrames: 0 }).G19, 'pass');
  assert.equal(evaluateGates({ ...base(), unplacedFrames: 3 }).G19, 'pass', 'three is what the prototype measured');
  assert.equal(evaluateGates({ ...base(), unplacedFrames: 4 }).G19, 'fail');
  assert.equal(evaluateGates({ ...base(), unplacedFrames: 20 }).G19, 'fail', 'a measurement layer that lost edges');
});

test('G3 and G5 report the cell layer when it produced the layout', () => {
  // With cell figures supplied, the pixel figures are ignored: reporting a quantity the layout does
  // not rest on would make the gate look better or worse for no reason.
  const cellGood = evaluateGates({ ...base(), shiftAgreement: 0, znccMedian: 0, cellAgreement: 0.92, cellScoreMedian: 0.99 });
  assert.equal(cellGood.G3, 'pass');
  assert.equal(cellGood.G5, 'pass');

  const cellBad = evaluateGates({ ...base(), shiftAgreement: 1, znccMedian: 1, cellAgreement: 0.5, cellScoreMedian: 0.4 });
  assert.equal(cellBad.G3, 'fail', 'cell agreement below 0.90');
  assert.equal(cellBad.G5, 'fail', 'cell score median below 0.85');

  // And without them, the pixel thresholds still apply for any caller that still uses that layer.
  const pixelOnly = evaluateGates({ ...base(), shiftAgreement: 0.96, znccMedian: 0.95 });
  assert.equal(pixelOnly.G3, 'pass');
  assert.equal(pixelOnly.G5, 'pass');
});

test('G3 uses the cell threshold of 0.90, not the pixel threshold of 0.95', () => {
  // A cell agreement of 0.92 passes G3 even though it would fail the pixel threshold. This pins the
  // threshold that goes with the measurement, so a future change has to move both together.
  assert.equal(evaluateGates({ ...base(), cellAgreement: 0.92 }).G3, 'pass');
  assert.equal(evaluateGates({ ...base(), cellAgreement: 0.899 }).G3, 'fail');
});

test('G5 uses the cell score threshold of 0.85', () => {
  assert.equal(evaluateGates({ ...base(), cellScoreMedian: 0.85 }).G5, 'pass');
  assert.equal(evaluateGates({ ...base(), cellScoreMedian: 0.849 }).G5, 'fail');
});
