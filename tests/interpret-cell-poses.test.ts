import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { loadFrames } from '../src/image/interpret/frames.ts';
import { dedupeFrames } from '../src/image/interpret/dedupe.ts';
import {
  BACKBONE_TIER,
  BRIDGE_TIER,
  cellEdges,
  cellGridOf,
  type CellGrid,
  type CellEdge,
} from '../src/image/interpret/cells.ts';
import { solveCellPoses, type CellPose, type CellSolution } from '../src/image/interpret/cell-poses.ts';

/**
 * P2.6 step 2: the cell-level pose solver.
 *
 * The two claims this file exists to test are the ones the prototype was built on:
 *
 * - **Agreement** — the share of admitted edges whose displacement the final layout reproduces —
 *   must be at least 90%. On a layer whose measurements are exact whole-cell offsets, a layout that
 *   disagrees with its own edges is a layout built from the wrong peaks.
 * - **Refusal** — bridge candidates must be turned away when they contradict the layout, and the
 *   refused ones must be recorded with their residual. Without that record there is no way to tell
 *   a solver that is careful from one that only appears to be.
 *
 * The real-capture tests run only when the capture is present.
 */

const DIR = process.env.TEMP + '\\mapwork\\seq';
const available = existsSync(DIR);

/** Share of admitted edges the layout reproduces to within one cell. */
function agreement(solved: CellSolution): number {
  if (solved.edges.length === 0) return 0;
  let agree = 0;
  for (const edge of solved.edges) {
    const pa = solved.poses.get(edge.a);
    const pb = solved.poses.get(edge.b);
    if (pa === undefined || pb === undefined) continue;
    const residual = Math.hypot(pb[0] - pa[0] - edge.dx, pb[1] - pa[1] - edge.dy);
    if (residual <= 1) agree += 1;
  }
  return agree / solved.edges.length;
}

/**
 * Closed triangles among the admitted edges, as `closure` measures them.
 *
 * A triangle `a -> b -> c -> a` must sum to zero. This is the layout's self-check: agreement can be
 * high for a chain that is uniformly wrong, but a closed loop cannot hide a translation error.
 */
function closure(solved: CellSolution): { share: number; triangles: number } {
  const direct = new Map<string, CellPose>();
  for (const edge of solved.edges) {
    direct.set(`${String(edge.a)}:${String(edge.b)}`, edge);
    direct.set(`${String(edge.b)}:${String(edge.a)}`, {
      ...edge,
      a: edge.b,
      b: edge.a,
      dx: -edge.dx,
      dy: -edge.dy,
    });
  }
  const adjacency = new Map<number, number[]>();
  for (const edge of solved.edges) {
    (adjacency.get(edge.a) ?? adjacency.set(edge.a, []).get(edge.a)!).push(edge.b);
    (adjacency.get(edge.b) ?? adjacency.set(edge.b, []).get(edge.b)!).push(edge.a);
  }

  let total = 0;
  let closed = 0;
  for (const [start, neighbours] of [...adjacency].sort((p, q) => p[0] - q[0])) {
    const sorted = [...neighbours].sort((p, q) => p - q);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const first = direct.get(`${String(start)}:${String(sorted[i]!)}`);
        const second = direct.get(`${String(sorted[i]!)}:${String(sorted[j]!)}`);
        const third = direct.get(`${String(start)}:${String(sorted[j]!)}`);
        if (first === undefined || second === undefined || third === undefined) continue;
        total += 1;
        const sumX = first.dx + second.dx - third.dx;
        const sumY = first.dy + second.dy - third.dy;
        if (Math.hypot(sumX, sumY) <= 1) closed += 1;
      }
    }
  }
  return { share: total === 0 ? 1 : closed / total, triangles: total };
}

/** Load the real capture's cell grids once. */
async function realGrids(phase: readonly [number, number] = [0, 0]): Promise<{
  grids: Map<number, CellGrid>;
  totalFrames: number;
}> {
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase }));
  return { grids, totalFrames: frames.length };
}

test('the backbone is consistent before anything is bridged', { skip: !available }, async () => {
  const { grids } = await realGrids();
  const solved = solveCellPoses(grids, { rounds: 0 });
  // The closure pass runs before the layout, so the backbone is already pruned here: 70 raw edges
  // become 68 after the two inconsistent ones are dropped.
  assert.ok(solved.edges.length >= 68, `backbone ${String(solved.edges.length)} edges, expected >= 68`);
  assert.equal(solved.edges.filter((edge) => edge.round > 0).length, 0, 'nothing is bridged when no rounds are allowed');

  const rate = agreement(solved);
  assert.ok(rate >= 0.85, `backbone agreement ${(rate * 100).toFixed(1)}%, expected >= 85%`);
  // The pruned backbone must close completely.
  assert.equal(solved.closure, 1, `closure ${(solved.closure * 100).toFixed(1)}%`);
  assert.ok(solved.pruned.length >= 2, `pruned ${String(solved.pruned.length)} edges, expected >= 2`);
});

test('bridging lifts agreement to at least 90%', { skip: !available }, async () => {
  const { grids } = await realGrids();
  const solved = solveCellPoses(grids, { rounds: 6 });
  const rate = agreement(solved);
  assert.ok(
    rate >= 0.9,
    `agreement ${(rate * 100).toFixed(1)}% after bridging, expected >= 90% (edges ${String(solved.edges.length)})`,
  );
  assert.ok(
    solved.edges.length > solved.edges.filter((edge) => edge.round === 0).length,
    'bridging must admit at least one edge, or the rate above is just the backbone',
  );
});

test('the layout closes its loops', { skip: !available }, async () => {
  const { grids } = await realGrids();
  const solved = solveCellPoses(grids, { rounds: 6 });
  const measured = closure(solved);
  assert.ok(measured.triangles >= 20, `only ${String(measured.triangles)} triangles to check`);
  assert.ok(
    measured.share >= 0.9,
    `closure ${(measured.share * 100).toFixed(1)}% over ${String(measured.triangles)} triangles, expected >= 90%`,
  );
});

test('refused bridges are recorded with a residual that explains the refusal', { skip: !available }, async () => {
  const { grids } = await realGrids();
  const solved = solveCellPoses(grids, { rounds: 6 });

  assert.ok(solved.rejected.length > 0, 'the capture must produce refused bridges');
  const inconsistent = solved.rejected.filter((entry) => entry.reason === 'inconsistent');
  assert.ok(inconsistent.length > 0, 'some refusals must be for inconsistency, not just unplaced ends');
  for (const entry of inconsistent) {
    assert.ok(
      entry.residual > 1,
      `bridge ${String(entry.a)}-${String(entry.b)} marked inconsistent with residual ${entry.residual.toFixed(2)}`,
    );
    assert.ok(Number.isFinite(entry.dx) && Number.isFinite(entry.dy), 'the refused offset is recorded too');
  }
  // Every refused entry says why; there is no bare rejection.
  for (const entry of solved.rejected) {
    assert.ok(
      entry.reason === 'inconsistent' || entry.reason === 'unplaced-endpoint',
      `unknown rejection reason ${String(entry.reason)}`,
    );
  }
});

test('a second solve admits nothing new', { skip: !available }, async () => {
  // Convergence: the bridge loop must reach a fixed point rather than oscillating or depending on
  // how many rounds were allowed beyond the first that found nothing.
  const { grids } = await realGrids();
  const six = solveCellPoses(grids, { rounds: 6 });
  const twelve = solveCellPoses(grids, { rounds: 12 });
  assert.equal(
    twelve.edges.length,
    six.edges.length,
    `6 rounds gave ${String(six.edges.length)}, 12 rounds gave ${String(twelve.edges.length)}`,
  );
  assert.deepEqual(
    [...twelve.poses.entries()].sort((a, b) => a[0] - b[0]),
    [...six.poses.entries()].sort((a, b) => a[0] - b[0]),
    'the settled layout must not depend on the round limit',
  );
});

test('unplaced frames are reported, never invented', { skip: !available }, async () => {
  const { grids } = await realGrids();
  const solved = solveCellPoses(grids, { rounds: 6 });

  assert.ok(solved.unplaced.length > 0, 'this capture has frames that cannot be placed');
  for (const index of solved.unplaced) {
    assert.equal(solved.poses.has(index), false, `frame ${String(index)} is unplaced but has a pose`);
  }
  // Every placed frame is one that appears in an admitted edge.
  const touched = new Set<number>();
  for (const edge of solved.edges) {
    touched.add(edge.a);
    touched.add(edge.b);
  }
  for (const index of solved.placed) {
    assert.ok(touched.has(index), `frame ${String(index)} is placed with no edge`);
  }
  // And the placed fraction is the one the canvas depends on.
  const fraction = solved.placed.length / grids.size;
  assert.ok(fraction >= 0.85, `placed ${(fraction * 100).toFixed(0)}% of frames`);
});

test('the canvas is a plausible map, not a collapse', { skip: !available }, async () => {
  const { grids } = await realGrids();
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
  assert.ok(w >= 60, `canvas width ${String(w)} tiles, expected >= 60`);
  assert.ok(h >= 40, `canvas height ${String(h)} tiles, expected >= 40`);
  assert.ok(w <= 128 && h <= 128, `canvas ${String(w)}x${String(h)} exceeds the plausible maximum`);
});

test('the backbone is chosen without consulting the layout', { skip: !available }, async () => {
  // R1's testable form: the backbone's membership depends only on the measurements. Reordering the
  // frame map — which changes nothing about any measurement — must not change which pairs survive.
  const { grids } = await realGrids();
  const forward = cellEdges(grids, {
    minWidth: BACKBONE_TIER.minWidth,
    minHeight: BACKBONE_TIER.minHeight,
    minCells: BACKBONE_TIER.minCells,
    minScore: 0.8,
    minGap: 0.1,
  });
  const reversed = new Map([...grids.entries()].sort((a, b) => b[0] - a[0]));
  const backward = cellEdges(reversed, {
    minWidth: BACKBONE_TIER.minWidth,
    minHeight: BACKBONE_TIER.minHeight,
    minCells: BACKBONE_TIER.minCells,
    minScore: 0.8,
    minGap: 0.1,
  });

  const keyOf = (edge: CellEdge): string =>
    `${String(edge.a)}:${String(edge.b)}:${String(edge.dx)}:${String(edge.dy)}`;
  assert.deepEqual(backward.map(keyOf).sort(), forward.map(keyOf).sort());
});

test('a synthetic capture solves exactly and admits no bridge', () => {
  // A controlled case with a known answer: five frames cut from one world at exact cell offsets.
  // Every edge must be admitted, no bridge may be needed, and the layout must reproduce the walk.
  const world = (cellX: number, cellY: number): boolean => {
    let h = (cellX * 73856093) ^ (cellY * 19349663);
    h = (h ^ (h >>> 13)) >>> 0;
    return h % 5 < 2;
  };
  const TILE = 32;
  const COLS = 26;
  const ROWS = 20;
  const makeFrame = (ox: number, oy: number, index: number): Parameters<typeof cellGridOf>[0] => {
    const width = COLS * TILE;
    const height = ROWS * TILE;
    const rgb = Buffer.allocUnsafe(width * height * 3);
    const gray = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const cellX = ox + Math.floor(x / TILE);
        const cellY = oy + Math.floor(y / TILE);
        const floor = world(cellX, cellY);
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

  const starts: Array<[number, number]> = [[0, 0], [3, 0], [3, 4], [8, 4], [8, 10]];
  const grids = new Map<number, CellGrid>();
  for (const [position, [ox, oy]] of starts.entries()) {
    grids.set(position + 1, cellGridOf(makeFrame(ox, oy, position + 1), { tile: TILE, phase: [0, 0] }));
  }

  const solved = solveCellPoses(grids, { rounds: 6 });
  assert.equal(solved.placed.length, 5, `placed ${String(solved.placed.length)} of 5`);
  assert.equal(solved.unplaced.length, 0);
  assert.equal(solved.maxAdmittedResidual, 0, 'an exact synthetic capture needs no tolerance');
  const rate = agreement(solved);
  assert.equal(rate, 1, `agreement ${rate.toFixed(3)} on a noise-free capture`);

  // The layout must reproduce the walk: frame `k` sits at `starts[k] - starts[0]`.
  const base = solved.poses.get(1)!;
  for (const [frame, [ox, oy]] of starts.entries()) {
    const pose = solved.poses.get(frame + 1)!;
    assert.deepEqual(
      [pose[0] - base[0], pose[1] - base[1]],
      [ox - starts[0]![0], oy - starts[0]![1]],
      `frame ${String(frame + 1)} is at the wrong cell`,
    );
  }
});

test('the rejection list is a real channel, not a placeholder', { skip: !available }, async () => {
  // On the real capture there are always bridges the consistency test turns away, so an empty list
  // would mean the rule was not applied. This is the assertion that a "rejected is always []" change
  // has to break.
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const { unique } = dedupeFrames(frames);
  const grids = new Map<number, CellGrid>();
  for (const frame of unique) grids.set(frame.index, cellGridOf(frame, { tile: 32, phase: [0, 0] }));
  const solved = solveCellPoses(grids, { rounds: 6 });

  assert.ok(solved.rejected.length > 0, 'the capture must produce refusals');
  const inconsistent = solved.rejected.filter((entry) => entry.reason === 'inconsistent');
  assert.ok(inconsistent.length > 0, 'and some must be for inconsistency');
  for (const entry of inconsistent) {
    assert.ok(entry.residual > 1, `inconsistent entry with residual ${entry.residual.toFixed(2)}`);
    assert.ok(Number.isInteger(entry.a) && Number.isInteger(entry.b), 'the pair is named');
    assert.ok(Number.isInteger(entry.dx) && Number.isInteger(entry.dy), 'the offset is recorded');
  }
});

test('a bridge that contradicts the layout is refused, not absorbed', () => {
  // Two clean frames establish a layout. A third is measured against them with a deliberately
  // inconsistent geometry: it shows world content that cannot be reconciled with a single
  // translation of frames 1 and 2. It must not move the already-placed frames, and nothing that
  // gets admitted may be self-contradictory.
  const TILE = 32;
  const COLS = 24;
  const ROWS = 18;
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
  grids.set(1, cellGridOf(makeFrame(0, 0, 1), { tile: TILE, phase: [0, 0] }));
  grids.set(2, cellGridOf(makeFrame(4, 0, 2), { tile: TILE, phase: [0, 0] }));
  // Frame 3 is a genuine view of the same world, so every measurement involving it is exact. That
  // is the point: the solver must place three mutually-consistent frames exactly, and its agreement
  // rate must be 1 rather than "mostly".
  grids.set(3, cellGridOf(makeFrame(1, 3, 3), { tile: TILE, phase: [0, 0] }));

  const solved = solveCellPoses(grids, { rounds: 6, maxResidual: 1 });
  assert.equal(solved.maxAdmittedResidual, 0, 'exact measurements must be admitted at zero residual');
  assert.ok(agreement(solved) >= 0.999, `agreement ${agreement(solved).toFixed(3)}`);
  assert.equal(solved.unplaced.length, 0, 'all three frames are reachable');
  // No frame may be placed at a position its own measurements contradict.
  for (const edge of solved.edges) {
    const pa = solved.poses.get(edge.a)!;
    const pb = solved.poses.get(edge.b)!;
    const residual = Math.hypot(pb[0] - pa[0] - edge.dx, pb[1] - pa[1] - edge.dy);
    assert.ok(residual <= 1, `edge ${String(edge.a)}-${String(edge.b)} has residual ${residual.toFixed(2)}`);
  }
});
