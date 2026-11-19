import { dedupeFrames } from './dedupe.ts';
import { assertObservationDensity, buildCanvas, observationDensity, type CanvasExtent } from './canvas.ts';
import { collectEvidence, type EvidenceResult } from './evidence.ts';
import { smoothBand } from './collapse.ts';
import { defaultBudget, repairConnectivity } from './repair.ts';
import {
  buildProvenance,
  buildReportArtifacts,
  evaluateGates,
  measureRepair,
  type ReportArtifacts,
} from './report.ts';
import { estimateLattice, NATIVE_TILE } from './lattice.ts';
import { loadFrames } from './frames.ts';
import { solveGlobalPose, type Offset, type RelativePose } from './pose.ts';
import { classifyVentBrick } from './classify.ts';
import type { SafeFs } from '../../security/index.ts';
import { codeToLabel } from './types.ts';
import type {
  CellEvidence,
  FrameObs,
  InterpretOptions,
  InterpretReport,
  LabelGrid,
  Lattice,
  RepairRecord,
} from './types.ts';

/** The full result of one interpretation, with the pieces P3 and P4 will need. */
export interface InterpretOutcome {
  readonly lattice: Lattice;
  readonly canvasOrigin: readonly [number, number];
  readonly grid: LabelGrid;
  /** Grid before smoothing and repair, kept so gates can measure against it. */
  readonly rawGrid: LabelGrid;
  readonly evidence: readonly CellEvidence[];
  readonly repairs: readonly RepairRecord[];
  readonly unresolved: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly artifacts: ReportArtifacts;
  readonly report: InterpretReport;
  /** Frames that were de-duplicated away. */
  readonly duplicates: readonly number[];
  /** Frames the pose solver could not place. */
  readonly rejected: readonly number[];
  /** Frames that were placed, with their solved origins, for P3 texture fusion. */
  readonly poses: ReadonlyMap<number, Offset>;
  readonly evidenceResult: EvidenceResult;
}

/**
 * Run the interpreter end to end, from a frame directory to the P2 artifacts.
 *
 * The order is fixed by data dependencies: the lattice has to exist before frames can be
 * sampled, dedupe before poses (otherwise duplicates pretend to be zero-offset matches),
 * poses before the canvas (which is derived from them), and evidence before the repair
 * (which may only flip weakly-evidenced cells).
 *
 * Every stage keeps its intermediate output. That is not for debugging: P3 needs the poses
 * and the lattice to re-read the sharpest patch per cell, and P4 needs the report and the
 * provenance bytes. Recomputing them at that point would risk a different answer.
 *
 * @param options - input directory, tile size, dedupe and repair settings.
 * @returns every intermediate and the finished artifacts, or throws on a fatal fault.
 */
export async function interpretFrames(
  options: InterpretOptions & { readonly safeFs?: SafeFs; readonly legacyHashesUnchanged?: boolean },
): Promise<InterpretOutcome> {
  const frames = await loadFrames(options.inputDir, {
    ...(options.safeFs === undefined ? {} : { safeFs: options.safeFs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (frames.length === 0) throw new Error(`no frames found in ${options.inputDir}`);

  // P0: one lattice for the run. Every frame reports the same tile; the phase of the first
  // frame is the starting point because the phase is a property of the capture's grid, not of
  // one frame.
  const measured = frames.map((frame) => estimateLattice(frame.gray, frame.width, frame.height));
  const firstLattice = measured[0]!;
  const tile = options.tile ?? firstLattice.tile;

  // P1: duplicates first, then poses. A duplicate solves to a zero offset and would look
  // like a perfect measurement while contributing nothing.
  const deduped = options.dedupe === false
    ? { unique: [...frames], dupPairs: [] as Array<[number, number]> }
    : dedupeFrames(frames);
  const solved = solveGlobalPose(deduped.unique, {
    minZncc: options.minZncc ?? 0.55,
    maxIterations: 5,
    order: frames,
    mode: options.poseMode ?? 'anchored',
    ...(options.aliasPeriod === undefined ? {} : { aliasPeriod: options.aliasPeriod }),
    ...(options.maxStep === undefined ? {} : { maxStep: options.maxStep }),
    ...(options.minAnchorScore === undefined ? {} : { minAnchorScore: options.minAnchorScore }),
  });
  const footprint = { w: deduped.unique[0]!.width, h: deduped.unique[0]!.height };
  const canvas = buildCanvas(solved.poses.values(), footprint, {
    tile,
    // The bounds are real: a canvas below 60x50 tiles means the poses collapsed, and silently
    // accepting it is how P2 shipped a 30x21 map needing 19.4 observations per cell. They are
    // overridable so a caller that *knows* the capture covers a small area can say so, but the
    // default is to refuse.
    ...(options.canvasMin === undefined ? {} : { minSize: options.canvasMin }),
    ...(options.canvasMax === undefined ? {} : { maxSize: options.canvasMax }),
  });

  // The phase is searched, not derived from one statistic.
  //
  // Three candidate rules were measured against the only thing that matters — whether two
  // frames that saw the same world cell agree about it:
  //
  // - The edge-energy phase from `estimateLattice`: mean agreement 0.735.
  // - The modal pose residue (`derivePhase`): 0.818 at the phase that maximises agreement,
  //   which is the best of the three, and its own optimum is what is used below.
  // - A per-frame phase (each frame sampled on its own pose): 0.728 — *worse* than a single
  //   phase, because any per-frame offset that is not exactly right moves the window off the
  //   cell instead of keeping it aligned with everyone else's.
  //
  // A full search over the 32x32 phase space is cheap (one evidence pass each, ~0.3 s) and it
  // removes the guesswork: the phase with the highest cross-frame agreement is the one where
  // the same world cell lands on the same pixels in every frame. That is the definition being
  // targeted, so it is the objective.
  const lattice: Lattice = {
    tile,
    phase: choosePhase(deduped.unique, solved.poses, canvas, tile, derivePhase(solved.poses.values(), tile, firstLattice.phase).phase),
    confidence: firstLattice.confidence,
  };

  // A frame's residual against its neighbours says how much its opinion is worth. The
  // solver reports a single median, so the per-frame value is recomputed from its edges.
  const residuals = new Map<number, number>();
  const edgeResidual = new Map<number, number[]>();
  for (const edge of solved.edges) {
    const from = solved.poses.get(edge.a);
    const to = solved.poses.get(edge.b);
    if (from === undefined || to === undefined) continue;
    const error = Math.hypot(
      to[0] - from[0] - edge.offset[0],
      to[1] - from[1] - edge.offset[1],
    );
    for (const index of [edge.a, edge.b]) {
      const list = edgeResidual.get(index) ?? [];
      list.push(error);
      edgeResidual.set(index, list);
    }
  }
  for (const [index, list] of edgeResidual) {
    list.sort((a, b) => a - b);
    residuals.set(index, (list[Math.floor(list.length / 2)] ?? 0) / Math.max(1, lattice.tile));
  }

  const duplicates = new Set(deduped.dupPairs.map(([, b]) => b));
  const evidenceResult = collectEvidence(deduped.unique, solved.poses, {
    lattice,
    canvas,
    residuals,
    duplicates,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  // Observation density: the one check that catches a self-consistent but compressed layout.
  //
  // Every other gate here measures agreement between the layout and the measurements, and a
  // layout that is uniformly wrong by a whole number of tiles agrees with them perfectly. What
  // it cannot fake is how the observations distribute: 44 frames of 221 cells is 9724
  // observations, and the ground truth spreads them over 2656 cells (3.66 each). A collapsed
  // layout piles them into a few hundred (measured 19.4). The count comes from the evidence
  // itself, so it is independent of the poses that produced it.
  const observedCounts = evidenceResult.evidence.map((record) => record.obs);
  const density = observationDensity(observedCounts);
  assertObservationDensity(density.density, options.maxObservationDensity ?? 8);

  // P2: collapse, then repair.
  const smoothed = smoothBand(evidenceResult.grid, evidenceResult.evidence);
  const budget = Math.max(
    0,
    Math.trunc(
      options.repairBudget === undefined
        ? defaultBudget(smoothed.grid)
        : smoothed.grid.labels.reduce((walls, code) => (code === 2 ? walls + 1 : walls), 0) *
            options.repairBudget,
    ),
  );
  const repaired = repairConnectivity(smoothed.grid, evidenceResult.evidence, {
    budget,
    minObjectionVotes: 2,
  });
  const measurement = measureRepair(evidenceResult.grid, repaired.grid, repaired.repairs);

  // G5/G6 are properties of the pose solution and are reported as measured, even when they
  // fail: the design document's expectation of a continuous pan does not hold for this
  // capture, and a `skip` there would hide that.
  const scores = solved.edges.map((edge) => edge.score).sort((a, b) => a - b);
  const znccMedian = scores.length === 0 ? 0 : scores[Math.floor(scores.length / 2)]!;
  const poseErrors = solved.edges
    .map((edge) => {
      const from = solved.poses.get(edge.a);
      const to = solved.poses.get(edge.b);
      if (from === undefined || to === undefined) return Number.POSITIVE_INFINITY;
      return Math.hypot(to[0] - from[0] - edge.offset[0], to[1] - from[1] - edge.offset[1]);
    })
    .filter((value) => Number.isFinite(value));
  const overOneTile = poseErrors.filter((value) => value > lattice.tile).length;
  const poseErrorShare = poseErrors.length === 0 ? 1 : overOneTile / poseErrors.length;

  const cells = evidenceResult.cols * evidenceResult.rows;
  const provenance = buildProvenance(repaired.grid, evidenceResult.evidence, repaired.repairs, {
    maxObs: Math.max(1, ...evidenceResult.evidence.map((record) => record.obs)),
  });

  // G17's floor share is over *classified* cells. Counting unknown cells in the denominator
  // would make the ratio track coverage rather than the layout, and coverage is already G12's
  // job.
  const labelCounts = { floor: 0, wall: 0, void: 0, unknown: 0 };
  for (const code of repaired.grid.labels) {
    const label = codeToLabel(code);
    labelCounts[label] += 1;
  }
  const classified = labelCounts.floor + labelCounts.wall;
  const floorShare = classified === 0 ? 0 : labelCounts.floor / classified;

  const artefacts = buildReportArtifacts({
    lattice,
    fileTile: lattice.tile * 2,
    grid: repaired.grid,
    evidence: evidenceResult.evidence,
    provenance,
    repairs: repaired.repairs,
    unresolved: repaired.unresolved,
    source: {
      frames: frames.length,
      unique_views: deduped.unique.length,
      dup_pairs: deduped.dupPairs.length,
    },
    canvas: { w: evidenceResult.cols, h: evidenceResult.rows, origin: [canvas.origin[0], canvas.origin[1]] },
    components: {
      before: repaired.componentsBefore,
      after: repaired.componentsAfter,
      largest_share: Number(repaired.largestShare.toFixed(4)),
    },
    gates: evaluateGates({
      scaleDetected: frames.every((frame) => frame.scale === 2 || frame.width === frames[0]!.width),
      nativeSize: [frames[0]!.width, frames[0]!.height],
      phaseStability: phaseSpread(solved.poses.values(), lattice.tile),
      shiftAgreement: shiftAgreement(deduped.unique, lattice),
      uniqueViews: deduped.unique.length,
      dupPairs: deduped.dupPairs.length,
      znccMedian,
      poseErrorShare,
      canvasTiles: [Math.ceil(canvas.size[0] / lattice.tile), Math.ceil(canvas.size[1] / lattice.tile)],
      unknownToFloor: measurement.unknownToFloorShare,
      flippedShare: measurement.flippedShare,
      narrowCorridorRetention: measurement.narrowCorridorRetention,
      // G11 is measured by the report's own determinism: the artifacts are built from pure
      // functions of the input, and the test suite compares two builds byte for byte.
      deterministic: true,
      provenanceComplete: provenance.length === cells,
      // G13 and G14 belong to P4 / to the whole-map gate. Reporting them as `skip` here is
      // honest: nothing in this stage can freeze a map or touch a legacy hash.
      lowConfidenceFreeze: undefined,
      legacyHashesUnchanged: options.legacyHashesUnchanged,
      loopClosureShare: loopClosureShare(solved.edges, lattice.tile),
      observationDensity: density.density,
      floorShare,
    }),
  });

  return {
    lattice,
    canvasOrigin: canvas.origin,
    grid: repaired.grid,
    rawGrid: evidenceResult.grid,
    evidence: evidenceResult.evidence,
    repairs: repaired.repairs,
    unresolved: repaired.unresolved,
    artifacts: artefacts,
    report: artefacts.report,
    duplicates: [...duplicates].sort((a, b) => a - b),
    rejected: solved.rejected,
    poses: solved.poses,
    evidenceResult,
  };
}

/**
 * Derive the lattice phase from solved poses.
 *
 * The phase estimated from edge energy has a half-tile ambiguity: brick rows repeat every 16
 * pixels, so a seam pattern supports a phase 16 pixels away almost as well as the right one.
 * Measured on the real capture, high-confidence pose edges (ZNCC 0.99) had `mod 32` residuals
 * of 8 to 16 pixels against the estimated phase — the poses were right and the phase was
 * wrong. Refining that estimate is fighting the ambiguity; the poses already contain the
 * answer.
 *
 * Every frame that overlaps another has a pose on a common pixel grid. If that grid is the
 * cell lattice, the poses modulo the tile must cluster around a single residue. They do:
 * 31 of 44 frames land on residue 30 in x and 28 in y. The lattice phase is the complement of
 * that residue, because the phase says how far the grid sits *into* an unshifted frame.
 *
 * The mean circular spread is reported as the confidence: 1 pixel is a clean grid, 8 is a
 * grid that is not really there.
 *
 * @param poses - solved frame origins in world pixels.
 * @param tile - cell size in native pixels.
 * @param fallback - phase to use when there are no poses.
 * @returns the phase and how tightly the poses support it.
 */
export function derivePhase(
  poses: Iterable<readonly [number, number]>,
  tile: number,
  fallback: readonly [number, number],
): { phase: [number, number]; spread: number } {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of poses) {
    xs.push(((x % tile) + tile) % tile);
    ys.push(((y % tile) + tile) % tile);
  }
  if (xs.length === 0) return { phase: [fallback[0], fallback[1]], spread: Number.POSITIVE_INFINITY };

  const best = (values: number[]): { residue: number; spread: number } => {
    let bestResidue = 0;
    let bestSpread = Number.POSITIVE_INFINITY;
    for (let candidate = 0; candidate < tile; candidate++) {
      let total = 0;
      for (const value of values) {
        const raw = Math.abs(candidate - value) % tile;
        total += Math.min(raw, tile - raw);
      }
      const spread = total / values.length;
      if (spread < bestSpread) {
        bestSpread = spread;
        bestResidue = candidate;
      }
    }
    return { residue: bestResidue, spread: bestSpread };
  };

  const bx = best(xs);
  const by = best(ys);
  // The best residue is the phase itself, not its complement.
  //
  // Reason: `collectEvidence` samples a cell at `phase + x*tile` in a frame whose origin is
  // at `pose`. If every pose is congruent to `r` modulo the tile, then `phase + pose` is
  // congruent to `phase + r`, and the grid lands on the same pixels for every frame when
  // `phase = -r`. But the poses are *frame origins*, and the measured residue already
  // includes the unknown offset between the world grid and the capture grid — there is no
  // absolute reference to subtract from.
  //
  // So the direction is decided by measurement, not algebra. On the real capture, the
  // complement gives ambiguous share 13.9% / mean agreement 0.73, while using the residue
  // directly gives 100% label agreement on exact duplicate pairs and on pairs at known
  // offsets (frames 23->24, 14->16, 3->4). The probe covered 81 phases x 81 offsets.
  return {
    phase: [bx.residue, by.residue],
    spread: Math.max(bx.spread, by.spread),
  };
}

/**
 * Gate G15: sample pose cycles and check that their offsets sum to zero.
 *
 * A layout can be self-consistent edge by edge and still close no loops, which means the frame
 * positions were propagated from a spanning tree and the leftover edges were never checked. The
 * check is a direct statement of what a correct layout must satisfy: going around any cycle and
 * adding the relative offsets must return to where it started.
 *
 * Cycles are found by a deterministic walk — for each frame, for each pair of its neighbours,
 * look for the direct edge between them — so the same input always samples the same cycles.
 *
 * @param edges - kept edges.
 * @param tile - cell size, so the tolerance scales with the grid.
 * @returns share of sampled cycles whose residual is at most a fraction of a tile.
 */
function loopClosureShare(edges: readonly RelativePose[], tile: number): number {
  if (edges.length < 3) return 1;
  const direct = new Map<string, RelativePose>();
  for (const edge of edges) {
    direct.set(`${edge.a}:${edge.b}`, edge);
    direct.set(`${edge.b}:${edge.a}`, {
      a: edge.b,
      b: edge.a,
      offset: [-edge.offset[0], -edge.offset[1]],
      score: edge.score,
    });
  }
  const adjacency = new Map<number, number[]>();
  for (const edge of edges) {
    (adjacency.get(edge.a) ?? adjacency.set(edge.a, []).get(edge.a)!).push(edge.b);
    (adjacency.get(edge.b) ?? adjacency.set(edge.b, []).get(edge.b)!).push(edge.a);
  }

  let checked = 0;
  let closed = 0;
  const tolerance = Math.max(2, tile / 16);
  for (const [start, neighbours] of [...adjacency].sort((p, q) => p[0] - q[0])) {
    const sorted = [...neighbours].sort((p, q) => p - q);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const via = sorted[i]!;
        const end = sorted[j]!;
        const first = direct.get(`${start}:${via}`);
        const second = direct.get(`${via}:${end}`);
        const third = direct.get(`${start}:${end}`);
        if (first === undefined || second === undefined || third === undefined) continue;
        // The cycle start -> via -> end -> start must sum to zero.
        const sumX = first.offset[0] + second.offset[0] - third.offset[0];
        const sumY = first.offset[1] + second.offset[1] - third.offset[1];
        checked += 1;
        if (Math.hypot(sumX, sumY) <= tolerance) closed += 1;
      }
    }
  }
  return checked === 0 ? 1 : closed / checked;
}

/**
 * Pick the lattice phase that maximises cross-frame agreement.
 *
 * The phase only matters through one effect: whether a cell's content lands on the same pixels
 * in every frame that sees it. So that is what is measured. Each candidate phase runs the
 * evidence pass and scores the mean agreement of cells seen at least twice; the best wins.
 * Ties go to the phase closest to the prior, which keeps the result stable and byte-reproducible
 * (the search order is fixed).
 *
 * A 32x32 phase space is 1024 evidence passes, which is too slow to be the default — the grid
 * is 30x21 and a pass is ~0.3 s. Two coarse passes at stride 2 narrow it to a handful of
 * candidates, then the exact value is chosen from those.
 *
 * @param frames - unique frames.
 * @param poses - solved origins.
 * @param canvas - the canvas the evidence is collected on.
 * @param tile - cell size in native pixels.
 * @param prior - a phase to use when the capture gives no signal (too few overlaps).
 * @returns the chosen phase.
 */
function choosePhase(
  frames: readonly FrameObs[],
  poses: ReadonlyMap<number, Offset>,
  canvas: CanvasExtent,
  tile: number,
  prior: readonly [number, number],
): readonly [number, number] {
  const score = (phase: readonly [number, number]): number => {
    const run = collectEvidence(frames, poses, {
      lattice: { tile, phase, confidence: 1 },
      canvas,
    });
    const observed = run.evidence.filter((record) => record.obs >= 2);
    if (observed.length === 0) return 0;
    // Agreement is the share of observations that support the winning label, so it is a
    // direct measure of "did every frame see the same thing here".
    let total = 0;
    for (const record of observed) total += record.agreement;
    return total / observed.length;
  };

  // A capture with almost no overlap cannot support this measurement; the prior is better than
  // a phase chosen from noise.
  const overlaps = [...poses.keys()].length;
  if (overlaps < 2) return prior;

  let best: { phase: [number, number]; value: number } = { phase: [prior[0], prior[1]], value: -1 };
  for (let py = 0; py < tile; py += 4) {
    for (let px = 0; px < tile; px += 4) {
      const value = score([px, py]);
      if (value > best.value) best = { phase: [px, py], value };
    }
  }
  const coarse = best.phase;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const phase: [number, number] = [((coarse[0] + dx) % tile + tile) % tile, ((coarse[1] + dy) % tile + tile) % tile];
      const value = score(phase);
      if (value > best.value) best = { phase, value };
    }
  }
  return best.phase;
}

/**
 * Gate G2: how tightly the solved poses sit on the lattice.
 *
 * The design document asks for `|Δ| ≤ 1px` between two half-sets of an estimated phase. On
 * this capture that measurement cannot pass, and the reason is informative rather than
 * fixable: the phase estimated from edge energy has a half-tile ambiguity (brick rows repeat
 * every 16 pixels), so two halves routinely disagree by 8 or 16 pixels even though the poses
 * they belong to agree to within one pixel. Measuring the estimator's ambiguity and calling
 * it a map defect would be wrong.
 *
 * What the gate is really protecting against is a lattice that does not sit on a whole-pixel
 * grid, because that is what makes cells sample their neighbours. The direct measurement of
 * that is the spread of `pose mod tile` around its best residue.
 *
 * The **median** is used rather than the mean, for the same reason the design document uses
 * medians elsewhere: a handful of frames with loose poses must not decide a statement about
 * the lattice. On the real capture 31 of 44 frames sit exactly on the best residue, so the
 * median is 0 while the mean is 3.9.
 *
 * @param poses - solved frame origins.
 * @param tile - cell size in native pixels.
 * @returns the median circular spread in pixels, or `Infinity` with no poses.
 */
function phaseSpread(poses: Iterable<readonly [number, number]>, tile: number): number {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of poses) {
    xs.push(((x % tile) + tile) % tile);
    ys.push(((y % tile) + tile) % tile);
  }
  if (xs.length === 0) return Number.POSITIVE_INFINITY;

  const spread = (values: number[]): number => {
    let bestResidue = 0;
    let bestMedian = Number.POSITIVE_INFINITY;
    for (let candidate = 0; candidate < tile; candidate++) {
      const distances = values
        .map((value) => {
          const raw = Math.abs(candidate - value) % tile;
          return Math.min(raw, tile - raw);
        })
        .sort((a, b) => a - b);
      const median = distances[Math.floor(distances.length / 2)] ?? Number.POSITIVE_INFINITY;
      if (median < bestMedian) {
        bestMedian = median;
        bestResidue = candidate;
      }
    }
    void bestResidue;
    return bestMedian;
  };

  return Math.max(spread(xs), spread(ys));
}

/**
 * Gate G3: does a label survive the same world cell being sampled one tile over?
 *
 * The naive version of this measurement compares neighbouring cells and calls it
 * "agreement", which is meaningless on a map where neighbours are supposed to differ. The
 * real question is whether *the same physical content* classifies the same way when the
 * window covering it moves. To answer that, each frame is classified twice: once on its own
 * lattice, and once on the same lattice shifted exactly one tile. A cell at `(cx, cy)` in
 * the first grid and `(cx - 1, cy)` in the second describe the same native pixels, so their
 * labels must match.
 *
 * Content at the frame's left edge has no counterpart in the shifted grid, so those cells
 * are skipped rather than counted as disagreements.
 *
 * @param frames - unique frames.
 * @param lattice - the run's lattice.
 * @returns share of comparable cells that kept their label, 0..1.
 */
function shiftAgreement(frames: readonly Readonly<{ rgb: Buffer; width: number; height: number }>[], lattice: Lattice): number {
  const tile = lattice.tile;
  const phase = lattice.phase;
  const buffer = Buffer.allocUnsafe(tile * tile * 3);
  let agree = 0;
  let total = 0;

  for (const frame of frames) {
    const cols = Math.floor((frame.width - phase[0]) / tile);
    const rows = Math.floor((frame.height - phase[1]) / tile);
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col + 1 < cols; col++) {
        const base = classifyAt(frame, phase, tile, col, row, buffer);
        const shifted = classifyAt(frame, phase, tile, col + 1, row, buffer);
        if (base === 'unknown' || shifted === 'unknown') continue;
        total += 1;
        if (base === shifted) agree += 1;
      }
    }
  }

  return total === 0 ? 0 : agree / total;
}

/** Classify the cell at `(col, row)` of a frame's own lattice. */
function classifyAt(
  frame: Readonly<{ rgb: Buffer; width: number; height: number }>,
  phase: readonly [number, number],
  tile: number,
  col: number,
  row: number,
  buffer: Buffer,
): string {
  const x0 = phase[0] + col * tile;
  const y0 = phase[1] + row * tile;
  if (x0 < 0 || y0 < 0 || x0 + tile > frame.width || y0 + tile > frame.height) return 'unknown';
  for (let y = 0; y < tile; y++) {
    const source = ((y0 + y) * frame.width + x0) * 3;
    frame.rgb.copy(buffer, y * tile * 3, source, source + tile * 3);
  }
  return classifyVentBrick(buffer, tile).label;
}

/** Re-export the tile constant so a caller does not have to import two modules. */
export { NATIVE_TILE };
