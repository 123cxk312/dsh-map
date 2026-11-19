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
