import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  closureShare,
  nonClosingTriangles,
  pruneByClosure,
  solveCellPoses,
  type CellPose,
} from '../src/image/interpret/cell-poses.ts';
import { BACKBONE_TIER, cellEdges, cellGridOf, type CellEdge, type CellGrid } from '../src/image/interpret/cells.ts';
import { evaluateGates } from '../src/image/interpret/report.ts';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { loadFrames } from '../src/image/interpret/frames.ts';
import { dedupeFrames } from '../src/image/interpret/dedupe.ts';

/**
 * P2.6-fix, F2/F3/F4: closure pruning, single-frame bridging, and G20.
 *
 * F2 is the change that matters. Before it, the backbone had 70 edges closing 93.2% of its
 * triangles, and the layout built from those edges disagreed with itself: frame 20 sat 13.4 cells
 * off because a single edge scored 0.998 while five agreeing edges scored 0.845-0.859, and the
 * spanning tree takes the highest score first. Loop closure is the only test that sees this without
 * a layout, and dropping the most-implicated edge fixes it without ever consulting a score.
 */

const DIR = process.env.TEMP + '\\mapwork\\seq';
const available = existsSync(DIR);

/** A backbone edge with the fields the solver needs. */
function pose(a: number, b: number, dx: number, dy: number, score = 1): CellPose {
  return { a, b, dx, dy, score, cells: 100, tier: '9x7', round: 0 };
}

test('a closed triangle is left alone', () => {
  const edges = [pose(1, 2, 3, 0), pose(2, 3, 0, 4), pose(1, 3, 3, 4)];
  const pruned = pruneByClosure(edges);
  assert.equal(pruned.dropped.length, 0);
  assert.equal(pruned.edges.length, 3);
  assert.equal(pruned.closureAfter, 1);
  assert.equal(pruned.stoppedEarly, false);
});

test('the most implicated edge is dropped, even when it scores highest', () => {
  // Four frames, three of which are consistently placed in a row while a fourth is measured
  // wrongly against two of them. The wrong pair is in *two* failing triangles; every other edge is
  // in at most one. The edge carries the highest score, which is exactly the situation on the real
  // capture �?20:21 scored 0.998 while the agreeing edges scored 0.845-0.859.
  const edges = [
    // 1 -> 2 -> 3 -> 4 along a straight line.
    pose(1, 2, 10, 0, 0.85),
    pose(2, 3, 10, 0, 0.85),
    pose(3, 4, 10, 0, 0.85),
    // Direct measurements that agree with the line.
    pose(1, 3, 20, 0, 0.86),
    pose(2, 4, 20, 0, 0.86),
    // A wrong direct measurement, which breaks both triangles that contain it.
    pose(1, 4, 5, 0, 0.999),
  ];
  assert.ok(closureShare(edges, 1) < 1, 'the input must be inconsistent');

  const pruned = pruneByClosure(edges, { tolerance: 1, minClosure: 0.95 });
  assert.equal(pruned.closureAfter, 1, 'closure must reach 100%');
  assert.equal(pruned.stoppedEarly, false);

  const droppedKeys = pruned.dropped.map((entry) => entry.key);
  assert.deepEqual(droppedKeys, ['1:4'], `dropped ${JSON.stringify(droppedKeys)}, expected only the 1:4 edge`);

  // The evidence that it was a participation decision: the dropped edge has the best score.
  const droppedEdge = edges.find((edge) => `${String(edge.a)}:${String(edge.b)}` === '1:4')!;
  const bestScore = Math.max(...edges.map((edge) => edge.score));
  assert.equal(droppedEdge.score, bestScore, 'the dropped edge must be the highest-scoring one');
  // And it was implicated in more triangles than anything else.
  assert.equal(pruned.dropped[0]!.penalty, 2);
});

test('deleting by lowest score would keep the bad edge', () => {
  // The mutation this pins: a version that sorted by score and dropped the weakest would remove a
  // good edge and leave the bad one, so closure would stay below 100%.
  const edges = [
    pose(1, 2, 10, 0, 0.85),
    pose(2, 3, 10, 0, 0.85),
    pose(3, 4, 10, 0, 0.85),
    pose(1, 3, 20, 0, 0.86),
    pose(2, 4, 20, 0, 0.86),
    pose(1, 4, 5, 0, 0.999),
  ];

  // By participation: the bad edge goes and closure reaches 100%.
  const byClosure = pruneByClosure(edges, { tolerance: 1 });
  assert.equal(byClosure.closureAfter, 1);
  assert.deepEqual(byClosure.dropped.map((entry) => entry.key), ['1:4']);

  // By score: the weakest goes, and the disagreement survives.
  const weakest = [...edges].sort((p, q) => p.score - q.score)[0]!;
  const byScore = edges.filter((edge) => edge !== weakest);
  assert.ok(
    closureShare(byScore, 1) < 1,
    `dropping the weakest edge (score ${weakest.score}) should leave the disagreement`,
  );
});

test('the pass stops rather than hollowing out a graph it cannot fix', () => {
  // A graph where every triangle fails and every candidate removal breaks another. The pass must
  // report `stoppedEarly` rather than deleting edges until nothing is left.
  const edges = [
    pose(1, 2, 10, 0),
    pose(2, 3, 10, 0),
    pose(1, 3, 5, 0),
    pose(3, 4, 10, 0),
    pose(2, 4, 3, 0),
  ];
  const pruned = pruneByClosure(edges, { tolerance: 1, minClosure: 0.95 });
  assert.ok(pruned.edges.length >= 3, `kept ${String(pruned.edges.length)} edges of 5`);
  // Whatever it did, the report says whether it finished.
  assert.equal(typeof pruned.stoppedEarly, 'boolean');
  assert.ok(pruned.closureAfter >= pruned.closureBefore, 'pruning must not lower closure');
});

test('the dropped edges and their penalties are recorded for audit', () => {
  const edges = [
    pose(1, 2, 10, 0, 0.85),
    pose(2, 3, 10, 0, 0.85),
    pose(3, 4, 10, 0, 0.85),
    pose(1, 3, 20, 0, 0.86),
    pose(1, 4, 20, 0, 0.999),
  ];
  const pruned = pruneByClosure(edges, { tolerance: 1 });
  assert.ok(pruned.dropped.length > 0, 'the pass must record what it removed');
  for (const entry of pruned.dropped) {
    assert.match(entry.key, /^\d+:\d+$/, 'the pair is named');
    assert.ok(entry.penalty >= 1, 'the number of triangles it broke is recorded');
    assert.ok(Number.isFinite(entry.score), 'its score is recorded too');
  }
});

test('non-closing triangles are enumerated with their cycles and residuals', () => {
  const edges = [pose(1, 2, 10, 0), pose(2, 3, 10, 0), pose(1, 3, 20, 0)];
  assert.deepEqual(nonClosingTriangles(edges, 1), [], 'a closed triangle reports nothing');

  const broken = [pose(1, 2, 10, 0), pose(2, 3, 10, 0), pose(1, 3, 15, 0)];
  const offences = nonClosingTriangles(broken, 1);
  assert.equal(offences.length, 1);
  assert.equal(offences[0]!.residual, 5);
  assert.deepEqual([...offences[0]!.cycle].sort(), ['1:2', '1:3', '2:3']);
});

test('pruning is deterministic', () => {
  const build = (): CellPose[] => [
    pose(1, 2, 10, 0, 0.85),
    pose(2, 3, 10, 0, 0.85),
    pose(3, 4, 10, 0, 0.85),
    pose(1, 3, 20, 0, 0.86),
    pose(1, 4, 20, 0, 0.999),
  ];
  const first = pruneByClosure(build(), { tolerance: 1 });
  const second = pruneByClosure(build(), { tolerance: 1 });
  assert.deepEqual(
    first.edges.map((edge) => `${String(edge.a)}:${String(edge.b)}`),
    second.edges.map((edge) => `${String(edge.a)}:${String(edge.b)}`),
  );
  assert.deepEqual(first.dropped, second.dropped);
});

test('G20 requires the backbone to close at least 95% of its triangles', () => {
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
  // G20 measures the *final* edge set, so the final closure is what moves it.
  assert.equal(evaluateGates({ ...base, finalClosure: 1 }).G20, 'pass');
  assert.equal(evaluateGates({ ...base, finalClosure: 0.95 }).G20, 'pass', 'inclusive bound');
  assert.equal(evaluateGates({ ...base, finalClosure: 0.949 }).G20, 'fail');
  // The measured value before the post-bridge check existed.
  assert.equal(evaluateGates({ ...base, finalClosure: 0.932 }).G20, 'fail');
});

test('a single bridge cannot place a frame', () => {
  // F3's rule, stated as a test. Two frames establish a layout; a third has exactly one bridge to a
  // placed frame. It must stay unplaced: one measurement can be a mis-peaked correlation, and the
  // two-measurement requirement is what makes the placement checkable.
  const TILE = 32;
  const COLS = 24;
  const ROWS = 20;
  const world = (cellX: number, cellY: number): boolean => {
    let h = (cellX * 73856093) ^ (cellY * 19349663);
    h = (h ^ (h >>> 13)) >>> 0;
    return h % 5 < 2;
  };
  const makeFrame = (ox: number, oy: number, index: number): Parameters<typeof cellGridOf>[0] => {
    const width = COLS * TILE;
    const height = ROWS * TILE;
    const rgb = Buffer.allocUnsafe(width * height * 3);
    const gray = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const floor = world(ox + Math.floor(x / TILE), oy + Math.floor(y / TILE));
        const [r, g, b] = floor ? [109, 121, 90] : [132, 98, 65];
        const offset = (y * width + x) * 3;
        rgb[offset] = r;
        rgb[offset + 1] = g;
        rgb[offset + 2] = b;
        gray[y * width + x] = ((r * 299 + g * 587 + b * 114) / 1000) | 0;
      }
    }
    return { index, name: `f${String(index)}.png`, width, height, rgb, gray, scale: 1 };
  };

  const grids = new Map<number, CellGrid>();
  // Two frames overlap enough for the backbone; the third barely overlaps either, so at the 7x5
  // bridge tier it has at most one partner.
  grids.set(1, cellGridOf(makeFrame(0, 0, 1), { tile: TILE, phase: [0, 0] }));
  grids.set(2, cellGridOf(makeFrame(4, 3, 2), { tile: TILE, phase: [0, 0] }));
  grids.set(3, cellGridOf(makeFrame(20, 17, 3), { tile: TILE, phase: [0, 0] }));

  const solved = solveCellPoses(grids, { rounds: 6 });
  // Whatever happened, frame 3 was placed only if it had two agreeing measurements.
  if (solved.poses.has(3)) {
    const supporting = solved.edges.filter((edge) => edge.a === 3 || edge.b === 3);
    assert.ok(
      supporting.length >= 2,
      `frame 3 placed with ${String(supporting.length)} supporting edge(s); one is not enough`,
    );
  }
});

test('the real backbone closes completely after pruning', { skip: !available }, async () => {
  // The headline F2 result: 70 edges at 93.2% closure become 68 at 100%, and the two dropped edges
  // are recorded with their penalties.
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));

  const backbone: CellEdge[] = cellEdges(grids, {
    minWidth: BACKBONE_TIER.minWidth,
    minHeight: BACKBONE_TIER.minHeight,
    minCells: BACKBONE_TIER.minCells,
    minScore: 0.8,
    minGap: 0.1,
  });
  const asPoses = backbone.map((edge) => ({ ...edge, round: 0 }));

  assert.equal(backbone.length, 70, `raw backbone ${String(backbone.length)} edges`);
  assert.ok(closureShare(asPoses, 1) < 0.95, 'the raw backbone must be inconsistent');

  const pruned = pruneByClosure(asPoses, { tolerance: 1, minClosure: 0.95 });
  assert.equal(pruned.edges.length, 68, `pruned backbone ${String(pruned.edges.length)} edges`);
  assert.equal(pruned.closureAfter, 1, 'closure must reach 100%');
  assert.equal(pruned.offenders.length, 0);
  assert.equal(pruned.stoppedEarly, false);

  // The two edges the fix is documented to drop. Naming them pins the behaviour: if a future change
  // drops different edges, the layout that follows is a different layout.
  const dropped = pruned.dropped.map((entry) => entry.key).sort();
  assert.deepEqual(dropped, ['11:31', '20:21'], `dropped ${JSON.stringify(dropped)}`);

  // And the decisive detail: the dropped edge 20:21 is *not* the weakest. A score-based rule would
  // have removed something else.
  const entry = pruned.dropped.find((item) => item.key === '20:21')!;
  assert.ok(entry.score > 0.99, `20:21 scored ${entry.score.toFixed(3)}`);
  const weakest = Math.min(...backbone.map((edge) => edge.score));
  assert.ok(weakest < entry.score, 'a score-based rule would have picked a different edge');
});

test('the real capture places at least 42 frames', { skip: !available }, async () => {
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));

  const solved = solveCellPoses(grids, { rounds: 6 });
  assert.ok(solved.placed.length >= 42, `placed ${String(solved.placed.length)} of ${String(grids.size)}`);
  assert.ok(solved.unplaced.length <= 3, `unplaced [${solved.unplaced.join(',')}]`);
  // The single-frame fallback must have been what did it.
  assert.ok(solved.bridgedSingles.length > 0, 'the F3 fallback must place at least one frame');
  assert.equal(solved.closure, 1, 'and the backbone must still close completely');
});
