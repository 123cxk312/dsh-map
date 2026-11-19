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
}

/** Gate outcomes, named as in the design document so a report can be compared to it. */
export interface InterpretGates {
  readonly G1: GateStatus;
  readonly G2: GateStatus;
  readonly G3: GateStatus;
  readonly G4: GateStatus;
  readonly G5: GateStatus;
  readonly G6: GateStatus;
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
}

export type GateStatus = 'pass' | 'fail' | 'skip';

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
  readonly components: {
    readonly before: number;
    readonly after: number;
    readonly largest_share: number;
  };
  readonly repairs: readonly RepairRecord[];
  readonly unresolved: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly gates: InterpretGates;
  readonly hashes: {
    readonly provenance: string;
    readonly grid: string;
  };
}
