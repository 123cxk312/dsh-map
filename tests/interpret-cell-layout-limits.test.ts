import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { loadFrames } from '../src/image/interpret/frames.ts';
import { dedupeFrames } from '../src/image/interpret/dedupe.ts';
import { BACKBONE_TIER, cellEdges, cellGridOf, type CellGrid, type CellEdge } from '../src/image/interpret/cells.ts';
import { solveCellPoses } from '../src/image/interpret/cell-poses.ts';

/**
 * P2.6 step 4 gate check, and the reason it does not pass.
 *
 * G6 (pose-error share) and G15 (loop closure) both fail on the real capture. The cause is not the
 * cell measurement â€?its edges are exact whole-cell displacements and the agreement rate is 92% â€? * but the layout algorithm the task specifies: maximum-spanning-tree by score.
 *
 * The failure is reproducible and mechanical. A frame with several incident backbone edges often has
 * one edge scored 0.99 that disagrees with the majority of its other edges, because a high ZNCC
 * between two cell grids means the *sequences* matched, and a periodic floor pattern can match at
 * more than one displacement. MST takes the highest score first, so that one wrong edge can win over
 * five agreeing ones and drag the frame several cells away. Measured on this capture, six frames have
 * a best-scoring edge in the minority; frame 20 ends up 13.4 cells off, which fails G6 at 8.0% and
 * drags loop closure to 93.7%.
 *
 * These tests pin the evidence rather than the fix: they describe what is wrong so a change to the
 * layout rule can be judged against it.
 */

const DIR = process.env.TEMP + '\\mapwork\\seq';
const available = existsSync(DIR);

/** Backbone edges for the real capture. */
async function backboneEdges(): Promise<Map<number, CellEdge[]>> {
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));
  const edges = cellEdges(grids, {
    minWidth: BACKBONE_TIER.minWidth,
    minHeight: BACKBONE_TIER.minHeight,
    minCells: BACKBONE_TIER.minCells,
    minScore: 0.8,
    minGap: 0.1,
  });
  const incident = new Map<number, CellEdge[]>();
  for (const edge of edges) {
    (incident.get(edge.a) ?? incident.set(edge.a, []).get(edge.a)!).push(edge);
    (incident.get(edge.b) ?? incident.set(edge.b, []).get(edge.b)!).push(edge);
  }
  return incident;
}

test('a high-scoring edge can be contradicted by the majority of a frames edges', { skip: !available }, async () => {
  const incident = await backboneEdges();

  // A frame is "conflicted" when its best-scoring incident edge implies a displacement that fewer
  // of its other edges support than a lower-scoring alternative does.
  const conflicted: Array<{ frame: number; majority: string; best: string }> = [];
  for (const [frame, edges] of incident) {
    if (edges.length < 3) continue;
    const buckets = new Map<string, { count: number; best: number }>();
    for (const edge of edges) {
      const displacement = edge.a === frame ? [edge.dx, edge.dy] : [-edge.dx, -edge.dy];
      const key = `${String(displacement[0])},${String(displacement[1])}`;
      const entry = buckets.get(key) ?? { count: 0, best: 0 };
      entry.count += 1;
      entry.best = Math.max(entry.best, edge.score);
      buckets.set(key, entry);
    }
    const top = [...buckets].sort((p, q) => q[1].count - p[1].count || q[1].best - p[1].best)[0]!;
    const bestScoring = [...buckets].sort((p, q) => q[1].best - p[1].best)[0]!;
    if (bestScoring[0] !== top[0] && bestScoring[1].count < top[1].count) {
      conflicted.push({ frame, majority: top[0], best: bestScoring[0] });
    }
  }

  // This is the documented finding, not a threshold to tune: if it ever drops to zero, the layout
  // rule can be revisited.
  assert.ok(
    conflicted.length > 0,
    'the capture must still show frames whose best edge is in the minority',
  );
  assert.ok(
    conflicted.length <= 12,
    `${String(conflicted.length)} conflicted frames is more than this capture is known to have; the measurement changed`,
  );
});

test('the conflict shows up as a residual that fails G6', { skip: !available }, async () => {
  // The consequence, measured the way the gate measures it.
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));
  const solved = solveCellPoses(grids, { rounds: 6 });

  const residuals: number[] = [];
  for (const edge of solved.edges) {
    const pa = solved.poses.get(edge.a);
    const pb = solved.poses.get(edge.b);
    if (pa === undefined || pb === undefined) continue;
    residuals.push(Math.hypot(pb[0] - pa[0] - edge.dx, pb[1] - pa[1] - edge.dy));
  }
  const share = residuals.filter((value) => value > 1).length / Math.max(1, residuals.length);
  console.log(`pose-error share ${(share * 100).toFixed(1)}% over ${String(residuals.length)} edges`);
  assert.ok(share > 0.05, `expected the share to exceed G6's 5%, got ${(share * 100).toFixed(1)}%`);
});

test('the layout still satisfies the gates it can', { skip: !available }, async () => {
  // What P2.6 does fix: the cell layer makes the canvas and the density plausible. These are the
  // gates that were failing on the pixel layer and now pass.
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));
  const solved = solveCellPoses(grids, { rounds: 6 });

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [x, y] of solved.poses.values()) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + 17);
    maxY = Math.max(maxY, y + 13);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  assert.ok(w >= 60 && h >= 40, `canvas ${String(w)}x${String(h)}`);
  assert.ok(w <= 128 && h <= 128, `canvas ${String(w)}x${String(h)} is implausibly large`);

  // Agreement over the admitted edges: the measurement layer's own quality.
  let agree = 0;
  for (const edge of solved.edges) {
    const pa = solved.poses.get(edge.a);
    const pb = solved.poses.get(edge.b);
    if (pa === undefined || pb === undefined) continue;
    if (Math.hypot(pb[0] - pa[0] - edge.dx, pb[1] - pa[1] - edge.dy) <= 1) agree += 1;
  }
  const rate = agree / Math.max(1, solved.edges.length);
  assert.ok(rate >= 0.9, `agreement ${(rate * 100).toFixed(1)}%`);
});
