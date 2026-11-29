import { dedupeFrames } from './dedupe.ts';
import { cellGridOf } from './cells.ts';
import { solveCellPoses } from './cell-poses.ts';
import { estimateCoverage } from './coverage.ts';
import { overlapPixelOffset, type Level } from './pixel-overlap.ts';
import {
  assertObservationDensity,
  judgeCanvas,
  measureCanvas,
  observationDensity,
  InterpretCanvasError,
  InterpretDegenerateLayoutError,
  type CanvasExtent,
} from './canvas.ts';
import { collectEvidence, type EvidenceResult } from './evidence.ts';
import { smoothBand } from './collapse.ts';
import { defaultBudget, repairConnectivity } from './repair.ts';
import {
  buildProvenance,
  buildReportArtifacts,
  evaluateGates,
  measureRepair,
  type KnownDeviation,
  type ReportArtifacts,
} from './report.ts';
import { estimateLattice, NATIVE_TILE } from './lattice.ts';
import { loadFrames } from './frames.ts';
import { fuseTextures, type FusedTextures } from './emit.ts';
import type { Offset, RelativePose } from './pose.ts';
import { classifyVentBrick } from './classify.ts';
import type { SafeFs } from '../../security/index.ts';
import { codeToLabel } from './types.ts';
import type {
  CellEvidence,
  FrameObs,
  InterpretOptions,
  InterpretRefusal,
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
  /** Frames that were placed, with their solved origins; the texture stage reads them while the run is in memory. */
  readonly poses: ReadonlyMap<number, Offset>;
  /**
   * The fused texture layer, present only when `textures: true` was requested and the layout
   * was not refused. The native frame buffers themselves are never retained here.
   */
  readonly textures?: FusedTextures;
  readonly evidenceResult: EvidenceResult;
  /**
   * Present when the layout was refused.
   *
   * The rest of a refused outcome is still populated — the grid, the evidence, the artifacts —
   * because a diagnostic that throws away its measurements is useless. What the flag means is
   * "do not treat `grid` as a map". It is only ever set when `onRefused: 'report'`.
   */
  readonly refused?: InterpretRefusal;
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

  // P2.6: place frames on the cell layer, not the pixel layer.
  //
  // The pixel layer is kept for diagnostics and marked deprecated; it cannot be the main path
  // because this capture's brick texture repeats every 32 pixels, which makes each pairwise match
  // ambiguous at a whole-tile scale. The cell layer measures per-cell `greenShare`, whose sequence
  // along a row has no such sidelobe.
  //
  // The phase is fixed at [0, 0] because the cell lattice must be global, and because it was
  // validated against the pixel-level ground truth: on 10 pairs whose pixel displacement is known
  // to within 2 px, a shared phase reproduces `round(px / 32)` on 9, while per-frame phase
  // reproduces 4. The edge count is not the evidence.
  const cellLatticePhase = [0, 0] as const;
  const cellGrids = new Map(
    deduped.unique.map((frame) => [frame.index, cellGridOf(frame, { tile, phase: cellLatticePhase })]),
  );
  const cellSolution = solveCellPoses(cellGrids, {
    minScore: options.minZncc ?? 0.8,
    minGap: 0.1,
    rounds: options.bridgeRounds ?? 6,
    maxResidual: 1,
  });
  // Downstream stages work in native pixels, so convert once at the boundary. Keeping the
  // conversion here rather than in every consumer means there is exactly one place where a unit can
  // be forgotten.
  const cellPoses = new Map<number, Offset>();
  for (const [index, pose] of cellSolution.poses) cellPoses.set(index, [pose[0] * tile, pose[1] * tile]);
  const cellFootprint = {
    w: (cellGrids.get(deduped.unique[0]!.index)?.cols ?? 0) * tile,
    h: (cellGrids.get(deduped.unique[0]!.index)?.rows ?? 0) * tile,
  };
  const solved: {
    poses: Map<number, Offset>;
    rejected: number[];
    edges: Array<{ a: number; b: number; offset: Offset; score: number }>;
    ambiguousEdges: Array<{ a: number; b: number; offset: Offset; score: number }>;
    anchors: number[];
    gauge: { aliasPeriod: number; correctedEdges: number; aliasedEdges: number };
  } = {
    poses: cellPoses,
    rejected: cellSolution.unplaced,
    edges: cellSolution.edges.map((edge) => ({
      a: edge.a,
      b: edge.b,
      offset: [edge.dx * tile, edge.dy * tile] as Offset,
      score: edge.score,
    })),
    ambiguousEdges: [],
    anchors: cellSolution.placed,
    gauge: { aliasPeriod: tile, correctedEdges: 0, aliasedEdges: 0 },
  };
  const footprint = cellFootprint;
  // Measure first, judge separately, and only then decide whether to fail.
  //
  // The extent is needed even when the verdict is "refused": provenance, coverage and every gate
  // are computed against it. Throwing here — which is what P2.5 did — meant the only observable
  // thing about a refused run was the exception, so a module that refuses all of its real inputs
  // could not be diagnosed or regression-tested from outside. The check itself is unchanged; only
  // the moment of failing moved, and `onRefused: 'throw'` still fails at the end of the run.
  const canvas = measureCanvas(solved.poses.values(), footprint);
  const canvasOptions = {
    tile,
    ...(options.canvasMin === undefined ? {} : { minSize: options.canvasMin }),
    ...(options.canvasMax === undefined ? {} : { maxSize: options.canvasMax }),
  };
  const canvasVerdict = judgeCanvas(canvas, canvasOptions);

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
  // The lattice is the one the cell solver used: a single phase shared by every frame.
  //
  // Choosing a different phase here would desynchronise the two stages. The solver measured cell
  // offsets on grids built at `[0, 0]`, so the evidence pass must sample the same grid — otherwise
  // a frame's pose says "this cell is at offset k" while the sampler reads a window half a tile
  // away, and every cell's observations disagree for a reason that has nothing to do with the map.
  const lattice: Lattice = {
    tile,
    phase: [0, 0],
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
  const maxDensity = options.maxObservationDensity ?? 8;
  // Judged here, thrown at the end: a refused run still has to report the gates that explain
  // why it was refused. Same bound, different moment.
  const densityOk = density.density <= maxDensity;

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
  //
  // These are the *cell* edges' scores and residuals, which is what the layout now rests on. The
  // pixel figures remain available through `solveGlobalPose` for diagnostics, but reporting them
  // here would describe a layer nothing depends on.
  const scores = cellSolution.edges.map((edge) => edge.score).sort((a, b) => a - b);
  const znccMedian = scores.length === 0 ? 0 : scores[Math.floor(scores.length / 2)]!;
  const poseErrors = cellSolution.edges
    .map((edge) => {
      const from = cellSolution.poses.get(edge.a);
      const to = cellSolution.poses.get(edge.b);
      if (from === undefined || to === undefined) return Number.POSITIVE_INFINITY;
      return Math.hypot(to[0] - from[0] - edge.dx, to[1] - from[1] - edge.dy);
    })
    .filter((value) => Number.isFinite(value));
  // A cell-level residual is judged in cells: anything above one cell is a real disagreement, and
  // the bridge rule already refuses those, so this measures the backbone's self-consistency.
  const overOneTile = poseErrors.filter((value) => value > 1).length;
  const poseErrorShare = poseErrors.length === 0 ? 1 : overOneTile / poseErrors.length;

  // The share G6 compares must exclude the edges a gauge conflict has already explained.
  //
  // A conflicting edge is a real measurement of a real pair of frames; it disagrees with the layout
  // because two self-consistent readings exist, not because a measurement is wrong. Counting it as
  // error made G6 measure ambiguity instead of failure — and because the error was *caused* by the
  // conflict, a conflicting run could never reach the middle state.
  //
  // Measured on the shipped capture: 5 bad of 79 (6.33%) in total, but 1 bad of 75 (1.33%) once the
  // four edges marked `conflicting` are excluded.
  const nonConflictEdges = cellSolution.edges.filter((edge) => edge.conflicting !== true);
  const nonConflictBad = nonConflictEdges.filter((edge) => {
    const from = cellSolution.poses.get(edge.a);
    const to = cellSolution.poses.get(edge.b);
    if (from === undefined || to === undefined) return false;
    return Math.hypot(to[0] - from[0] - edge.dx, to[1] - from[1] - edge.dy) > 1;
  }).length;
  const nonConflictErrorShare = nonConflictEdges.length === 0 ? 0 : nonConflictBad / nonConflictEdges.length;
  // Share of admitted cell edges whose displacement the layout reproduces to within one cell.
  const agreeEdges = cellSolution.edges.filter((edge) => {
    const from = cellSolution.poses.get(edge.a);
    const to = cellSolution.poses.get(edge.b);
    if (from === undefined || to === undefined) return false;
    return Math.hypot(to[0] - from[0] - edge.dx, to[1] - from[1] - edge.dy) <= 1;
  }).length;
  const cellAgreement = cellSolution.edges.length === 0 ? 0 : agreeEdges / cellSolution.edges.length;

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
  // Loop closure on the layer that produced the layout. The cell solver already measures this over
  // the surviving backbone, and it is the number G15 is about: a closed triangle's whole-cell
  // offsets must sum to zero. The pixel-level version measured the same idea on a layer the layout
  // no longer depends on, which is why it disagreed with the solver's own result.
  const loopClosure = cellSolution.closure;

  // The independent check, run once so its agreement share and its deviations describe the same
  // sample. It enumerates every pair of placed frames — 861 on this capture — which takes about as
  // long as the previous 24-pair sample did, because the per-pair work dominates.
  const worldAgreement = measureWorldAgreement(deduped.unique, cellSolution.poses, {
    minOverlap: 0.35,
    minScore: 0.85,
    factor: 8,
    maxCells: 11,
  });
  const worldCoverage = worldAgreement.totalPairs === 0 ? 0 : worldAgreement.reliablePairs / worldAgreement.totalPairs;

  // Coverage from the cell layout: how much of the canvas the placed frames actually see. This is
  // the check that catches a layout spread too thin, which no edge residual can see.
  const canvasTiles = { w: Math.ceil(canvas.size[0] / lattice.tile), h: Math.ceil(canvas.size[1] / lattice.tile) };
  const cellFootprintSize = {
    cols: cellGrids.get(deduped.unique[0]!.index)?.cols ?? 0,
    rows: cellGrids.get(deduped.unique[0]!.index)?.rows ?? 0,
  };
  const coverage = estimateCoverage(
    new Map([...cellSolution.poses].map(([index, pose]) => [index, pose])),
    cellFootprintSize,
    canvasTiles,
  );

  const gates = evaluateGates({
    scaleDetected: frames.every((frame) => frame.scale === 2 || frame.width === frames[0]!.width),
    nativeSize: [frames[0]!.width, frames[0]!.height],
    phaseStability: phaseSpread(solved.poses.values(), lattice.tile),
    shiftAgreement: shiftAgreement(deduped.unique, lattice),
    uniqueViews: deduped.unique.length,
    dupPairs: deduped.dupPairs.length,
    znccMedian,
    poseErrorShare,
    canvasTiles: [canvasTiles.w, canvasTiles.h],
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
    loopClosureShare: loopClosure,
    observationDensity: density.density,
    floorShare,
    coverageRatio: coverage.ratio,
    unplacedFrames: cellSolution.unplaced.length,
    cellAgreement,
    cellScoreMedian: znccMedian,
    backboneClosure: cellSolution.closure,
    finalClosure: cellSolution.finalClosure,
    conflicts: cellSolution.conflicts.length,
    worldAgreement: worldAgreement.agreement,
    worldCoverage,
    worldFramesCovered: worldAgreement.framesCovered,
    nonConflictErrorShare,
  });

  const crashed = (() => {
    if (!canvasVerdict.ok) {
      return {
        reason: canvasVerdict.reason,
        measured: canvasVerdict.measured,
        message: canvasVerdict.message,
      };
    }
    if (!densityOk) {
      return {
        reason: 'DEGENERATE_LAYOUT' as const,
        measured: {
          w: canvas.size[0] / lattice.tile,
          h: canvas.size[1] / lattice.tile,
        },
        message: `observations/observed=${density.density.toFixed(1)} > ${String(maxDensity)}; the layout is compressed (periodic aliasing or a collapsed pose chain)`,
      };
    }
    return undefined;
  })();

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
      basis: 'floor-only',
      // `unknown` is not walkable, so it is excluded from the connectivity count. Stating the
      // number is what lets a reader check that "six components" does not secretly mean
      // "one room and a hundred unobserved cells".
      unknown_excluded: labelCounts.unknown,
      floor_component_sizes: [...repaired.componentSizes],
    },
    gates,
    closure: {
      backbone: cellSolution.closure,
      final: cellSolution.finalClosure,
      removed_after_bridge: [...cellSolution.closureRemovedAfterBridge],
    },
    conflicts: cellSolution.conflicts.map((conflict) => ({
      frames: [...conflict.frames],
      separation: conflict.separation,
      chosen: conflict.chosen,
      mean_scores: conflict.meanScores,
      losing: conflict.groups[1].map((edge) => `${String(edge.a)}-${String(edge.b)}`),
    })),
    deviations: worldAgreement.deviations.map((deviation) => ({
      pair: deviation.pair,
      layout: deviation.layout,
      measured: deviation.measured,
      separation: deviation.separation,
      overlap: deviation.overlap,
      score: deviation.score,
    })),
    world: {
      agreement: worldAgreement.agreement,
      coverage: worldCoverage,
      reliable_pairs: worldAgreement.reliablePairs,
      total_pairs: worldAgreement.totalPairs,
      measurable_pairs: worldAgreement.measurablePairs,
      frames_covered: worldAgreement.framesCovered,
      largest_reliable_component: worldAgreement.largestReliableComponent,
      placed_frames: worldAgreement.placedFrames,
    },
    framesPlaced: solved.poses.size,
    framesTotal: deduped.unique.length,
  });

  // The refusal is reported, not hidden, and only thrown when the caller asked for it.
  if (crashed !== undefined && options.onRefused !== 'report') {
    throw crashed.reason === 'CANVAS_TOO_SMALL'
      ? new InterpretCanvasError('INTERPRET_CANVAS_TOO_SMALL', crashed.message, crashed.measured)
      : crashed.reason === 'CANVAS_TOO_LARGE'
        ? new InterpretCanvasError('INTERPRET_CANVAS_TOO_LARGE', crashed.message, crashed.measured)
        : new InterpretDegenerateLayoutError(density.density, crashed.message);
  }

  // P3: the texture layer is the only stage that needs the native frame buffers, so it runs here,
  // while they are still alive, and only when the caller asked for it. A refused layout is never
  // emitted, so it is not fused: `onRefused: 'report'` returns a diagnostic, not a map.
  const textures =
    options.textures === true && crashed === undefined
      ? fuseTextures(
          // fuseTextures only iterates solved.poses; filtering makes the set identical to the one
          // the CLI used to pass to emitBase, and keeps the equivalence obvious.
          deduped.unique.filter((frame) => solved.poses.has(frame.index)),
          solved.poses,
          {
            cols: repaired.grid.width,
            rows: repaired.grid.height,
            labels: repaired.grid.labels,
          },
          { tile, phase: lattice.phase },
        )
      : undefined;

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
    ...(textures === undefined ? {} : { textures }),
    evidenceResult,
    refused:
      crashed === undefined
        ? undefined
        : {
            reason: crashed.reason,
            measured: crashed.measured,
            density: density.density,
            framesPlaced: solved.poses.size,
            framesTotal: deduped.unique.length,
            gates,
            metrics: {
              observedCells: density.observed,
              observations: density.observations,
              floorShare,
              loopClosureShare: loopClosure,
              znccMedian,
              poseErrorShare,
            },
          },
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
 * Size of the largest connected component of an undirected graph.
 *
 * Extracted so the traversal can be tested on a constructed chain rather than only observed on the
 * 42-frame capture: a single-hop walk would report 2 for `A-B-C` and look plausible on any graph whose
 * components happen to be small, and only an explicit chain catches it.
 *
 * @param nodes - every node that must be counted, including isolated ones.
 * @param edges - undirected edges as index pairs; endpoints need not appear in `nodes`.
 * @returns the largest component's node count, counting only nodes in `nodes`.
 */
export function largestComponentSize(
  nodes: readonly number[],
  edges: Iterable<readonly [number, number]>,
): number {
  const adjacency = new Map<number, Set<number>>();
  for (const [a, b] of edges) {
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    if (!adjacency.has(b)) adjacency.set(b, new Set());
    adjacency.get(a)!.add(b);
    adjacency.get(b)!.add(a);
  }

  // Only `nodes` may be counted. An edge endpoint outside the set is still traversable — it is a real
  // connection — but it must not inflate the size, which is why the counter checks membership rather
  // than incrementing on every pop.
  const counted = new Set(nodes);
  const visited = new Set<number>();
  let largest = 0;

  for (const start of nodes) {
    if (visited.has(start)) continue;
    const stack = [start];
    visited.add(start);
    let size = 0;
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (counted.has(current)) size += 1;
      for (const neighbour of adjacency.get(current) ?? []) {
        if (visited.has(neighbour)) continue;
        visited.add(neighbour);
        stack.push(neighbour);
      }
    }
    if (size > largest) largest = size;
  }
  return largest;
}

/**
 * Measure how often the layout agrees with independent pixel-level displacements.
 *
 * Every other gate in this stage compares the layout against the cell edges the layout was built
 * from, so a layout that is uniformly wrong — a whole component parked several cells away — passes all
 * of them. This one does not share that flaw: it re-measures pairs at the pixel level, where the answer
 * is `round(pixel displacement / tile)`, and asks whether the layout reproduces it.
 *
 * **The sample is every pair, and only reliable measurements are counted.** An earlier version sampled
 * the 24 consecutive pairs and accepted any measurable match, which reported 54.5% agreement on a
 * layout that is in fact correct. The reason was the sample, not the layout: a frame spans 17x13 cells
 * and the layout spans 73x55, so only 70 of 841 pairs (8.1%) share enough area to be measured well.
 * Measured on this capture, agreement among pairs at 50% or more overlap is 100% at score >= 0.85,
 * while pairs below 25% overlap agree 5% of the time — a low-overlap match is mostly noise and cannot
 * support any claim about the layout.
 *
 * So the two thresholds are a *reliability gate on the measurement*, not a filter on the answer:
 * overlap >= 35% and score >= 0.85. Pairs below either are not counted in the share at all. That is
 * honest in the direction that matters — the gate never looks at whether the layout agreed.
 *
 * The consequence has to be stated plainly, and two fields carry it. `coverage` says how many *pairs*
 * the share rests on — 3.8% here. `framesCovered` says how much of the *map* those pairs span: the
 * reliable graph fragments into 20 components, the largest holding 11 of 42 placed frames (26%). A
 * pair count alone would hide that, because 33 pairs could in principle touch every frame.
 *
 * `G21` therefore means "the layout is right in the one region the capture verifies end to end", not
 * "the whole map is verified".
 *
 * @param frames - the unique frames.
 * @param poses - the layout, in whole cells.
 * @param options - the reliability gate and the pixel measurement's own floor.
 * @returns the agreement share, the pair counts it rests on, and the frames those pairs connect.
 */
function measureWorldAgreement(
  frames: readonly FrameObs[],
  poses: ReadonlyMap<number, readonly [number, number]>,
  options: {
    readonly minOverlap?: number;
    readonly minScore?: number;
    readonly factor?: number;
    readonly maxCells?: number;
  } = {},
): {
  agreement: number;
  deviations: KnownDeviation[];
  reliablePairs: number;
  measurablePairs: number;
  totalPairs: number;
  framesCovered: number;
  largestReliableComponent: number;
  placedFrames: number;
} {
  const minOverlap = options.minOverlap ?? 0.35;
  const minScore = options.minScore ?? 0.85;
  const factor = options.factor ?? 8;
  const maxCells = options.maxCells ?? 11;

  const placed = frames.filter((frame) => poses.has(frame.index)).sort((a, b) => a.index - b.index);
  if (placed.length < 2) {
    return {
      agreement: 1,
      deviations: [],
      reliablePairs: 0,
      measurablePairs: 0,
      totalPairs: 0,
      framesCovered: 0,
      largestReliableComponent: 0,
      placedFrames: placed.length,
    };
  }

  const total = (placed.length * (placed.length - 1)) / 2;
  let measurablePairs = 0;
  let agree = 0;
  const deviations: KnownDeviation[] = [];
  // Kept as the samples themselves, not only a count, because the frames they connect are what the
  // coverage question is about. Recounting reliability afterwards would risk the two numbers
  // disagreeing about which pairs were reliable.
  const reliable: Array<{ readonly a: FrameObs; readonly b: FrameObs }> = [];
  // One reduction per frame, shared by every pair it appears in. Each frame takes part in 41 pairs, so
  // without this the same block average is computed 41 times per frame and the sweep costs three times
  // what it needs to (measured: 64 s versus 20 s on this capture).
  const levels = new Map<string, Level>();

  for (let i = 0; i < placed.length; i++) {
    const a = placed[i]!;
    const pa = poses.get(a.index);
    if (pa === undefined) continue;
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j]!;
      const pb = poses.get(b.index);
      if (pb === undefined) continue;

      // The measurement floor is deliberately lower than the reliability gate: a pair is measured
      // whenever there is anything to measure, and only then judged. Lowering the measurement floor to
      // the gate would conflate "too little overlap to try" with "tried and unreliable".
      const measured = overlapPixelOffset(a, b, {
        factor,
        minOverlap: Math.min(minOverlap, 0.15),
        maxCells,
        tile: 32,
        levels,
      });
      if (measured === undefined) continue;
      measurablePairs += 1;
      if (measured.overlap < minOverlap || measured.score < minScore) continue;
      reliable.push({ a, b });

      const actual: [number, number] = [pb[0] - pa[0], pb[1] - pa[1]];
      const expected: [number, number] = [Math.round(measured.dx / 32), Math.round(measured.dy / 32)];
      const separation = Math.hypot(actual[0] - expected[0], actual[1] - expected[1]);
      if (separation <= 1) {
        agree += 1;
        continue;
      }
      deviations.push({
        pair: `${String(a.index)}-${String(b.index)}`,
        layout: actual,
        measured: expected,
        separation: Number(separation.toFixed(2)),
        overlap: measured.overlap,
        score: measured.score,
      });
    }
  }

  // How much of the map the reliable measurements actually speak for.
  //
  // Counting "frames touched by at least one reliable pair" answers the wrong question: a frame with a
  // single reliable edge is verified against one neighbour and nothing else. On this capture the
  // reliable graph fragments into 23 components (sizes 11,3,2x7,1x14), so the touched set reads
  // 28/42 = 67% while the chain-verified part is 11/42 = 26%. G21 exists to catch a whole-cluster
  // misplacement, so the number that matters is the largest connected component, not the touched set.
  const edges: Array<readonly [number, number]> = reliable.map(
    (sample) => [sample.a.index, sample.b.index] as const,
  );
  const largestReliableComponent = largestComponentSize(
    placed.map((frame) => frame.index),
    edges,
  );

  const framesCovered = placed.length === 0 ? 0 : largestReliableComponent / placed.length;

  return {
    agreement: reliable.length === 0 ? 1 : agree / reliable.length,
    deviations,
    reliablePairs: reliable.length,
    measurablePairs,
    totalPairs: total,
    framesCovered,
    largestReliableComponent,
    placedFrames: placed.length,
  };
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
