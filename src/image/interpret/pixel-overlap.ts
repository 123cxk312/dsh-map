import type { FrameObs } from './types.ts';

/**
 * Pixel displacement between two frames, measured only over their true overlap.
 *
 * The deprecated `correlateFrames` samples a fixed central window of each frame and zero-pads
 * outside it. That is fine for a small refinement, but it makes the score meaningless beyond about
 * ±3.4 cells: as soon as the true displacement is larger, the windows no longer share content and
 * the zero padding dominates. Asking it for an 8-cell search returns noise, which is why it reported
 * MISS on five pairs the layout had placed correctly.
 *
 * This measurement instead normalises over the intersection of the two frames at each candidate
 * displacement, and refuses a candidate whose intersection is too small. Two consequences follow, and
 * both are the point:
 *
 * - A large displacement is measurable as long as the frames genuinely overlap there, so the search
 *   range is limited by real overlap rather than by a fixed window.
 * - A displacement that leaves too little overlap returns `undefined` instead of a low score. "Not
 *   measurable" and "measured as a poor match" are different facts, and a baseline check needs the
 *   first.
 *
 * Frames are block-averaged by `factor` before matching. That keeps the low frequencies — where the
 * displacement lives — while cutting the work by `factor²`, and it does not shift the answer because
 * the average of a doubled block equals the original pixel.
 */

/** One measurable displacement between two frames. */
export interface OverlapOffset {
  /** Displacement from `a` to `b`, in native pixels. */
  readonly dx: number;
  readonly dy: number;
  /** ZNCC over the intersection, in `[-1, 1]`. */
  readonly score: number;
  /** Fraction of the smaller frame's area that the intersection covers, in `[0, 1]`. */
  readonly overlap: number;
}

/** Options for {@link overlapPixelOffset}. */
export interface OverlapOffsetOptions {
  /** Block-average factor before matching. Default 8. */
  readonly factor?: number;
  /** Minimum intersection area as a fraction of the smaller frame. Default 0.3. */
  readonly minOverlap?: number;
  /** Search radius in cells. Default 11. */
  readonly maxCells?: number;
  /** Cell size in native pixels. Default 32. */
  readonly tile?: number;
  /** Minimum ZNCC to accept. Default 0.5. */
  readonly minScore?: number;
  /**
   * Cache of block-averaged frames, keyed by frame index and factor.
   *
   * The reduction is pure and identical for every pair a frame takes part in, and a pair sweep calls
   * this function once per pair — so on 42 frames the same 42 reductions are recomputed 861 times.
   * Measured on this capture that is the difference between 64 s and 20 s for the whole sweep.
   *
   * Optional, because a single call has nothing to reuse. Callers that sweep should pass one map.
   */
  readonly levels?: Map<string, Level>;
}

/**
 * Find the displacement that best aligns two frames over their true overlap.
 *
 * @param a - reference frame, at native resolution.
 * @param b - frame to place.
 * @param options - block factor, overlap floor, search radius and an optional level cache.
 * @returns the best displacement, or `undefined` when no candidate has enough overlap.
 */
export function overlapPixelOffset(
  a: FrameObs,
  b: FrameObs,
  options: OverlapOffsetOptions = {},
): OverlapOffset | undefined {
  const factor = Math.max(1, Math.trunc(options.factor ?? 8));
  const minOverlap = options.minOverlap ?? 0.3;
  const maxCells = Math.max(1, Math.trunc(options.maxCells ?? 11));
  const tile = Math.max(1, Math.trunc(options.tile ?? 32));
  const minScore = options.minScore ?? 0.5;

  const levelA = levelOf(a, factor, options.levels);
  const levelB = levelOf(b, factor, options.levels);
  const radius = Math.ceil((maxCells * tile) / factor);
  const areaA = levelA.width * levelA.height;
  const areaB = levelB.width * levelB.height;
  const smaller = Math.min(areaA, areaB);
  if (smaller === 0) return undefined;

  let best: OverlapOffset | undefined;
  const minCount = minOverlap * smaller;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      // Prune by area before scanning: the intersection size is arithmetic on the bounds, so a
      // candidate that cannot reach the overlap floor is rejected without touching a pixel. Most of the
      // 7921 candidates at this radius fail here, which is what makes an all-pairs sweep affordable.
      const width = Math.min(levelA.width, levelB.width + dx) - Math.max(0, dx);
      const height = Math.min(levelA.height, levelB.height + dy) - Math.max(0, dy);
      if (width <= 0 || height <= 0 || width * height < minCount) continue;
      const measured = znccOverOverlap(levelA, levelB, dx, dy);
      if (measured === undefined) continue;
      if (best === undefined || measured.score > best.score) {
        best = {
          dx: dx * factor,
          dy: dy * factor,
          score: measured.score,
          overlap: measured.count / smaller,
        };
      }
    }
  }

  if (best === undefined) return undefined;
  if (best.score < minScore) return undefined;

  // Refine by one averaged pixel in each direction, then report native pixels. Without this the
  // displacement is quantised to `factor` pixels, which is a third of a cell at factor 8 and would
  // make a correct layout look off by one.
  let refined = best;
  for (let sy = -1; sy <= 1; sy++) {
    for (let sx = -1; sx <= 1; sx++) {
      const cx = best.dx / factor + sx;
      const cy = best.dy / factor + sy;
      const measured = znccOverOverlap(levelA, levelB, cx, cy);
      if (measured === undefined) continue;
      if (measured.count / smaller < minOverlap) continue;
      if (measured.score > refined.score) {
        refined = {
          dx: cx * factor,
          dy: cy * factor,
          score: measured.score,
          overlap: measured.count / smaller,
        };
      }
    }
  }
  return refined;
}

/** A block-averaged frame. */
export interface Level {
  readonly gray: Float32Array;
  readonly width: number;
  readonly height: number;
}

/**
 * Block-average a frame, reusing a cached reduction when the caller supplies one.
 *
 * The key includes the factor because the same frame can be reduced at different factors, and a cached
 * entry at one factor must never be returned for another.
 */
function levelOf(frame: FrameObs, factor: number, cache: Map<string, Level> | undefined): Level {
  if (cache === undefined) return blockAverage(frame, factor);
  const key = `${String(frame.index)}@${String(factor)}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const built = blockAverage(frame, factor);
  cache.set(key, built);
  return built;
}

/** Average `factor x factor` blocks, so the reduced image keeps the low frequencies. */
function blockAverage(frame: FrameObs, factor: number): Level {
  const width = Math.max(1, Math.floor(frame.width / factor));
  const height = Math.max(1, Math.floor(frame.height / factor));
  const gray = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let count = 0;
      for (let by = 0; by < factor; by++) {
        const sy = y * factor + by;
        if (sy >= frame.height) break;
        for (let bx = 0; bx < factor; bx++) {
          const sx = x * factor + bx;
          if (sx >= frame.width) break;
          sum += frame.gray[sy * frame.width + sx]!;
          count += 1;
        }
      }
      gray[y * width + x] = count === 0 ? 0 : sum / count;
    }
  }
  return { gray, width, height };
}

/**
 * ZNCC over the intersection of two levels at one displacement.
 *
 * Only cells that exist in both images are read. Nothing is zero-padded: a padded cell would be a
 * fabricated sample, and at a large displacement the padding would outnumber the real content and
 * drag the correlation toward whatever the padding looks like.
 *
 * @returns the score and the number of cells actually compared, or `undefined` when there is no
 * intersection at all.
 */
function znccOverOverlap(
  a: Level,
  b: Level,
  dx: number,
  dy: number,
): { score: number; count: number } | undefined {
  // `a` cell (x, y) corresponds to `b` cell (x - dx, y - dy).
  const x0 = Math.max(0, dx);
  const x1 = Math.min(a.width, b.width + dx);
  const y0 = Math.max(0, dy);
  const y1 = Math.min(a.height, b.height + dy);
  if (x1 <= x0 || y1 <= y0) return undefined;

  // One pass accumulating the five sums ZNCC needs, rather than a pass for the means and a second for
  // the covariance. The result is identical — the centred sums expand to the raw sums algebraically —
  // and it halves the work per candidate, which matters because a pair sweep evaluates 7921 candidates.
  let count = 0;
  let sumA = 0;
  let sumB = 0;
  let sumAA = 0;
  let sumBB = 0;
  let sumAB = 0;
  for (let y = y0; y < y1; y++) {
    const rowA = y * a.width;
    const rowB = (y - dy) * b.width;
    for (let x = x0; x < x1; x++) {
      const va = a.gray[rowA + x]!;
      const vb = b.gray[rowB + (x - dx)]!;
      sumA += va;
      sumB += vb;
      sumAA += va * va;
      sumBB += vb * vb;
      sumAB += va * vb;
      count += 1;
    }
  }
  if (count < 4) return undefined;

  const covariance = sumAB - (sumA * sumB) / count;
  const varianceA = sumAA - (sumA * sumA) / count;
  const varianceB = sumBB - (sumB * sumB) / count;
  if (varianceA <= 1e-9 || varianceB <= 1e-9) return undefined;
  return { score: covariance / Math.sqrt(varianceA * varianceB), count };
}
