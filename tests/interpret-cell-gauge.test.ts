import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  closureShare,
  detectGaugeConflicts,
  solveCellPoses,
  type CellPose,
} from '../src/image/interpret/cell-poses.ts';
import { cellGridOf, type CellGrid } from '../src/image/interpret/cells.ts';
import { evaluateGates } from '../src/image/interpret/report.ts';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { loadFrames } from '../src/image/interpret/frames.ts';
import { dedupeFrames } from '../src/image/interpret/dedupe.ts';

/**
 * P2.6-fix round 2, F5.1-F5.6.
 *
 * The round-1 report said the remaining disagreements lived in a cluster that no triangle could see,
 * and stopped there. The measurements say something narrower and more useful: frames 20 and 21 are
 * each internally consistent, and the two readings are about 13 cells apart. That is a gauge
 * ambiguity, not a wrong measurement �?and the right response to it is to say so, not to keep
 * pushing the error share down.
 *
 * These tests fix the vocabulary: a conflict is detected and kept, closure is measured on the final
 * edge set as well as the backbone, and a run that resolves a conflict by choosing a side is
 * `pass-with-conflicts` rather than a plain pass.
 */

const DIR = process.env.TEMP + '\\mapwork\\seq';
const available = existsSync(DIR);

/** A pose edge with the fields the solver needs. */
function pose(a: number, b: number, dx: number, dy: number, score = 0.9): CellPose {
  return { a, b, dx, dy, score, cells: 100, tier: '9x7', round: 0 };
}

test('two readings of the same frame are reported as a conflict, not as an error', () => {
  // Frame 3 is measured twice: by frames that place it at (20,0) and by frames that place it at
  // (20,13). Both clusters are internally consistent, so neither is a bad measurement; the layout
  // follows the higher-scoring one.
  //
  // The displacements are *derived* from the two hypothetical positions rather than written out, so
  // the fixture cannot disagree with itself: `d = pose(b) - pose(a)`.
  const atA = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [10, 0]],
    [3, [20, 0]],
  ]);
  const atB = new Map<number, readonly [number, number]>([
    [4, [20, 13]],
    [5, [30, 13]],
    [3, [20, 13]],
  ]);

  /** An edge `a -> b` consistent with the supplied positions. */
  const edgeBetween = (
    positions: ReadonlyMap<number, readonly [number, number]>,
    a: number,
    b: number,
    score: number,
  ): CellPose => {
    const pa = positions.get(a)!;
    const pb = positions.get(b)!;
    return { a, b, dx: pb[0] - pa[0], dy: pb[1] - pa[1], score, cells: 100, tier: '9x7', round: 0 };
  };

  // Frame 3 is placed at (20,0) by the layout, since that cluster scores higher.
  const poses = new Map<number, readonly [number, number]>([
    ...atA,
    [4, [20, 13]],
    [5, [30, 13]],
  ]);
  const edges = [
    edgeBetween(atA, 1, 3, 0.99),
    edgeBetween(atA, 2, 3, 0.98),
    // These two are consistent with frame 3 at (20,13), thirteen cells from where it sits.
    { a: 4, b: 3, dx: 0, dy: 0, score: 0.85, cells: 100, tier: '9x7', round: 0 },
    { a: 5, b: 3, dx: -10, dy: 0, score: 0.84, cells: 100, tier: '9x7', round: 0 },
  ];
  void atB;

  const result = detectGaugeConflicts(edges, poses, { minSeparation: 1, minGroupSize: 2 });
  assert.equal(result.conflicts.length, 1, `expected one conflict, got ${String(result.conflicts.length)}`);
  const conflict = result.conflicts[0]!;
  assert.ok(conflict.separation >= 12, `separation ${conflict.separation.toFixed(2)}`);
  assert.equal(conflict.chosen, 0, 'the higher-scoring cluster wins');
  // The losing group is the one the layout did not follow.
  const losingKeys = conflict.groups[1].map((edge) => `${String(edge.a)}-${String(edge.b)}`).sort();
  assert.deepEqual(losingKeys, ['4-3', '5-3']);
  // The losing edges are marked but kept in the array. Identity cannot be used for this: the marked
  // edges are copies with the flag added, so the comparison is by endpoint pair.
  assert.equal(result.edges.length, edges.length, 'no edge may be deleted by conflict detection');
  const marked = result.edges.filter((edge) => edge.conflicting === true);
  assert.equal(marked.length, 2, `marked ${String(marked.length)} edges`);
  assert.deepEqual(marked.map((edge) => `${String(edge.a)}-${String(edge.b)}`).sort(), losingKeys);
});

test('conflicting edges are kept in the edge array, never removed', () => {
  // The rule the review called out explicitly: deleting a conflicting edge erases the evidence that a
  // choice was made. This asserts the count is unchanged and the marks are additive.
  const poses = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [10, 0]],
    [3, [20, 0]],
    [4, [20, 13]],
    [5, [30, 13]],
  ]);
  // Cluster A: frame 3 at (20,0), consistent with the layout.
  // Cluster B: frame 3 at (20,13), i.e. at frame 4's and frame 5's own height.
  const edges = [
    { a: 1, b: 3, dx: 20, dy: 0, score: 0.99, cells: 100, tier: '9x7', round: 0 },
    { a: 2, b: 3, dx: 10, dy: 0, score: 0.98, cells: 100, tier: '9x7', round: 0 },
    { a: 4, b: 3, dx: 0, dy: 0, score: 0.84, cells: 100, tier: '9x7', round: 0 },
    { a: 5, b: 3, dx: -10, dy: 0, score: 0.83, cells: 100, tier: '9x7', round: 0 },
  ];
  const result = detectGaugeConflicts(edges, poses, { minSeparation: 1, minGroupSize: 2 });
  assert.equal(result.edges.length, 4);
  assert.ok(result.edges.some((edge) => edge.conflicting === true), 'and at least one is marked');
});

test('a consistent frame produces no conflict', () => {
  const poses = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [10, 0]],
    [3, [20, 0]],
  ]);
  const edges = [pose(1, 3, 20, 0), pose(2, 3, 10, 0), pose(1, 2, 10, 0)];
  const result = detectGaugeConflicts(edges, poses, { minSeparation: 1, minGroupSize: 2 });
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.edges.filter((edge) => edge.conflicting === true).length, 0);
});

test('cluster size below the threshold is not a conflict', () => {
  // One outlying edge is a bad measurement, not a second reading. It is already handled by closure.
  const poses = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [10, 0]],
    [3, [20, 0]],
  ]);
  const edges = [pose(1, 3, 20, 0, 0.99), pose(2, 3, 10, 0, 0.98), pose(3, 1, 0, 13, 0.5)];
  const result = detectGaugeConflicts(edges, poses, { minSeparation: 1, minGroupSize: 2 });
  assert.deepEqual(result.conflicts, [], 'a single disagreeing edge is not a gauge conflict');
});

test('G6 is three-state and the middle state is not a waiver', () => {
  const base = {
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

  // Clean run.
  assert.equal(evaluateGates({ ...base, nonConflictErrorShare: 0.01 }).G6, 'pass');
  // A failing conflict-free share with a conflict present stays a failure: the conflict explains four
  // specific edges, not the rest.
  assert.equal(evaluateGates({ ...base, nonConflictErrorShare: 0.063, conflicts: 1 }).G6, 'fail');
  // The same failing share with no conflict stays a failure, which is what stops the conflict state
  // from becoming a universal pass.
  assert.equal(evaluateGates({ ...base, nonConflictErrorShare: 0.1, conflicts: 0 }).G6, 'fail');
  // A conflict alone, with the conflict-free share inside the threshold, is the middle state.
  assert.equal(evaluateGates({ ...base, nonConflictErrorShare: 0.04, conflicts: 1 }).G6, 'pass-with-conflicts');
  // The total share is ignored: 6.33% overall would fail, but the conflict explains it.
  assert.equal(
    evaluateGates({ ...base, poseErrorShare: 0.0633, nonConflictErrorShare: 0.0133, conflicts: 1 }).G6,
    'pass-with-conflicts',
  );
});

test('a conflict cannot excuse a large error share', () => {
  // The stated rule, isolated: the error check comes first. A run at 10% error with a conflict must
  // still fail, or the state is a licence rather than a report.
  const base = {
    scaleDetected: true,
    nativeSize: [544, 416] as const,
    phaseStability: 0,
    shiftAgreement: 0.99,
    uniqueViews: 44,
    dupPairs: 26,
    znccMedian: 0.95,
    poseErrorShare: 0.1,
    canvasTiles: [79, 43] as const,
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
    conflicts: 5,
    worldAgreement: 1,
    // The conflict-free share is still 10%: the conflict explains some edges, not all of them.
    nonConflictErrorShare: 0.1,
    worldCoverage: 0.038,
    worldFramesCovered: 0.2619,
  };
  assert.equal(evaluateGates(base).G6, 'fail');
});

test('G21 rejects a layout that every per-edge gate accepts', () => {
  const base = {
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
    // The measured value. It is below the 0.60 floor, which is why the real run fails G21 even at 97%
    // agreement — so a synthetic pass has to override it rather than inherit it.
    worldFramesCovered: 0.2619,
  };
  assert.equal(evaluateGates({ ...base, worldAgreement: 1, worldFramesCovered: 0.8 }).G21, 'pass');

  // All three bounds are inclusive. Agreement is the measured 96.97%, coverage the measured 3.83%,
  // frame coverage the measured 26.19% — the last one only passes when raised to the floor.
  assert.equal(
    evaluateGates({ ...base, worldAgreement: 0.95, worldFramesCovered: 0.8 }).G21,
    'pass',
    'agreement floor is inclusive',
  );
  assert.equal(
    evaluateGates({ ...base, worldCoverage: 0.03, worldFramesCovered: 0.8 }).G21,
    'pass',
    'coverage floor is inclusive',
  );
  assert.equal(
    evaluateGates({ ...base, worldFramesCovered: 0.6 }).G21,
    'pass',
    'frame-coverage floor is inclusive',
  );

  // Just below any one floor fails: three conditions, and each alone is enough to stop a pass.
  assert.equal(
    evaluateGates({ ...base, worldAgreement: 0.9499, worldFramesCovered: 0.8 }).G21,
    'fail',
    'below the agreement floor',
  );
  assert.equal(
    evaluateGates({ ...base, worldCoverage: 0.0299, worldFramesCovered: 0.8 }).G21,
    'fail',
    'below the coverage floor',
  );
  assert.equal(
    evaluateGates({ ...base, worldFramesCovered: 0.5999 }).G21,
    'fail',
    'below the frame-coverage floor',
  );

  // The agreement and pair coverage the capture actually produces, with its actual frame coverage:
  // this is the shipped verdict, and it is a fail.
  assert.equal(
    evaluateGates({ ...base, worldAgreement: 0.9697, worldCoverage: 0.0383, worldFramesCovered: 0.2619 }).G21,
    'fail',
    'the shipped measurement must not pass',
  );

  // The old 80% bar is not the bar any more: a share that would have passed it now fails, because the
  // sample changed from 24 consecutive pairs to every pair with a reliability gate.
  assert.equal(evaluateGates({ ...base, worldAgreement: 0.8, worldFramesCovered: 0.8 }).G21, 'fail');
  // The F6-era measured value, which the old gate called healthy.
  assert.equal(evaluateGates({ ...base, worldAgreement: 0.545, worldFramesCovered: 0.8 }).G21, 'fail');
});

test('G21 refuses a perfect agreement measured on nothing', () => {
  // Coverage is not decoration. An implementation that measured one pair correctly would report 100%
  // agreement, and without the second condition that would pass the gate.
  const base = {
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
    observationDensity: 2.86,
    floorShare: 0.63,
    coverageRatio: 0.79,
    unplacedFrames: 3,
    backboneClosure: 1,
    finalClosure: 1,
    conflicts: 0,
    worldAgreement: 1,
    nonConflictErrorShare: 0,
    worldCoverage: 0,
    worldFramesCovered: 0.2619,
  };
  assert.equal(evaluateGates(base).G21, 'fail', 'agreement alone must not pass');
});

test('G21 refuses a perfect agreement whose evidence chain covers one island', () => {
  // The F8 case, isolated. Pair coverage can be respectable while the reliable graph is 20 disjoint
  // islands: 33 of 861 pairs is 3.8%, and on this capture the largest island holds 11 of 42 frames.
  // A maximum component of one frame is the extreme form — 100% agreement, plenty of pairs, and
  // nothing chained to anything else.
  const base = {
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
    observationDensity: 2.86,
    floorShare: 0.63,
    coverageRatio: 0.79,
    unplacedFrames: 3,
    backboneClosure: 1,
    finalClosure: 1,
    conflicts: 0,
    worldAgreement: 1,
    nonConflictErrorShare: 0,
    worldCoverage: 0.0383,
    worldFramesCovered: 0,
  };
  assert.equal(evaluateGates(base).G21, 'fail', 'frame coverage is a condition in its own right');
  // One frame out of forty-two is not a map-scale verification either.
  assert.equal(evaluateGates({ ...base, worldFramesCovered: 1 / 42 }).G21, 'fail');
  // The measured component, for completeness.
  assert.equal(evaluateGates({ ...base, worldFramesCovered: 11 / 42 }).G21, 'fail');
  assert.equal(evaluateGates({ ...base, worldFramesCovered: 0.6 }).G21, 'pass');
});

test('G20 measures the final edge set, not just the backbone', () => {
  const base = {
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
    observationDensity: 2.86,
    floorShare: 0.63,
    coverageRatio: 0.79,
    unplacedFrames: 3,
    // A perfect backbone but a broken merged set: this is the gap F5.2 closed.
    backboneClosure: 1,
    finalClosure: 0.9,
    conflicts: 0,
    worldAgreement: 1,
    nonConflictErrorShare: 0,
    worldCoverage: 0.038,
    worldFramesCovered: 0.2619,
  };
  assert.equal(evaluateGates(base).G20, 'fail', 'G20 must read the final set');
  assert.equal(evaluateGates({ ...base, finalClosure: 1 }).G20, 'pass');
});

test('the real capture reports both closures and at least one conflict', { skip: !available }, async () => {
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));
  const solved = solveCellPoses(grids, { rounds: 6 });

  assert.equal(solved.placed.length, 42, `placed ${String(solved.placed.length)}`);
  assert.equal(solved.closure, 1, 'the backbone must close fully');
  assert.equal(solved.finalClosure, 1, 'and so must the reported edge set, after F5.1');
  assert.ok(solved.conflicts.length >= 1, 'the capture has a gauge conflict');

  const conflict = solved.conflicts[0]!;
  assert.ok(conflict.separation > 10, `separation ${conflict.separation.toFixed(2)} cells`);
  // The losing group's edges survive in the array, marked.
  const conflicting = solved.edges.filter((edge) => edge.conflicting === true);
  assert.ok(conflicting.length > 0, 'conflicting edges must be kept');
  assert.ok(
    conflicting.length < solved.edges.length,
    'but not every edge is conflicting',
  );
});

test('the post-bridge closure check removes edges without moving frames', { skip: !available }, async () => {
  // F5.1's constraint: only edges may be dropped. If a frame lost its position the check would be
  // solving the problem by retreating, which the stop condition forbids.
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));

  const withCheck = solveCellPoses(grids, { rounds: 6 });
  assert.equal(withCheck.placed.length, 42, `placed ${String(withCheck.placed.length)}`);
  // Frames 20 and 66 must both still be placed: they have 9x7 support beyond the dropped edge.
  assert.ok(withCheck.poses.has(20), 'frame 20 must survive');
  assert.ok(withCheck.poses.has(66), 'frame 66 must survive');
  // The removed edges are named.
  assert.ok(
    withCheck.closureRemovedAfterBridge.length > 0,
    'the post-bridge check must have removed something for this capture',
  );
});
