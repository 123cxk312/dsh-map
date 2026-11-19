import { classifyVentBrick } from './classify.ts';
import type { CanvasExtent } from './canvas.ts';
import type { Offset } from './pose.ts';
import {
  codeToLabel,
  labelToCode,
  type CellEvidence,
  type FrameObs,
  type LabelGrid,
  type Lattice,
} from './types.ts';

/** A frame that was placed on the canvas. */
export interface PlacedFrame {
  readonly frame: FrameObs;
  /** Frame origin in canvas pixels (already shifted by the canvas origin). */
  readonly origin: Offset;
  /** Where this frame's cell boundaries fall, in `[0, tile)`. */
  readonly phase: readonly [number, number];
}

/**
 * How much a duplicate frame's vote counts.
 *
 * Duplicates are removed before this stage, so this only matters when a caller asks for
 * evidence on the raw capture. The design document specifies 0.3: two shots of the same
 * screen are not two independent observations.
 */
export const DUPLICATE_WEIGHT = 0.3;

/**
 * A cell whose core area is darker than this is `void`.
 *
 * Measured floor brightness is around 95-120 and wall around 85-110 on the real capture,
 * so this only fires on genuinely unlit pixels �?the letterbox around the game viewport �? * and never on playable cells.
 */
export const VOID_BRIGHTNESS = 12;

/** Options for {@link collectEvidence}. */
export interface CollectEvidenceOptions {
  /** The lattice every frame is sampled on. Its `tile` defines the cell size. */
  readonly lattice: Lattice;
  /** Canvas that cell coordinates are expressed in. */
  readonly canvas: CanvasExtent;
  /**
   * Per-frame sampling phase, when the poses are not multiples of the tile.
   *
   * This is not an optimisation. A cell's content sits at a fixed place in the world, and a
   * frame places that content at `world - pose`. Unless every pose is a multiple of the tile
   * — and on this capture they are not (measured: 112, 48, 20, 8 pixels, with 112 = 3.5
   * tiles) — one global phase samples a cell at a different point inside it from each frame.
   * Measured cost of ignoring that: mean cross-frame agreement 0.73 with any single phase,
   * against 1.00 on exact pairs once each frame uses its own.
   */
  readonly phases?: ReadonlyMap<number, readonly [number, number]>;
  /** Per-frame residual in tiles, used to weight its votes. Missing means 1 tile. */
  readonly residuals?: ReadonlyMap<number, number>;
  /** Frames known to repeat another frame's view; their votes are down-weighted. */
  readonly duplicates?: ReadonlySet<number>;
  /** Native pixels per cell; defaults to `lattice.tile`. */
  readonly tile?: number;
  /** Honour the abort signal between frames. */
  readonly signal?: AbortSignal;
}

/** Everything one evidence pass produced. */
export interface EvidenceResult {
  readonly grid: LabelGrid;
  readonly evidence: readonly CellEvidence[];
  /** Width and height in cells. */
  readonly cols: number;
  readonly rows: number;
  /** Frames that could not be placed, or that fell outside the canvas. */
  readonly skipped: readonly number[];
}

/** Accumulator, kept flat so a 4575-cell grid does not allocate a record per vote. */
interface Accumulator {
  obs: number;
  wFloor: number;
  wWall: number;
  wVoid: number;
  wAbstain: number;
  /** Confidence of floor votes, weighted. Kept per bucket: dividing the winner's weight by
   *  every bucket's confidence made a 50/50 tie read as 0.54 confident. */
  cFloor: number;
  cWall: number;
  cVoid: number;
  frames: number[];
  floorFrames: number[];
  wallFrames: number[];
}

/**
 * Accumulate per-cell evidence from every placed frame.
 *
 * The one non-obvious decision is that each frame's origin is **snapped to its own
 * lattice phase** before sampling. Without that, two frames looking at the same physical
 * cell sample it at different offsets inside the cell �?the design document measured a
 * 0.79 green share for an aligned tile and 0.45 for a half-shifted one �?so their votes
 * would disagree purely because of the window, not because of the map. Snapping makes the
 * same world cell land on the same part of every frame's tile, which is what makes a vote
 * a vote.
 *
 * The snap is also recorded: it is the residual that weights the frame. A frame that had
 * to move almost a full tile to sit on the lattice is a frame whose pose is uncertain, and
 * its opinion counts for less.
 *
 * @param frames - frames to sample, in any order.
 * @param poses - frame origin in world native pixels, as returned by `solveGlobalPose`.
 * @param options - lattice, canvas, residuals and duplicates.
 * @returns the label grid and one evidence record per cell.
 */
export function collectEvidence(
  frames: readonly FrameObs[],
  poses: ReadonlyMap<number, Offset>,
  options: CollectEvidenceOptions,
): EvidenceResult {
  const tile = Math.max(1, Math.trunc(options.tile ?? options.lattice.tile));
  const canvas = options.canvas;
  const cols = Math.max(1, Math.ceil(canvas.size[0] / tile));
  const rows = Math.max(1, Math.ceil(canvas.size[1] / tile));
  const cells = cols * rows;
  const accumulators: Accumulator[] = new Array<Accumulator>(cells);
  for (let i = 0; i < cells; i++) {
    accumulators[i] = {
      obs: 0,
      wFloor: 0,
      wWall: 0,
      wVoid: 0,
      wAbstain: 0,
      cFloor: 0,
      cWall: 0,
      cVoid: 0,
      frames: [],
      floorFrames: [],
      wallFrames: [],
    };
  }

  const placed = placeFrames(frames, poses, options);
  // A frame with no pose is skipped before it ever reaches the sampling loop, so it has to
  // be collected here: reporting only the frames rejected by `frameWeight` would make an
  // unplaced frame vanish from the report entirely.
  const skipped: number[] = frames
    .filter((frame) => poses.get(frame.index) === undefined)
    .map((frame) => frame.index);
  const tileBuffer = Buffer.allocUnsafe(tile * tile * 3);

  for (const item of placed) {
    if (options.signal?.aborted === true) break;
    const weight = frameWeight(item, options);
    if (weight <= 0) {
      skipped.push(item.frame.index);
      continue;
    }
    const { frame } = item;

    // Walk the canvas cells this frame can cover, not its own cell list. The projection is
    // canvas cell -> world pixel -> frame pixel, so a frame whose pose is not on a whole
    // cell still contributes to the right cells. Snapping the pose to the grid instead —
    // which is what the first version did — moved every such frame by up to half a tile,
    // and measured on the real capture the median snap was 6.1 px: enough to put most of a
    // cell's core on its neighbour.
    const phase = item.phase;
    const frameLeft = item.origin[0];
    const frameTop = item.origin[1];
    const frameRight = frameLeft + frame.width;
    const frameBottom = frameTop + frame.height;

    const firstCol = Math.max(0, Math.floor((frameLeft - phase[0]) / tile));
    const lastCol = Math.min(cols - 1, Math.ceil((frameRight - phase[0]) / tile));
    const firstRow = Math.max(0, Math.floor((frameTop - phase[1]) / tile));
    const lastRow = Math.min(rows - 1, Math.ceil((frameBottom - phase[1]) / tile));

    for (let cellRow = firstRow; cellRow <= lastRow; cellRow++) {
      for (let cellCol = firstCol; cellCol <= lastCol; cellCol++) {
        const verdict = readCellAt(
          frame,
          item,
          phase,
          tile,
          cellCol,
          cellRow,
          tileBuffer,
        );
        if (verdict === undefined) continue;
        const accumulator = accumulators[cellRow * cols + cellCol]!;
        accumulator.obs += 1;
        accumulator.frames.push(frame.index);
        if (verdict.label === 'floor') {
          accumulator.wFloor += weight;
          accumulator.cFloor += weight * verdict.confidence;
          accumulator.floorFrames.push(frame.index);
        } else if (verdict.label === 'wall') {
          accumulator.wWall += weight;
          accumulator.cWall += weight * verdict.confidence;
          accumulator.wallFrames.push(frame.index);
        } else if (verdict.label === 'void') {
          accumulator.wVoid += weight;
          accumulator.cVoid += weight * verdict.confidence;
        } else {
          accumulator.wAbstain += weight;
        }
      }
    }
  }

  const evidence: CellEvidence[] = new Array<CellEvidence>(cells);
  const labels = new Uint8Array(cells);
  for (let index = 0; index < cells; index++) {
    const accumulator = accumulators[index]!;
    const record = summarise(accumulator);
    evidence[index] = record;
    labels[index] = labelToCode(record.label);
  }

  return {
    grid: { width: cols, height: rows, labels },
    evidence,
    cols,
    rows,
    skipped,
  };
}

/**
 * Place every frame on the canvas.
 *
 * A frame's pose is kept as-is; rounding it to a whole cell costs up to half a tile, and the
 * real capture's poses sit a median of 6.1 pixels off the grid. Its phase is the offset of the
 * world grid inside that frame, which is what `samplingPhases` computes from the pose.
 */
function placeFrames(
  frames: readonly FrameObs[],
  poses: ReadonlyMap<number, Offset>,
  options: CollectEvidenceOptions,
): PlacedFrame[] {
  const placed: PlacedFrame[] = [];
  for (const frame of frames) {
    const pose = poses.get(frame.index);
    if (pose === undefined) continue;
    const canvasX = pose[0] - options.canvas.origin[0];
    const canvasY = pose[1] - options.canvas.origin[1];
    placed.push({
      frame,
      origin: [canvasX, canvasY],
      phase: options.phases?.get(frame.index) ?? options.lattice.phase,
    });
  }
  return placed;
}

/**
 * Weight for one placed frame: inverse of its residual, halved for duplicates.
 *
 * The residual is the median error of the frame's pose edges, expressed in tiles, so the
 * 0.05 floor is comparable across captures. A tightly placed frame weights 20; one whose
 * edges disagree by half a tile weights 1.8 — a real difference of opinion, but not enough
 * to let a single bad frame outvote three good ones.
 *
 * A frame with no measured edge is *not* given the best-case weight. It has no evidence that
 * its pose is right, and letting it vote as strongly as a tightly-placed frame is how a
 * wandering frame invents walls.
 */
function frameWeight(item: PlacedFrame, options: CollectEvidenceOptions): number {
  const known = options.residuals?.get(item.frame.index);
  // One tile of assumed error for an unmeasured frame: it still votes, but at the weight of
  // the worst measured frame rather than the best.
  const residual = known === undefined ? 1 : Math.max(0, known);
  const base = 1 / (0.05 + residual);
  return options.duplicates?.has(item.frame.index) === true ? base * DUPLICATE_WEIGHT : base;
}

/**
 * Classify one canvas cell as seen by one frame.
 *
 * The mapping runs *backwards* from the canvas: a cell covers canvas pixels
 * `[phase + x*tile, phase + (x+1)*tile)`, which are world pixels `origin + those`, which are
 * frame pixels `world - frameOrigin`. Every step is an integer translation plus the phase,
 * so the window lands on exactly the same world content in every frame that sees it —
 * regardless of where that frame's pose falls or what its camera did.
 *
 * This is the correction that makes the evidence meaningful. The first version did the
 * opposite: it snapped each frame's pose onto the cell grid and then walked the frame's own
 * cells. That moves a frame whose pose is not on the grid by up to half a tile, and the
 * measured median snap on this capture was 6.1 px — so most frames were sampled on the wrong
 * side of their own seam, and the same physical cell got different verdicts from different
 * frames.
 *
 * The cell is only read when the whole window is inside the frame; a window that hangs off
 * the edge would be filled with whatever lies beyond, and a zero-padded border reads as
 * `void`.
 */
function readCellAt(
  frame: FrameObs,
  item: PlacedFrame,
  phase: readonly [number, number],
  tile: number,
  cellCol: number,
  cellRow: number,
  buffer: Buffer,
): ReturnType<typeof classifyVentBrick> | undefined {
  // Cell origin in canvas pixels, then converted to this frame's pixels.
  const canvasX = phase[0] + cellCol * tile;
  const canvasY = phase[1] + cellRow * tile;
  const x0 = canvasX - item.origin[0];
  const y0 = canvasY - item.origin[1];
  if (x0 < 0 || y0 < 0 || x0 + tile > frame.width || y0 + tile > frame.height) return undefined;

  for (let y = 0; y < tile; y++) {
    const source = ((y0 + y) * frame.width + x0) * 3;
    frame.rgb.copy(buffer, y * tile * 3, source, source + tile * 3);
  }
  const verdict = classifyVentBrick(buffer, tile);
  // An unlit patch is not a wall and not an unobserved cell: it was seen, and what was
  // there is nothing. Keeping it distinct from `unknown` is what stops a letterbox from
  // being counted as "never observed".
  if (verdict.brightness < VOID_BRIGHTNESS) {
    return { label: 'void', greenShare: verdict.greenShare, brightness: verdict.brightness, confidence: 0 };
  }
  return verdict;
}

/**
 * Turn an accumulator into a decision.
 *
 * The winner is the heaviest bucket, and abstentions are a bucket. A cell where two frames
 * said floor, two said wall and two abstained is a genuine tie: `agreement` is 0.33, which
 * puts it well under D10's 0.8 and marks it low confidence instead of inventing a verdict.
 */
function summarise(accumulator: Accumulator): CellEvidence {
  const total = accumulator.wFloor + accumulator.wWall + accumulator.wVoid + accumulator.wAbstain;
  const frames = [...new Set(accumulator.frames)].sort((a, b) => a - b);
  const floorFrames = [...new Set(accumulator.floorFrames)].sort((a, b) => a - b);
  const wallFrames = [...new Set(accumulator.wallFrames)].sort((a, b) => a - b);

  if (accumulator.obs === 0 || total <= 0) {
    return {
      obs: 0,
      votes: { floor: 0, wall: 0, void: 0 },
      abstain: 0,
      agreement: 0,
      label: 'unknown',
      confidence: 0,
      frames,
      floor_frames: [],
      wall_frames: [],
    };
  }

  const buckets: Array<{ label: 'floor' | 'wall' | 'void'; weight: number; confidence: number }> = [
    { label: 'floor', weight: accumulator.wFloor, confidence: accumulator.cFloor },
    { label: 'wall', weight: accumulator.wWall, confidence: accumulator.cWall },
    { label: 'void', weight: accumulator.wVoid, confidence: accumulator.cVoid },
  ];
  buckets.sort((a, b) => b.weight - a.weight);
  const winner = buckets[0]!;
  const agreement = winner.weight / total;
  // Abstentions form a bucket of their own; if they outweigh every label the cell stays
  // unknown rather than taking the best of a bad set.
  const decided = winner.weight > 0 && winner.weight >= accumulator.wAbstain;
  const label = decided ? winner.label : 'unknown';
  // Mean confidence is taken over the *winning* bucket only. Mixing in the losing bucket's
  // confidence made a clean 50/50 tie read as 54% confident, which is the opposite of what
  // the number is for.
  const meanConfidence = winner.weight <= 0 ? 0 : winner.confidence / winner.weight;

  return {
    obs: accumulator.obs,
    votes: {
      floor: accumulator.wFloor,
      wall: accumulator.wWall,
      void: accumulator.wVoid,
    },
    abstain: accumulator.wAbstain,
    agreement,
    label,
    confidence: decided ? Math.max(0, Math.min(1, agreement * meanConfidence)) : 0,
    frames,
    floor_frames: floorFrames,
    wall_frames: wallFrames,
  };
}

/** Read one cell of a grid as a label. */
export function labelAt(grid: LabelGrid, x: number, y: number): ReturnType<typeof codeToLabel> {
  if (x < 0 || y < 0 || x >= grid.width || y >= grid.height) return 'unknown';
  return codeToLabel(grid.labels[y * grid.width + x]!);
}

/** Count cells per label. */
export function countLabels(grid: LabelGrid): Record<string, number> {
  const counts: Record<string, number> = { floor: 0, wall: 0, void: 0, unknown: 0 };
  for (const code of grid.labels) {
    const label = codeToLabel(code);
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}
