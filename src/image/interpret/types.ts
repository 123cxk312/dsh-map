import type { RgbaImage } from '../types.ts';

/**
 * Types for the map interpreter.
 *
 * The interpreter exists because the existing import path mishandles a specific real
 * capture: 70 screenshots of a vent-and-brick dungeon, saved at 2x nearest-neighbour
 * scale, with the camera never landing on a tile boundary. Three separate faults
 * followed from that and produced a map whose walkable layer was disconnected:
 *
 * 1. Two tile units were mixed — 32 native pixels and 64 file pixels — so "one cell"
 *    meant two different things in different code paths.
 * 2. The lattice phase was assumed to be zero, while the real captures show 18
 *    distinct `x % 32` offsets.
 * 3. Classification used a hard `greenShare >= 0.50` threshold, but the tile's own
 *    median is 0.79 and a shifted window drops to 0.45, so walls and floors swapped.
 *
 * The moves are: one tile definition (`Lattice`), explicit phase, evidence per cell,
 * and a repair pass that only touches cells with weak evidence.
 */

/** Which unit a coordinate is expressed in. Mixing these was fault 1. */
export type UnitSpace = 'native' | 'file' | 'tile';

/**
 * One frame of the capture, normalised to native resolution.
 *
 * `gray` is the analysis buffer: 2x nearest-neighbour means the native image is the
 * even pixels, so every measurement in this module works on `gray` at native size and
 * only the texture fusion path reads `rgb`.
 */
export interface FrameObs {
  /** 1-based index in the source directory, kept stable for provenance. */
  readonly index: number;
  /** Source file name, for reports. */
  readonly name: string;
  /** Native-space dimensions (after undoing the 2x scale). */
  readonly width: number;
  readonly height: number;
  /** Native-space RGB, three bytes per pixel. */
  readonly rgb: Buffer;
  /** Native-space luminance, one byte per pixel. */
  readonly gray: Uint8Array;
  /** Detected upscale factor of the source file. */
  readonly scale: 1 | 2;
}

/**
 * The tile lattice: the one place "one cell" is defined.
 *
 * `tile` is native pixels per cell. `phase` is the offset of the first cell boundary
 * from the frame origin, in `[0, tile)`. A frame's cell `(cx, cy)` covers native pixels
 * `[phase[0] + cx*tile, phase[0] + (cx+1)*tile)` and likewise for y.
 */
export interface Lattice {
  /** Native pixels per cell. Confirmed 32 for this capture. */
  readonly tile: number;
  /** Offset of the first boundary, in native pixels, each in `[0, tile)`. */
  readonly phase: readonly [number, number];
  /** 0..1; how strongly the phase and tile size were supported by edge energy. */
  readonly confidence: number;
}

/** The four semantic labels a cell can carry. */
export type CellLabel = 'void' | 'floor' | 'wall' | 'unknown';

/**
 * Numeric codes used inside `LabelGrid`.
 *
 * The grid is a `Uint8Array`, so a label has to be a byte. Keeping the mapping here
 * means the repair pass, the report and the grid writer cannot drift apart.
 */
export const LABEL_CODE: Readonly<Record<CellLabel, number>> = {
  void: 0,
  floor: 1,
  wall: 2,
  unknown: 3,
};

/** Inverse of `LABEL_CODE`, indexed by code. */
export const CODE_LABEL: readonly CellLabel[] = ['void', 'floor', 'wall', 'unknown'];

/** One character per cell in `grid.txt`; `.` floor, `#` wall, `~` void, `?` unknown. */
export const GRID_CHAR: Readonly<Record<CellLabel, string>> = {
  void: '~',
  floor: '.',
  wall: '#',
  unknown: '?',
};

/** Encode a label as the byte stored in a `LabelGrid`. */
export function labelToCode(label: CellLabel): number {
  return LABEL_CODE[label];
}

/** Decode a byte from a `LabelGrid`; an out-of-range byte reads as `unknown`. */
export function codeToLabel(code: number): CellLabel {
  return CODE_LABEL[code] ?? 'unknown';
}

/**
 * One cell's evidence, accumulated over every frame that saw it.
 *
 * `agreement` is the share of observations agreeing with the winning label, so a cell
 * seen twice with one vote each way has agreement 0.5 — not a 50/50 tie that silently
 * picks a side.
 *
 * Beyond the fields named in the design document's §5 contract, this carries `abstain`
 * and the per-label frame lists. Both are additions the data forced:
 *
 * - `votes` has no bucket for "observed, but the verdict fell in the dead band". Without
 *   `abstain`, three observations that all abstained would read as `agreement = 0/0` and a
 *   single floor vote beside two abstentions would read as perfect agreement — which is
 *   exactly the case D10's `obs < 2 || agreement < 0.8` gate exists to catch.
 * - The repair pass may only flip a cell that at least two frames argued against. That is
 *   a count of *frames*, not of weight, and `RepairRecord.objection_frames` has to name
 *   them, so the frame indices per label are kept rather than only their weights.
 */
export interface CellEvidence {
  /** How many frames observed this cell. */
  readonly obs: number;
  /** Weighted votes per label. */
  readonly votes: Readonly<Record<Exclude<CellLabel, 'unknown'>, number>>;
  /** Weighted observations whose verdict supported no label (the dead band). */
  readonly abstain: number;
  /** 0..1: winning weight divided by total weight, abstentions included. */
  readonly agreement: number;
  readonly label: CellLabel;
  /** 0..1: `agreement` scaled by how strongly the frames supported their own verdicts. */
  readonly confidence: number;
  /** 1-based frame indices that observed the cell, ascending. */
  readonly frames: readonly number[];
  /** Frames whose verdict was `floor`. */
  readonly floor_frames: readonly number[];
  /** Frames whose verdict was `wall`. */
  readonly wall_frames: readonly number[];
}

/** A dense label grid, indexed `y * width + x`. */
export interface LabelGrid {
  readonly width: number;
  readonly height: number;
  readonly labels: Uint8Array;
}

/**
 * Provenance flags, one bit each. The numbering is the on-disk format, so it is part
 * of the contract rather than an implementation detail.
 */
export const PROVENANCE_FLAGS = {
  unknown: 1 << 0,
  low_conf: 1 << 1,
  low_sharp: 1 << 2,
  repaired: 1 << 3,
  real_wall_verified: 1 << 4,
} as const;

export type ProvenanceFlagName = keyof typeof PROVENANCE_FLAGS;

/** Per-cell provenance record, exactly as it is stored on disk. */
export interface CellProvenance {
  /** Observations, clamped to 255. */
  readonly obs: number;
  /** Observations divided by the maximum possible, 0..255. */
  readonly coverage: number;
  /** Agreement scaled to 0..255. */
  readonly agreement: number;
  readonly flags: number;
}

/** A connectivity repair, recorded so a reader can see exactly what changed. */
export interface RepairRecord {
  readonly x: number;
  readonly y: number;
  readonly from: 'wall' | 'unknown';
  readonly to: 'floor';
  readonly cost: number;
  readonly objection_frames: readonly number[];
}

/** How the run went, for the report and for the CLI's exit code. */
export interface RepairOutcome {
  readonly grid: LabelGrid;
  readonly repairs: readonly RepairRecord[];
  /** Cell groups that could not be joined inside the budget, as `[x, y]` pairs. */
  readonly unresolved: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  /** Connected components of floor cells before and after repair. */
  readonly componentsBefore: number;
  readonly componentsAfter: number;
  /** Share of floor cells belonging to the largest component after repair. */
  readonly largestShare: number;
  /** Size of each component after repair, largest first. Length equals `componentsAfter`. */
  readonly componentSizes: readonly number[];
  /** Cells the budget allowed but which no safe flip could reach. */
  readonly budgetLeft: number;
}

/** Options for one interpretation run. */
export interface InterpretOptions {
  /** Directory of source frames. */
  readonly inputDir: string;
  /** Native pixels per cell; the design doc's `--tile`. */
  readonly tile?: number;
  /** Skip near-duplicate frames. Default true. */
  readonly dedupe?: boolean;
  /** Repair budget as a fraction of wall cells. Default 0.02. */
  readonly repairBudget?: number;
  /** Write nothing outside the output directory. */
  readonly dryRun?: boolean;
  /** Where artifacts go. */
  readonly outDir?: string;
  /** Minimum ZNCC for a pose to be accepted. Default 0.5. */
  readonly minZncc?: number;
  /** Abort signal, honoured between stages. */
  readonly signal?: AbortSignal;
  /** Pose strategy. `anchored` (default) separates measurement from gauge; `propagate` is P2. */
  readonly poseMode?: 'propagate' | 'anchored';
  /** Texture repeat period in native pixels, for the gauge check. Default 32. */
  readonly aliasPeriod?: number;
  /** Longest plausible step between consecutive captures. Default half a frame width. */
  readonly maxStep?: number;
  /** ZNCC an edge needs before it may place a frame on its own. Default 0.7. */
  readonly minAnchorScore?: number;
  /** Canvas bounds in tiles; below the minimum the run refuses rather than shipping a collapse. */
  readonly canvasMin?: { readonly w: number; readonly h: number };
  /** Canvas bounds in tiles; above the maximum the run refuses rather than shipping a blowup. */
  readonly canvasMax?: { readonly w: number; readonly h: number };
  /** Maximum observations per observed cell before the run refuses. Default 8. */
  readonly maxObservationDensity?: number;
  /** Bridge-admission rounds for the cell solver. Default 6. */
  readonly bridgeRounds?: number;
  /**
   * What to do when the layout is refused.
   *
   * `throw` (the default) is the production behaviour: a refused layout is not a map, so the
   * call fails. `report` returns a diagnostic instead of throwing, carrying the same measured
   * gates and the reason. That exists because a module that refuses 100% of its real inputs
   * cannot be debugged or regression-tested from the outside — the gates have to be readable
   * from a refused run, or the only thing anyone can observe is the exception.
   */
  readonly onRefused?: 'throw' | 'report';
  /**
   * Fuse the texture layer during interpretation. Default `false`.
   *
   * When true, `interpretFrames` runs `fuseTextures` after repair and pose solving and returns
   * the result as `InterpretOutcome.textures`. That is the `--write-base` path: it pays one
   * fusion pass instead of making the caller reload every frame and fuse again. The default
   * `interpret` allocates nothing.
   */
  readonly textures?: boolean;
}

/** Gate outcomes, named as in the design document so a report can be compared to it. */
export interface InterpretGates {
  readonly G1: GateStatus;
  readonly G2: GateStatus;
  readonly G3: GateStatus;
  readonly G4: GateStatus;
  readonly G5: GateStatus;
  /** Pose error share; may be `pass-with-conflicts` when a gauge conflict explains the excess. */
  readonly G6: GateStatusWithConflicts;
  readonly G7: GateStatus;
  readonly G8: GateStatus;
  readonly G9: GateStatus;
  readonly G10: GateStatus;
  readonly G11: GateStatus;
  readonly G12: GateStatus;
  readonly G13: GateStatus;
  readonly G14: GateStatus;
  /** Loop closure: share of sampled cycles whose offsets sum to zero. */
  readonly G15: GateStatus;
  /** Observation density: observations per observed cell in `[1, 8]`. */
  readonly G16: GateStatus;
  /** Floor share of classified cells in `[0.35, 0.75]`. */
  readonly G17: GateStatus;
  /** Coverage: share of the canvas observed by at least one placed frame, `>= 0.55`. */
  readonly G18: GateStatus;
  /** Unplaced frames: at most 3 may fail to be placed. */
  readonly G19: GateStatus;
  /** Final loop closure over the reported edge set, `>= 0.95`. */
  readonly G20: GateStatus;
  /** World agreement: share of sampled pixel pairs whose displacement the layout reproduces. */
  readonly G21: GateStatus;
}

export type GateStatus = 'pass' | 'fail' | 'skip';

/**
 * A gate that passed but only because a known conflict was resolved by choosing a side.
 *
 * This state exists so that "the numbers are consistent" and "the map is unambiguous" are not the same
 * claim. When two readings of the same frames both fit the measurements, the layout follows the
 * higher-scoring one and records the choice; calling that a plain `pass` would hide a decision the
 * reader has to know about.
 *
 * Downstream, and specifically for P4's freeze gate:
 *
 * | status               | freeze                                                        |
 * |----------------------|---------------------------------------------------------------|
 * | `pass`               | allowed                                                        |
 * | `pass-with-conflicts`| refused by default; `--allow-conflicts` opts in and logs it     |
 * | `fail`               | refused                                                         |
 * | `skip`               | not applicable to this run                                     |
 *
 * P4 is not implemented here; the contract is stated so it does not have to be renegotiated later.
 */
export type GateStatusWithConflicts = GateStatus | 'pass-with-conflicts';

/** Everything one run produced, in memory. */
export interface InterpretResult {
  readonly lattice: Lattice;
  readonly grid: LabelGrid;
  readonly evidence: readonly CellEvidence[];
  readonly provenance: readonly CellProvenance[];
  readonly repairs: readonly RepairRecord[];
  readonly unresolved: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly report: InterpretReport;
  /** Fused textures, present once P3 has run. */
  readonly atlas?: RgbaImage;
}

/**
 * A run that produced a layout the pipeline refused to call a map.
 *
 * This is a *diagnostic*, not a degraded result: the caller asked for the numbers and got them,
 * but must not treat `grid` as a map. The gates are the real measured ones, so a refused run can
 * be compared against a passing one — which is the whole reason the mode exists.
 */
export interface InterpretRefusal {
  readonly reason: 'CANVAS_TOO_SMALL' | 'CANVAS_TOO_LARGE' | 'DEGENERATE_LAYOUT';
  /** Canvas size in tiles at the moment of refusal. */
  readonly measured: { readonly w: number; readonly h: number };
  /** Observations per observed cell. */
  readonly density: number;
  readonly framesPlaced: number;
  readonly framesTotal: number;
  /** G1..G17 as measured on the refused run. */
  readonly gates: InterpretGates;
  /** The measured values behind the gates, so a report can explain the failure. */
  readonly metrics: {
    readonly observedCells: number;
    readonly observations: number;
    readonly floorShare: number;
    readonly loopClosureShare: number;
    readonly znccMedian: number;
    readonly poseErrorShare: number;
  };
}

/** The on-disk `interpret.json`. Field names are the contract. */
export interface InterpretReport {
  readonly schema: 'dsh-map/interpret/1';
  readonly source: {
    readonly frames: number;
    readonly unique_views: number;
    readonly dup_pairs: number;
  };
  readonly lattice: {
    readonly native_tile: number;
    readonly file_tile: number;
    readonly phase: readonly [number, number];
    readonly confidence: number;
  };
  readonly canvas: {
    readonly w: number;
    readonly h: number;
    readonly origin: readonly [number, number];
  };
  readonly coverage: {
    readonly observed: number;
    readonly unobserved: number;
    readonly obs_ge_2: number;
    readonly ratio: number;
  };
  readonly labels: Readonly<Record<CellLabel, number>>;
  /**
   * Loop closure, measured at both layers.
   *
   * Two numbers rather than one because they answer different questions and can differ: `backbone`
   * says the measurements that decided the frame positions agree with each other, `final` says every
   * edge the run reports agrees. A bridge admitted after the backbone pass can break a loop the
   * backbone pass could not see, which is how a run can have a perfect backbone and an inconsistent
   * output.
   */
  readonly closure: {
    readonly backbone: number;
    readonly final: number;
    /** Edges the post-bridge check dropped, by endpoint pair. */
    readonly removed_after_bridge: readonly string[];
  };
  /**
   * Mutually exclusive readings the layout had to choose between.
   *
   * Recorded so a reader can see that a choice was made and what the alternative was. An empty array
   * means the layout was unambiguous.
   */
  readonly conflicts: ReadonlyArray<{
    readonly frames: readonly number[];
    readonly separation: number;
    readonly chosen: 0 | 1;
    readonly mean_scores: readonly [number, number];
    /** Endpoint pairs on the losing side, kept in `edges` and marked. */
    readonly losing: readonly string[];
  }>;
  /**
   * Pairs the layout and the independent pixel check disagree about.
   *
   * Informational, never blocking: G21 reads the agreement share alone. A deviation names a pair, so
   * a reader can investigate; it does not by itself invalidate the run, because the two readings may
   * each be internally consistent with no measurement deciding between them.
   */
  readonly deviations: ReadonlyArray<{
    readonly pair: string;
    readonly layout: readonly [number, number];
    readonly measured: readonly [number, number];
    readonly separation: number;
    readonly overlap: number;
    readonly score: number;
  }>;
  /**
   * How much of the capture the independent pixel check could actually see.
   *
   * Required reading alongside `gates.G21`. Three numbers, and they answer different questions:
   *
   * - `agreement` is the share of reliable pairs that match the layout.
   * - `coverage` is how many *pairs* the share rests on — 33 of 861 here.
   * - `frames_covered` is how much of the *map* those pairs span. The reliable graph fragments into
   *   20 components; the largest holds 11 of 42 placed frames.
   *
   * The third is the one that stops a pair count from being misread. 33 pairs could in principle
   * touch every frame, so a 3.8% pair coverage alone says nothing about whether the evidence chain
   * spans the map. A pass means the layout is right in the region verified end to end; it is not a
   * statement about the whole map.
   */
  readonly world: {
    readonly agreement: number;
    readonly coverage: number;
    readonly reliable_pairs: number;
    readonly total_pairs: number;
    /** Pairs that produced a displacement at all, before the reliability gate. */
    readonly measurable_pairs: number;
    /** Frames in the largest component of the reliable graph, over placed frames. */
    readonly frames_covered: number;
    readonly largest_reliable_component: number;
    readonly placed_frames: number;
  };
  /**
   * The connectivity result, with its basis stated.
   *
   * `basis: 'floor-only'` means components were counted over floor cells alone: `unknown` cells
   * are not walkable (D9), so including them would report connectivity the map does not have.
   * Without this field a reader cannot tell whether six components means "six real rooms" or
   * "one room plus a hundred unobserved cells", and D8 requires that distinction to be
   * checkable rather than asserted.
   */
  readonly components: {
    readonly before: number;
    readonly after: number;
    readonly largest_share: number;
    /** Always `floor-only`; there is no other basis. */
    readonly basis: 'floor-only';
    /** Cells excluded from the connectivity count because they are `unknown`. */
    readonly unknown_excluded: number;
    /** Size of each component after repair, largest first. Length equals `after`. */
    readonly floor_component_sizes: readonly number[];
  };
  readonly repairs: readonly RepairRecord[];
  readonly unresolved: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly gates: InterpretGates;
  /**
   * How much of the world this run surveyed.
   *
   * There is deliberately only one `kind`. An earlier proposal was a `'partial'` enum, which is
   * exactly the kind of escape hatch that turns a measurement failure into a feature flag: a run
   * that placed 39 of 44 frames over 26x16 tiles would label itself `partial` and pass. Coverage
   * is expressed numerically instead — `covered_ratio` and `frames_placed / frames_total` — so a
   * consumer can decide for itself what is usable without trusting a self-assigned category.
   */
  readonly extent: {
    readonly kind: 'surveyed';
    readonly canvas: { readonly w: number; readonly h: number };
    /** Observed cells over canvas cells; equals `coverage.ratio`. */
    readonly covered_ratio: number;
    readonly observed_cells: number;
    readonly unobserved_cells: number;
    readonly frames_placed: number;
    readonly frames_total: number;
  };
  readonly hashes: {
    readonly provenance: string;
    readonly grid: string;
  };
}
