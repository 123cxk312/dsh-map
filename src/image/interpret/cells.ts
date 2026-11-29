import { classifyVentBrick } from './classify.ts';
import { estimateLattice } from './lattice.ts';
import type { FrameObs } from './types.ts';

/**
 * Cell-level measurement: the layer that replaced grey-pixel correlation.
 *
 * The pixel-level surface measures a *texture*, and this capture's brick texture repeats every
 * 32 native pixels. That makes every pairwise match ambiguous: two alignments a whole tile apart
 * put the same bricks on the same pixels, so the correlation peak for a pair is a coin flip, and
 * no set of frame positions can satisfy a large fraction of the measurements at once. The
 * measured form of that — 101 edge-disjoint unbalanced cycles, satisfied-edge upper bound 273 of
 * 374 — is recorded in the P2.5 review and is why this module exists.
 *
 * A cell's `greenShare` is a different quantity. It is the fraction of the cell's core that reads
 * as floor colour, which is a property of the *cell*, not of the pixel grid: sampling the same
 * world cell at eight different sub-tile offsets returns the same value, and the cell sequence
 * along a row has no 32-pixel sidelobe. Correlation of those sequences therefore measures an
 * actual displacement in cells.
 *
 * The one rule that must not be broken is at the boundary: a cell the frame does not cover is
 * `NaN` with `mask = 0`, never zero. Filling with zero manufactures a fake cell of average
 * colour, it inflates the valid-cell count, and it drags every overlap toward the same answer —
 * which is exactly the class of error the pixel layer could not escape.
 */

/** Per-frame cell signal: one `greenShare` per cell, `NaN` where the frame has no coverage. */
export interface CellGrid {
  /** Row-major `cols * rows`; `NaN` where `mask` is 0. */
  readonly values: Float32Array;
  /** 1 where the cell was sampled, 0 where it lies outside the frame. */
  readonly mask: Uint8Array;
  readonly cols: number;
  readonly rows: number;
  /** Native pixels per cell, kept so a caller can convert back without guessing. */
  readonly tile: number;
}

/** One candidate relative placement, in whole cells. */
export interface CellEdge {
  /** Frame index of the reference frame. */
  readonly a: number;
  /** Frame index of the placed frame. */
  readonly b: number;
  /** Displacement from `a` to `b`, in cells. */
  readonly dx: number;
  readonly dy: number;
  /** ZNCC of the two `greenShare` sequences over their overlap. */
  readonly score: number;
  /** Winner's score minus the runner-up's; small means the peak is not unique. */
  readonly gap: number;
  /** Overlap area actually used, after masking. */
  readonly cells: number;
  /** Human-readable overlap tier, e.g. `9x7`. */
  readonly tier: string;
}

/** Options for {@link cellGridOf}. */
export interface CellGridOptions {
  /** Native pixels per cell. Default 32. */
  readonly tile?: number;
  /** Sampling phase; defaults to the frame's own estimate. */
  readonly phase?: readonly [number, number];
}

/**
 * Build the cell grid for one frame.
 *
 * The signal is `classifyVentBrick`'s `greenShare`, which measures the cell's central 8x8 core.
 *
 * The core rather than the whole tile, and the reason is measurable. The whole-tile floor share on
 * this capture spans only 0.16 to 0.23 — a range of 0.07 across the entire map, because every cell
 * is mostly wall regardless of what it is — so correlating it produces a nearly constant surface.
 * The core share spans 0 to 1 and separates the two cell types cleanly.
 *
 * Requiring more than one scalar would be tempting, but the core share already reproduces the
 * prototype's five control displacements exactly (1,0 / -4,0 / 0,0 / -3,0 / 1,3 with gaps of
 * 0.15 to 0.35). Adding a second channel without a demonstrated need would be inventing.
 *
 * The phase comes from `estimateLattice`, never from `floor(x / tile)`: the camera does not land on
 * tile boundaries. Cells whose window would fall outside the frame are left masked rather than
 * clamped, because a clamped read is a different cell's content.
 *
 * @param frame - a frame at native resolution.
 * @param options - tile size and optional phase override.
 * @returns the grid, with `mask` marking the cells that were really sampled.
 */
export function cellGridOf(frame: FrameObs, options: CellGridOptions = {}): CellGrid {
  const tile = Math.max(1, Math.trunc(options.tile ?? 32));
  const phase = options.phase ?? estimateLattice(frame.gray, frame.width, frame.height).phase;
  const cols = Math.floor((frame.width - phase[0]) / tile);
  const rows = Math.floor((frame.height - phase[1]) / tile);
  const safeCols = Math.max(0, cols);
  const safeRows = Math.max(0, rows);
  const values = new Float32Array(safeCols * safeRows);
  const mask = new Uint8Array(safeCols * safeRows);
  // `NaN` everywhere first, so a cell that is never written is unmistakably absent rather than
  // reading as a perfectly average cell.
  values.fill(Number.NaN);

  const buffer = Buffer.allocUnsafe(tile * tile * 3);
  for (let row = 0; row < safeRows; row++) {
    const y0 = phase[1] + row * tile;
    for (let col = 0; col < safeCols; col++) {
      const x0 = phase[0] + col * tile;
      for (let y = 0; y < tile; y++) {
        const source = ((y0 + y) * frame.width + x0) * 3;
        frame.rgb.copy(buffer, y * tile * 3, source, source + tile * 3);
      }
      values[row * safeCols + col] = classifyVentBrick(buffer, tile).greenShare;
      mask[row * safeCols + col] = 1;
    }
  }

  return { values, mask, cols: safeCols, rows: safeRows, tile };
}

/** Which overlap tier an edge was measured at. */
export interface Tier {
  readonly minWidth: number;
  readonly minHeight: number;
  readonly minCells: number;
  readonly label: string;
}

/** The two tiers the prototype used, in the order they are applied. */
export const BACKBONE_TIER: Tier = { minWidth: 9, minHeight: 7, minCells: 63, label: '9x7' };
export const BRIDGE_TIER: Tier = { minWidth: 7, minHeight: 5, minCells: 40, label: '7x5' };

/**
 * Zero-mean normalised cross-correlation of two cell grids at one displacement.
 *
 * Everything about this function is about *not* inventing data:
 *
 * - The overlap rectangle is intersected with both grids' extents, so cells outside either frame
 *   are never read.
 * - A cell pair counts only when both masks are set. Masked cells are skipped, not treated as a
 *   value.
 * - A rectangle too thin or with too few valid cells returns `NaN`: "this displacement is not
 *   measurable at this tier", which the caller must distinguish from "it measured badly".
 *
 * The two-pass structure (means, then covariance) is the textbook formulation; a one-pass
 * accumulation of `sum(x*y)` would lose precision on values around 0.5 with the variance near
 * zero at the edges of a wall.
 *
 * @param a - reference grid.
 * @param b - grid to place.
 * @param dx - displacement from `a` to `b`, in cells.
 * @param dy - displacement from `a` to `b`, in cells.
 * @param tier - minimum overlap requirements.
 * @returns the ZNCC in `[-1, 1]`, or `NaN` when the overlap is not measurable.
 */
export function cellZncc(
  a: CellGrid,
  b: CellGrid,
  dx: number,
  dy: number,
  tier: Tier,
): { score: number; cells: number } {
  // `a` cell (x, y) corresponds to `b` cell (x - dx, y - dy).
  const x0 = Math.max(0, dx);
  const x1 = Math.min(a.cols, b.cols + dx);
  const y0 = Math.max(0, dy);
  const y1 = Math.min(a.rows, b.rows + dy);
  if (x1 - x0 < tier.minWidth || y1 - y0 < tier.minHeight) return { score: Number.NaN, cells: 0 };

  let count = 0;
  let sumA = 0;
  let sumB = 0;
  for (let y = y0; y < y1; y++) {
    const rowA = y * a.cols;
    const rowB = (y - dy) * b.cols;
    for (let x = x0; x < x1; x++) {
      const ia = rowA + x;
      const ib = rowB + (x - dx);
      if (a.mask[ia] === 0 || b.mask[ib] === 0) continue;
      sumA += a.values[ia]!;
      sumB += b.values[ib]!;
      count += 1;
    }
  }
  if (count < tier.minCells) return { score: Number.NaN, cells: count };

  const meanA = sumA / count;
  const meanB = sumB / count;
  let covariance = 0;
  let varianceA = 0;
  let varianceB = 0;
  for (let y = y0; y < y1; y++) {
    const rowA = y * a.cols;
    const rowB = (y - dy) * b.cols;
    for (let x = x0; x < x1; x++) {
      const ia = rowA + x;
      const ib = rowB + (x - dx);
      if (a.mask[ia] === 0 || b.mask[ib] === 0) continue;
      const da = a.values[ia]! - meanA;
      const db = b.values[ib]! - meanB;
      covariance += da * db;
      varianceA += da * da;
      varianceB += db * db;
    }
  }
  if (varianceA <= 1e-12 || varianceB <= 1e-12) return { score: Number.NaN, cells: count };
  return { score: covariance / Math.sqrt(varianceA * varianceB), cells: count };
}

/**
 * Every local maximum of the cell-level correlation surface for one pair.
 *
 * This reports candidates and explicitly does not choose between them. On this capture that
 * distinction matters less than it did at the pixel level — a cell-level surface has no whole-tile
 * duplicate, because a cell sequence is not periodic — but reporting the runner-up is still what
 * makes `gap` meaningful, and `gap` is how the caller distinguishes a confident placement from an
 * accidental peak.
 *
 * @param a - reference grid.
 * @param b - grid to place.
 * @param options - search radius in cells and tier requirements.
 * @returns peaks sorted by score, best first; empty when nothing is measurable.
 */
export function cellPeaks(
  a: CellGrid,
  b: CellGrid,
  options: {
    readonly maxCells?: number;
    readonly minWidth?: number;
    readonly minHeight?: number;
    readonly minCells?: number;
    readonly minScore?: number;
  } = {},
): Array<{ dx: number; dy: number; score: number; cells: number }> {
  const maxCells = Math.max(1, Math.trunc(options.maxCells ?? 11));
  const tier: Tier = {
    minWidth: options.minWidth ?? 7,
    minHeight: options.minHeight ?? 5,
    minCells: options.minCells ?? 40,
    label: `${String(options.minWidth ?? 7)}x${String(options.minHeight ?? 5)}`,
  };
  const minScore = options.minScore ?? 0.5;

  const surface = new Map<string, { dx: number; dy: number; score: number; cells: number }>();
  for (let dy = -maxCells; dy <= maxCells; dy++) {
    for (let dx = -maxCells; dx <= maxCells; dx++) {
      const measured = cellZncc(a, b, dx, dy, tier);
      if (Number.isNaN(measured.score)) continue;
      if (measured.score < minScore) continue;
      surface.set(`${String(dx)}:${String(dy)}`, { dx, dy, ...measured });
    }
  }

  const peaks: Array<{ dx: number; dy: number; score: number; cells: number }> = [];
  for (const candidate of surface.values()) {
    let isLocalMax = true;
    for (let ky = -1; ky <= 1 && isLocalMax; ky++) {
      for (let kx = -1; kx <= 1; kx++) {
        if (kx === 0 && ky === 0) continue;
        const neighbour = surface.get(`${String(candidate.dx + kx)}:${String(candidate.dy + ky)}`);
        if (neighbour !== undefined && neighbour.score > candidate.score) {
          isLocalMax = false;
          break;
        }
      }
    }
    if (isLocalMax) peaks.push(candidate);
  }
  peaks.sort((p, q) => q.score - p.score || q.cells - p.cells || p.dy - q.dy || p.dx - q.dx);
  return peaks;
}

/**
 * The unambiguous edges at one overlap tier.
 *
 * An edge is kept when its best peak scores at least `minScore` *and* beats the runner-up by at
 * least `minGap`. The gap is what makes the set defensible: a pair whose two best placements score
 * within 0.10 of each other has not told us where it goes, and admitting it anyway is how a layout
 * ends up built from coin flips.
 *
 * Selection uses overlap area, score and gap only. It never consults the resulting layout, which
 * is a rule worth stating because the reverse is the trap: filtering edges by whether they agree
 * with the answer would make the agreement rate meaningless.
 *
 * @param grids - cell grids keyed by frame index.
 * @param options - tier requirements, score and gap thresholds.
 * @returns the admitted edges, strongest first.
 */
export function cellEdges(
  grids: ReadonlyMap<number, CellGrid>,
  options: {
    readonly minWidth: number;
    readonly minHeight: number;
    readonly minCells: number;
    readonly minScore?: number;
    readonly minGap?: number;
    readonly maxCells?: number;
    readonly tierLabel?: string;
  },
): CellEdge[] {
  const minScore = options.minScore ?? 0.8;
  const minGap = options.minGap ?? 0.1;
  const tier: Tier = {
    minWidth: options.minWidth,
    minHeight: options.minHeight,
    minCells: options.minCells,
    label: options.tierLabel ?? `${String(options.minWidth)}x${String(options.minHeight)}`,
  };
  const indices = [...grids.keys()].sort((p, q) => p - q);
  const edges: CellEdge[] = [];

  for (let i = 0; i < indices.length; i++) {
    for (let j = i + 1; j < indices.length; j++) {
      const a = grids.get(indices[i]!);
      const b = grids.get(indices[j]!);
      if (a === undefined || b === undefined) continue;
      const peaks = cellPeaks(a, b, {
        maxCells: options.maxCells ?? 11,
        minWidth: tier.minWidth,
        minHeight: tier.minHeight,
        minCells: tier.minCells,
        minScore,
      });
      const best = peaks[0];
      if (best === undefined) continue;
      const runnerUp = peaks[1]?.score ?? 0;
      const gap = best.score - runnerUp;
      if (gap < minGap) continue;
      edges.push({
        a: indices[i]!,
        b: indices[j]!,
        dx: best.dx,
        dy: best.dy,
        score: best.score,
        gap,
        cells: best.cells,
        tier: tier.label,
      });
    }
  }

  edges.sort((p, q) => q.score - p.score || p.a - q.a || p.b - q.b);
  return edges;
}

/** Count the cells of one grid that were actually sampled. */
export function coverageOf(grid: CellGrid): number {
  let count = 0;
  for (const value of grid.mask) if (value !== 0) count += 1;
  return count;
}
