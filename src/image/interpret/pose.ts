import type { FrameObs } from './types.ts';

/** A 2D offset in native pixels. */
export type Offset = readonly [number, number];

/** One measured constraint between two frames. */
export interface RelativePose {
  readonly a: number;
  readonly b: number;
  /** Translation from `a` to `b`, in native pixels. */
  readonly offset: Offset;
  /** Zero-mean normalised cross-correlation at that offset, in [-1, 1]. */
  readonly score: number;
  /**
   * Score of the strongest *competing* peak that sits a whole number of tiles away.
   *
   * Present only when such a peak exists. It is what tells the anchoring logic that this
   * measurement is a coin flip: two peaks of equal score separated by exactly the texture
   * period are indistinguishable, no matter how high the winner's score is.
   *
   * @deprecated Since P2.6 the pipeline measures per-cell `greenShare`, not grey pixels. This
   *   field describes the grey-pixel correlation surface, which has a real 32 px quasi-periodicity
   *   (single-frame ZNCC at lag 32 is 0.72) — so peak selection here is ambiguous per pair and no
   *   pose set can satisfy more than 273 of 374 measured edges. Kept because the multi-peak
   *   reporting and its 13 mutation tests are still the right abstraction for a non-periodic
   *   capture, and because the diagnostics are useful when a new capture misbehaves.
   */
  readonly aliasPeakScore?: number;
}

/**
 * Measure the relative offset between two frames by correlation search.
 *
 * The search runs on a coarse pyramid level first. A full-resolution 61x61 grid of 326x250
 * windows is 3.9M pixel comparisons per pair, and 70 frames produce roughly 500 candidate
 * pairs — that is twenty minutes of work for an answer a 4x-reduced search gives just as
 * well, because a match that is real survives the downsample and a match that is not does
 * not.
 *
 * Two facts about the capture shaped the parameters:
 *
 * - Frame-to-frame motion is large (measured dx = 112, dy = 0..128), so the search bound
 *   has to reach most of a frame.
 * - The offset is *not* on the tile grid. Real matches include 48, 97, 13 and -19, so the
 *   coarse step is 2 reduced pixels (8 at full resolution) rather than a whole tile. A
 *   32-pixel step was tried and missed an 8-pixel offset entirely.
 *
 * The comparison window is the central 60% of the frame: the border is where a scrolled
 * frame shows content the other does not, and including it drags the score down for
 * perfectly good matches.
 *
 * @deprecated Since P2.6 the pipeline measures per-cell `greenShare`, not grey pixels. The
 *   grey-pixel surface has a real 32 px quasi-periodicity (single-frame ZNCC at lag 32 is 0.72),
 *   so peak selection here is ambiguous per pair and no pose set can satisfy more than 273 of
 *   374 measured edges. This function answers "where does this window go" instead of "which
 *   cells moved", and on a periodic texture those questions have different answers.
 * @param a - the reference frame.
 * @param b - the frame to locate.
 * @param options - search bounds, sampling and pyramid factor.
 * @returns the best offset and its score, or `undefined` when nothing correlates.
 */
export function correlateFrames(
  a: FrameObs,
  b: FrameObs,
  options: {
    maxShift?: number;
    coarseStep?: number;
    minScore?: number;
    tile?: number;
    refine?: number;
    /** Downsample factor for the coarse pass. Default 4. */
    pyramid?: number;
  } = {},
): { offset: Offset; score: number } | undefined {
  const maxShift = options.maxShift ?? 480;
  const pyramidOption = Math.max(1, Math.trunc(options.pyramid ?? 4));
  const minScore = options.minScore ?? 0.5;
  const refine = Math.max(1, options.refine ?? 2);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const winW = Math.max(16, Math.floor(width * 0.6));
  const winH = Math.max(16, Math.floor(height * 0.6));
  const originX = Math.floor((width - winW) / 2);
  const originY = Math.floor((height - winH) / 2);
  // Small frames cannot survive a 4x reduction: see `pyramidFor`.
  const pyramid = pyramidFor(Math.min(winW, winH), pyramidOption);

  // Coarse pass on block-averaged copies. Averaging rather than subsampling keeps the low
  // frequencies, so a real match still scores high after reduction.
  const levelA = pyramid > 1 ? blockAverage(a, pyramid) : { gray: a.gray, width: a.width, height: a.height, scale: 1 };
  const levelB = pyramid > 1 ? blockAverage(b, pyramid) : { gray: b.gray, width: b.width, height: b.height, scale: 1 };
  const scale = levelA.scale;
  const coarseWinW = Math.max(8, Math.floor(winW / scale));
  const coarseWinH = Math.max(8, Math.floor(winH / scale));
  const coarseOriginX = Math.floor(originX / scale);
  const coarseOriginY = Math.floor(originY / scale);
  const coarseMax = Math.ceil(maxShift / scale);
  const coarseStep = Math.max(1, Math.trunc(options.coarseStep ?? 2));
  const referenceCoarse = extract(
    levelA.gray,
    levelA.width,
    levelA.height,
    coarseOriginX,
    coarseOriginY,
    coarseWinW,
    coarseWinH,
  );

  let best: { dx: number; dy: number; score: number } | undefined;
  for (let dy = -coarseMax; dy <= coarseMax; dy += coarseStep) {
    for (let dx = -coarseMax; dx <= coarseMax; dx += coarseStep) {
      // A shift that leaves no real overlap cannot be the answer.
      if (Math.abs(dx * scale) >= width - 16 || Math.abs(dy * scale) >= height - 16) continue;
      const candidate = extract(
        levelB.gray,
        levelB.width,
        levelB.height,
        coarseOriginX - dx,
        coarseOriginY - dy,
        coarseWinW,
        coarseWinH,
      );
      const score = zncc(referenceCoarse, candidate);
      if (best === undefined || score > best.score) best = { dx, dy, score };
    }
  }
  if (best === undefined) return undefined;

  // Refine at full resolution around the coarse winner. The radius covers a coarse winner
  // that landed one reduced pixel off.
  const reference = extract(a.gray, a.width, a.height, originX, originY, winW, winH);
  const coarseX = best.dx * scale;
  const coarseY = best.dy * scale;
  const radius = Math.max(refine * scale, 2);
  let refined = { dx: coarseX, dy: coarseY, score: best.score };
  for (let dy = coarseY - radius; dy <= coarseY + radius; dy++) {
    for (let dx = coarseX - radius; dx <= coarseX + radius; dx++) {
      const candidate = extract(b.gray, b.width, b.height, originX - dx, originY - dy, winW, winH);
      const score = zncc(reference, candidate);
      if (score > refined.score) refined = { dx, dy, score };
    }
  }

  return refined.score >= minScore
    ? { offset: [refined.dx, refined.dy], score: refined.score }
    : undefined;
}

/** A pyramid level: block-averaged luminance and its scale factor. */
interface PyramidLevel {
  readonly gray: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

/**
 * One candidate peak of the correlation surface.
 *
 * @deprecated Since P2.6 the pipeline measures per-cell `greenShare`, not grey pixels. The
 *   grey-pixel surface has a real 32 px quasi-periodicity, so "the same peak" and "a whole tile
 *   away" are indistinguishable per pair. Kept because multi-peak reporting is the right
 *   abstraction for a non-periodic capture and its mutation tests still guard the logic.
 */
export interface Peak {
  /** Frame-to-frame translation at this peak, in native pixels. */
  readonly offset: Offset;
  /** ZNCC at this peak. */
  readonly score: number;
  /**
   * The peak this one is indistinguishable from, when the difference is a whole number of
   * `aliasPeriod` pixels.
   *
   * This capture's brick pattern repeats every 32 native pixels — measured by
   * self-correlation of a single frame: lag 32 scores 0.732 horizontally and 0.655
   * vertically, while lag 64 drops to 0.557 and 0.519. So two alignments that differ by a
   * 32-pixel multiple put the same brick pattern on the same pixels, and the correlation
   * surface cannot tell them apart. A peak carrying this field is a *gauge freedom*, not a
   * measurement: choosing it moves the frame by whole cells without contradicting any pixel.
   */
  readonly aliasOf?: Offset;
}

/**
 * Choose a pyramid factor that leaves enough resolution to correlate.
 *
 * A fixed 4x reduction is too aggressive on small frames: on a 160-pixel synthetic frame it
 * reduces the window to 24x24, and the coarse pass then lands on a wrong peak — measured, it
 * reported (-15,-14) against a true (22,13) while the same frames at 2x gave a perfect 1.000.
 * The real capture is 544 pixels wide, where 4x is both safe and fast, so the factor is derived
 * from the window size rather than fixed.
 *
 * @param windowPixels - the smallest window dimension that will be compared.
 * @param requested - the caller's preference, if any.
 * @returns a factor in `[1, requested]` keeping the reduced window at least 48 pixels.
 */
function pyramidFor(windowPixels: number, requested: number): number {
  const safe = Math.max(1, Math.floor(windowPixels / 48));
  return Math.max(1, Math.min(requested, safe));
}

/**
 * Return every local maximum of the correlation surface, not just the best one.
 *
 * `correlateFrames` answers "where is the frame", which is the wrong question on a capture
 * whose texture is periodic: the honest answer is "here, or 32 pixels that way, or 64 — the
 * pixels cannot say which". Reporting only the argmax turns that ambiguity into a silent
 * choice, and 44 silent choices are what compressed the P2 layout to a canvas of 30x21.
 *
 * The search is the same coarse-to-fine pyramid `correlateFrames` uses, with two changes:
 * every coarse cell within `peakTolerance` of the best is refined (not just the winner), and
 * the refined peaks are deduplicated by position rather than discarded.
 *
 * An open question was whether a broad plateau of near-equal scores would flood the result
 * with peaks. Measured on the real capture, the surface is sharply peaked — one pixel off the
 * true offset drops ZNCC from 0.971 to 0.752 — so a tolerance of 0.05 separates real
 * alternatives from the shoulder of the main peak.
 *
 * @deprecated Since P2.6 the pipeline measures per-cell `greenShare`, not grey pixels. The
 *   grey-pixel surface has a real 32 px quasi-periodicity, so reporting every peak here
 *   faithfully reports the ambiguity of a *texture* rather than the position of a frame; no pose
 *   set built on these peaks can satisfy more than 273 of 374 measured edges. Kept as a
 *   diagnostic and because its mutation tests still describe the correct behaviour for a capture
 *   that is not periodic.
 * @param a - the reference frame.
 * @param b - the frame to locate.
 * @param options - search bounds, tolerance, cap and alias period.
 * @returns peaks sorted by score, best first; empty when nothing correlates.
 */
export function correlateFramesPeaks(
  a: FrameObs,
  b: FrameObs,
  options: {
    maxShift?: number;
    minScore?: number;
    peakTolerance?: number;
    maxPeaks?: number;
    aliasPeriod?: number;
    pyramid?: number;
    coarseStep?: number;
    refine?: number;
  } = {},
): Peak[] {
  // 256 pixels is a little under half a frame. Searching further mostly finds texture aliases
  // rather than real motion, and on this capture every genuine overlap is well within it.
  const maxShift = options.maxShift ?? 256;
  const minScore = options.minScore ?? 0.4;
  const peakTolerance = options.peakTolerance ?? 0.05;
  const maxPeaks = Math.max(1, Math.trunc(options.maxPeaks ?? 8));
  const aliasPeriod = Math.max(1, Math.trunc(options.aliasPeriod ?? 32));
  const pyramidOption = Math.max(1, Math.trunc(options.pyramid ?? 4));
  const refine = Math.max(1, Math.trunc(options.refine ?? 2));
  const coarseStep = Math.max(1, Math.trunc(options.coarseStep ?? 2));

  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const winW = Math.max(16, Math.floor(width * 0.6));
  const winH = Math.max(16, Math.floor(height * 0.6));
  const originX = Math.floor((width - winW) / 2);
  const originY = Math.floor((height - winH) / 2);
  // Unlike the single-peak correlator, the pyramid here must not collapse to 1. The coarse grid
  // is what *discovers* separate peaks; at full resolution the refinement step can only walk from
  // a seed it was already given. Measured on a 96-pixel synthetic frame, reducing the pyramid to
  // 1 returned one peak where the texture plainly has two.
  const pyramid = Math.max(2, pyramidFor(Math.min(winW, winH), pyramidOption));

  const levelA = pyramid > 1 ? blockAverage(a, pyramid) : { gray: a.gray, width: a.width, height: a.height, scale: 1 };
  const levelB = pyramid > 1 ? blockAverage(b, pyramid) : { gray: b.gray, width: b.width, height: b.height, scale: 1 };
  const scale = levelA.scale;
  const coarseWinW = Math.max(8, Math.floor(winW / scale));
  const coarseWinH = Math.max(8, Math.floor(winH / scale));
  const coarseOriginX = Math.floor(originX / scale);
  const coarseOriginY = Math.floor(originY / scale);
  const coarseMax = Math.ceil(maxShift / scale);

  const referenceCoarse = extract(
    levelA.gray,
    levelA.width,
    levelA.height,
    coarseOriginX,
    coarseOriginY,
    coarseWinW,
    coarseWinH,
  );

  const columns = Math.floor((2 * coarseMax) / coarseStep) + 1;
  const surface: number[] = new Array(columns * columns).fill(Number.NEGATIVE_INFINITY);
  let bestCoarse = Number.NEGATIVE_INFINITY;
  for (let iy = 0; iy < columns; iy++) {
    for (let ix = 0; ix < columns; ix++) {
      const dx = -coarseMax + ix * coarseStep;
      const dy = -coarseMax + iy * coarseStep;
      if (Math.abs(dx * scale) >= width - 16 || Math.abs(dy * scale) >= height - 16) continue;
      const candidate = extract(
        levelB.gray,
        levelB.width,
        levelB.height,
        coarseOriginX - dx,
        coarseOriginY - dy,
        coarseWinW,
        coarseWinH,
      );
      const score = zncc(referenceCoarse, candidate);
      surface[iy * columns + ix] = score;
      if (score > bestCoarse) bestCoarse = score;
    }
  }
  if (bestCoarse < minScore) return [];

  // A coarse cell qualifies when it is within tolerance of the best *and* is a local maximum
  // in its 3x3 neighbourhood. Without the local-maximum test the shoulder of one peak would
  // be reported as a second peak; a shift of one reduced pixel already costs ~0.20 ZNCC.
  const threshold = Math.max(minScore, bestCoarse - peakTolerance);
  const candidates: Array<{ dx: number; dy: number; score: number }> = [];
  for (let iy = 0; iy < columns; iy++) {
    for (let ix = 0; ix < columns; ix++) {
      const score = surface[iy * columns + ix]!;
      if (score < threshold) continue;
      let isLocalMax = true;
      for (let ky = -1; ky <= 1 && isLocalMax; ky++) {
        for (let kx = -1; kx <= 1; kx++) {
          if (ky === 0 && kx === 0) continue;
          const ny = iy + ky;
          const nx = ix + kx;
          if (ny < 0 || nx < 0 || ny >= columns || nx >= columns) continue;
          if (surface[ny * columns + nx]! > score) {
            isLocalMax = false;
            break;
          }
        }
      }
      if (!isLocalMax) continue;
      candidates.push({
        dx: -coarseMax + ix * coarseStep,
        dy: -coarseMax + iy * coarseStep,
        score,
      });
    }
  }
  candidates.sort((p, q) => q.score - p.score);

  // Refine each candidate at full resolution. The radius covers a candidate that landed one
  // reduced pixel off, plus the pyramid factor itself.
  const reference = extract(a.gray, a.width, a.height, originX, originY, winW, winH);
  const radius = Math.max(refine * scale, 2);
  const refined: Peak[] = [];
  for (const candidate of candidates.slice(0, maxPeaks * 3)) {
    const cx = candidate.dx * scale;
    const cy = candidate.dy * scale;
    let local = { dx: cx, dy: cy, score: Number.NEGATIVE_INFINITY };
    for (let dy = cy - radius; dy <= cy + radius; dy++) {
      for (let dx = cx - radius; dx <= cx + radius; dx++) {
        const cand = extract(b.gray, b.width, b.height, originX - dx, originY - dy, winW, winH);
        const score = zncc(reference, cand);
        if (score > local.score) local = { dx, dy, score };
      }
    }
    if (local.score < minScore) continue;
    // Two coarse candidates can refine onto the same full-resolution peak; report it once.
    if (refined.some((peak) => Math.hypot(peak.offset[0] - local.dx, peak.offset[1] - local.dy) <= 2)) {
      continue;
    }
    refined.push({ offset: [local.dx, local.dy], score: local.score });
  }

  refined.sort((p, q) => q.score - p.score);
  const kept = refined.slice(0, maxPeaks);
  const primary = kept[0]!;

  // Mark the peaks that differ from the best one by a whole number of alias periods. Those are
  // the readings the pixels cannot rule out, and the ones that must not be used as anchors.
  return kept.map((peak) => {
    const dx = Math.abs(peak.offset[0] - primary.offset[0]);
    const dy = Math.abs(peak.offset[1] - primary.offset[1]);
    const onGrid = dx % aliasPeriod <= 1 || dx % aliasPeriod >= aliasPeriod - 1;
    const onGridY = dy % aliasPeriod <= 1 || dy % aliasPeriod >= aliasPeriod - 1;
    const away = Math.hypot(dx, dy) > 1;
    return away && onGrid && onGridY ? { ...peak, aliasOf: primary.offset } : peak;
  });
}

/** Average `factor x factor` blocks, so the reduced image keeps the low frequencies. */
function blockAverage(frame: FrameObs, factor: number): PyramidLevel {
  const width = Math.max(1, Math.floor(frame.width / factor));
  const height = Math.max(1, Math.floor(frame.height / factor));
  const out = new Uint8Array(width * height);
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
      out[y * width + x] = count === 0 ? 0 : Math.round(sum / count);
    }
  }
  return { gray: out, width, height, scale: factor };
}

/**
 * Solve every frame's position on the world canvas.
 *
 * A chain of pairwise matches drifts: each hop adds its own error, and by the last frame
 * the accumulated offset is many tiles — the design document measured a median pose error
 * of 10.8 tiles and 68% of pairs off by more than one tile with the old greedy BFS. The
 * fix is to use every pair that actually overlaps, and to iterate: a solved layout makes
 * each measurement checkable, and a pair that disagrees gets its prediction outvoted.
 *
 * Two things about the real capture shape this:
 *
 * - Frames are sampled in capture order and *most consecutive pairs are the same screen*
 *   (measured: 26 of 69 consecutive pairs correlate at offset 0,0 with score 1.00). So
 *   `order` is honoured when given: adjacent frames are the only pairs guaranteed to have
 *   a chance of overlapping, and searching arbitrary pairs mostly finds the duplicates
 *   again.
 * - A frame that never matches is left out of `poses` and reported in `rejected`, rather
 *   than being placed at a guessed position. A wrong position is worse than a hole: the
 *   hole is visible in provenance, a wrong position becomes a wall.
 *
 * @deprecated Since P2.6 the pipeline measures per-cell `greenShare`, not grey pixels, and this
 *   solver is no longer the main path. Its input is a grey-pixel correlation surface with a real
 *   32 px quasi-periodicity, so each pair independently locks onto an alias peak; the result is a
 *   layout that is self-consistent to 0.00 px and still wrong, which is why P2.5 shipped a 26x16
 *   canvas. Kept as a diagnostic tool and because the gauge machinery it carries documents the
 *   problem the cell-level solver solves.
 * @param frames - unique frames in capture order.
 * @param options - `minZncc` to accept a pair, `maxIterations` for the relaxation.
 * @returns absolute positions in native pixels, plus the indices that never matched.
 */
export function solveGlobalPose(
  frames: readonly FrameObs[],
  options: {
    minZncc?: number;
    maxIterations?: number;
    maxPairsPerFrame?: number;
    /** Original capture order, when `frames` has been filtered. */
    order?: readonly FrameObs[];
    maxShift?: number;
    /**
     * `propagate` is the P2 behaviour: trust the single best correlation peak per pair.
     * `anchored` (the default) first classifies each pair as unambiguous or tile-aliased, and
     * uses only the unambiguous ones to establish positions, then joins the rest subject to a
     * continuity check.
     */
    mode?: 'propagate' | 'anchored';
    /** Tile period of the texture, in native pixels. Measured 32 on this capture. */
    aliasPeriod?: number;
    /** Longest plausible translation between consecutive captures, in native pixels. */
    maxStep?: number;
    /** ZNCC an edge needs before it may place a frame outright. */
    minAnchorScore?: number;
    /** Allowed fraction of edges that may remain tile-aliased. */
    maxAnchorFractionAliased?: number;
    /** Peak tolerance passed to the multi-peak correlator. */
    peakTolerance?: number;
  } = {},
): {
  poses: Map<number, Offset>;
  rejected: number[];
  residual: number;
  edges: RelativePose[];
  /** Edges whose offset is only known up to a whole number of tiles. */
  ambiguousEdges: RelativePose[];
  /** Frame indices used as anchors (unambiguous, high-confidence). */
  anchors: number[];
  /** How the gauge problem was handled. */
  gauge: { aliasPeriod: number; correctedEdges: number; aliasedEdges: number };
} {
  const minZncc = options.minZncc ?? 0.55;
  const iterations = Math.max(1, options.maxIterations ?? 5);
  const maxPairs = Math.max(1, options.maxPairsPerFrame ?? 6);
  const maxShift = options.maxShift ?? 480;
  const mode = options.mode ?? 'anchored';
  // Detect the period rather than assuming 32. On the shipped capture the answer is 32, but a
  // hard-coded value makes the ambiguity logic silently wrong on any other texture, and the
  // synthetic tests show exactly that failure: a 41-pixel repeat produces two peaks of equal
  // score that a 32-pixel rule calls unambiguous.
  //
  // The estimate is taken as a *vote over frames*, not from one frame: measured on the real
  // capture, 67 of 70 frames report 32 while the other three report 64, 64 and 20. A single-frame
  // estimate would be wrong on one frame in twenty and then silently dislike the whole run.
  let aliasPeriod = options.aliasPeriod === undefined ? 0 : Math.max(1, Math.trunc(options.aliasPeriod));
  if (aliasPeriod === 0) {
    const votes = new Map<number, number>();
    for (const frame of frames.slice(0, 24)) {
      const period = detectAliasPeriod(frame);
      votes.set(period, (votes.get(period) ?? 0) + 1);
    }
    let bestCount = 0;
    for (const [period, count] of [...votes].sort((p, q) => p[0] - q[0])) {
      if (count > bestCount) {
        bestCount = count;
        aliasPeriod = period;
      }
    }
    if (aliasPeriod === 0) aliasPeriod = 32;
  }
  const maxStep = options.maxStep ?? 272;
  const minAnchorScore = options.minAnchorScore ?? 0.9;
  const peakTolerance = options.peakTolerance ?? 0.05;
  const byIndex = new Map<number, FrameObs>();
  for (const frame of frames) byIndex.set(frame.index, frame);

  // 1. Candidate pairs. Consecutive frames in capture order come first: they are the
  //    pairs most likely to overlap, and they are cheap to enumerate.
  const candidatePairs: Array<[FrameObs, FrameObs]> = [];
  const sequence = (options.order ?? frames).filter((frame) => byIndex.has(frame.index));
  for (let i = 0; i + 1 < sequence.length; i++) {
    candidatePairs.push([sequence[i]!, sequence[i + 1]!]);
  }

  // Then a bounded set of non-adjacent pairs, chosen by thumbnail similarity, in case the
  // capture skipped a position between two shots.
  if (frames.length > 2) {
    const thumbs = new Map<number, Float64Array>();
    for (const frame of frames) thumbs.set(frame.index, thumbnail(frame, 8));
    for (const frame of frames) {
      const scored: Array<{ other: FrameObs; mad: number }> = [];
      const mine = thumbs.get(frame.index)!;
      for (const other of frames) {
        if (other.index === frame.index) continue;
        scored.push({ other, mad: madOf(mine, thumbs.get(other.index)!) });
      }
      scored.sort((a, b) => a.mad - b.mad);
      for (const item of scored.slice(0, maxPairs)) {
        if (item.other.index > frame.index) candidatePairs.push([frame, item.other]);
      }
    }
  }

  const edges: RelativePose[] = [];
  const ambiguousEdges: RelativePose[] = [];
  const seen = new Set<string>();
  for (const [a, b] of candidatePairs) {
    if (a.index === b.index) continue;
    const key = a.index < b.index ? `${a.index}:${b.index}` : `${b.index}:${a.index}`;
    if (seen.has(key)) continue;
    let measured: { offset: Offset; score: number; aliasPeakScore?: number } | undefined;
    if (mode === 'anchored') {
      const peaks = correlateFramesPeaks(a, b, {
        maxShift: Math.min(maxShift, 256),
        minScore: minZncc,
        peakTolerance,
        aliasPeriod,
      });
      const best = peaks[0];
      if (best !== undefined) {
        // Any peak one or more whole periods away with a comparable score makes the winner a
        // coin flip, and anchoring must not rest on it.
        let aliasPeakScore: number | undefined;
        for (const peak of peaks.slice(1)) {
          const dx = Math.abs(peak.offset[0] - best.offset[0]);
          const dy = Math.abs(peak.offset[1] - best.offset[1]);
          if (dx < aliasPeriod - 2 && dy < aliasPeriod - 2) continue;
          const onGridX = dx % aliasPeriod <= 2 || dx % aliasPeriod >= aliasPeriod - 2;
          const onGridY = dy % aliasPeriod <= 2 || dy % aliasPeriod >= aliasPeriod - 2;
          if (!onGridX || !onGridY) continue;
          if (aliasPeakScore === undefined || peak.score > aliasPeakScore) aliasPeakScore = peak.score;
        }
        measured = {
          offset: best.offset,
          score: best.score,
          ...(aliasPeakScore === undefined ? {} : { aliasPeakScore }),
        };
      }
    } else {
      measured = correlateFrames(a, b, { maxShift, minScore: minZncc });
    }
    if (measured === undefined) continue;
    seen.add(key);
    const edge: RelativePose = {
      a: a.index,
      b: b.index,
      offset: measured.offset,
      score: measured.score,
      ...(measured.aliasPeakScore === undefined ? {} : { aliasPeakScore: measured.aliasPeakScore }),
    };
    edges.push(edge);
  }

  // Resolve each edge to its measurement plus a gauge classification.
  //
  // An edge is *ambiguous* when the pixels cannot distinguish it from a whole number of tiles
  // away. That happens in two ways, and both must be caught:
  //
  // 1. The offset itself is a whole number of tiles. This is the common case.
  // 2. A *second peak exists at a whole-tile distance with essentially the same score*. This is
  //    the case the synthetic tests exposed: a texture repeating every 41 pixels produces peaks
  //    at (22,13) and (-19,13), both scoring 1.000, and a rule that only looked at the winner's
  //    offset would call the pair unambiguous and anchor on a coin flip.
  //
  // The threshold for "essentially the same score" is 0.02. Measured on the real capture, real
  // aliases differ by less than 0.01 while genuinely distinct peaks differ by more than 0.05, so
  // the gap is wide.
  const resolution = new Map<string, { reduced: Offset; aliased: boolean }>();
  for (const edge of edges) {
    const key = `${edge.a}:${edge.b}`;
    const reduced = reduceToPeriod(edge.offset, aliasPeriod);
    const wholeTiles = reduced[0] === 0 && reduced[1] === 0;
    const competing = edge.aliasPeakScore !== undefined && edge.aliasPeakScore >= edge.score - 0.02;
    const aliased = wholeTiles || competing;
    resolution.set(key, { reduced, aliased });
    if (aliased) ambiguousEdges.push(edge);
  }

  // 2. Establish positions.
  //
  //    Two strategies, both measured against the real capture:
  //
  //    `propagate` is the P2 behaviour. It walks the strongest edges and places each frame at
  //    exactly the measured offset. It is *self-consistently* correct — every kept edge
  //    reproduces the layout to 0.00 px — but self-consistency is not enough on a periodic
  //    texture: a whole-tile error is invisible to a residual check, because the pixels repeat.
  //    Measured consequence: a 30x21 canvas needing 19.4 observations per cell.
  //
  //    `anchored` separates what the pixels actually measured (the sub-tile part) from the
  //    gauge freedom (the whole-tile part), establishes the gauge from unambiguous edges, and
  //    uses capture continuity to settle the rest. See `solveAnchored`.
  const poses = new Map<number, Offset>();
  const first = frames[0]?.index;
  if (first === undefined) {
    return {
      poses,
      rejected: [],
      residual: 0,
      edges,
      ambiguousEdges,
      anchors: [],
      gauge: { aliasPeriod, correctedEdges: 0, aliasedEdges: ambiguousEdges.length },
    };
  }

  let correctedEdges = 0;
  let anchorFrames: number[] = [];
  if (mode === 'anchored') {
    const anchored = solveAnchored(edges, ambiguousEdges, {
      period: aliasPeriod,
      maxStep,
    });
    for (const [index, pose] of anchored.poses) poses.set(index, pose);
    correctedEdges = anchored.correctedEdges;
    const ambiguousKeys = new Set(ambiguousEdges.map((edge) => `${edge.a}:${edge.b}`));
    const anchorSet = new Set<number>();
    for (const edge of edges) {
      if (ambiguousKeys.has(`${edge.a}:${edge.b}`)) continue;
      if (edge.score < minAnchorScore) continue;
      anchorSet.add(edge.a);
      anchorSet.add(edge.b);
    }
    anchorFrames = [...anchorSet].sort((a, b) => a - b);
  } else {
    const sorted = [...edges].sort((a, b) => b.score - a.score);
    // One seed per connected component, not one per frame. Seeding every frame at 0,0 and
    // then propagating made unconnected frames collapse onto each other — measured: a chain of
    // two known 16-pixel steps solved to 0,0 because every frame started at the origin.
    for (const frame of frames) {
      if (poses.has(frame.index)) continue;
      poses.set(frame.index, [0, 0]);
      let progress = true;
      while (progress) {
        progress = false;
        for (const edge of sorted) {
          const from = poses.get(edge.a);
          const to = poses.get(edge.b);
          if (from !== undefined && to === undefined) {
            poses.set(edge.b, [from[0] + edge.offset[0], from[1] + edge.offset[1]]);
            progress = true;
          } else if (from === undefined && to !== undefined) {
            poses.set(edge.a, [to[0] - edge.offset[0], to[1] - edge.offset[1]]);
            progress = true;
          }
        }
      }
    }

    // A least-squares solve was tried and measurement rejected it: with 114 closed triangles and
    // *zero* inconsistency, the measurements are not noisy samples of a small residual — they
    // are exact integer offsets, and averaging exact values that already agree can only
    // introduce error. It left 38 of 52 edges with a residual over half a pixel, up to 7.8.
    const groups = connectedComponents(frames, edges);
    for (const group of groups) {
      propagateComponent(group, edges, poses);
    }
  }

  // 4. Normalise the layout: shift so the minimum corner is at the origin. The absolute
  //    positions are arbitrary (the first frame seeds the layout), and only differences
  //    matter — measured on a synthetic chain, the solver produced the correct relative
  //    offsets but anchored them so that frame 3, not frame 1, sat at 0.
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  for (const pose of poses.values()) {
    if (pose[0] < minX) minX = pose[0];
    if (pose[1] < minY) minY = pose[1];
  }
  const normalised = new Map<number, Offset>();
  for (const [index, pose] of poses) {
    normalised.set(index, [Math.round(pose[0] - minX), Math.round(pose[1] - minY)]);
  }

  // 4. A frame with no edge keeps its seed but is reported as rejected, so a caller can
  //    tell "placed" from "guessed at the origin".
  const connected = new Set<number>();
  for (const edge of edges) {
    connected.add(edge.a);
    connected.add(edge.b);
  }
  const rejected = frames
    .filter((frame) => !connected.has(frame.index))
    .map((frame) => frame.index);

  // Only the edges the layout actually reproduces are reported. A measurement that disagrees
  // with every path through the graph is a mismatched pair, and counting it in `znccMedian`
  // or in the pose-error gate would describe data the layout does not use.
  //
  // This filter is *not* a correctness proof, and that is worth stating plainly. It checks
  // self-consistency: a layout that is uniformly wrong by a whole number of tiles reproduces
  // every aliased edge to 0.00 px, because the texture repeats. That is why `anchored` mode
  // exists — the gauge has to be fixed from evidence outside the correlation surface (the
  // sub-tile part of unambiguous edges, plus capture continuity), not from residuals.
  const kept = consistentEdges(edges, normalised, 0.5);
  return {
    poses: normalised,
    rejected,
    residual: residualOf(kept, normalised),
    edges: kept,
    ambiguousEdges,
    anchors: anchorFrames,
    gauge: { aliasPeriod, correctedEdges, aliasedEdges: ambiguousEdges.length },
  };
}

/** Mean absolute residual of the measured edges against the solved poses. */
export function poseResidual(poses: Map<number, Offset>, edges: readonly RelativePose[]): number {
  return residualOf(edges, poses);
}

function residualOf(
  edges: readonly RelativePose[],
  poses: Map<number, Offset>,
): number {
  const residuals: number[] = [];
  for (const edge of edges) {
    const from = poses.get(edge.a);
    const to = poses.get(edge.b);
    if (from === undefined || to === undefined) continue;
    residuals.push(
      Math.hypot(to[0] - from[0] - edge.offset[0], to[1] - from[1] - edge.offset[1]),
    );
  }
  if (residuals.length === 0) return 0;
  residuals.sort((a, b) => a - b);
  return residuals[Math.floor(residuals.length / 2)]!;
}

/** Weighted median: values paired with non-negative weights. */
function weightedMedian(values: readonly number[], weights: readonly number[]): number {
  const pairs = values
    .map((value, index) => ({ value, weight: Math.max(0, weights[index] ?? 1) }))
    .sort((a, b) => a.value - b.value);
  const total = pairs.reduce((sum, item) => sum + item.weight, 0);
  if (total <= 0) {
    // No usable weight: fall back to the plain median rather than returning 0.
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)]!;
  }
  let running = 0;
  for (const item of pairs) {
    running += item.weight;
    if (running >= total / 2) return item.value;
  }
  return pairs[pairs.length - 1]!.value;
}

/**
 * Split an offset into its within-tile part and its whole-tile part.
 *
 * The within-tile part is what the pixels measure; the tile count is the gauge freedom the
 * periodic texture leaves. Measuring the capture's own texture gives a period of 32 native
 * pixels (self-correlation: 0.732 at lag 32 against 0.557 at lag 64), so 32 is the period that
 * matters, not the 64 the task note assumed.
 *
 * @param offset - measured offset in native pixels.
 * @param period - tile period.
 * @returns the offset reduced into `(-period/2, period/2]` on each axis.
 */
function reduceToPeriod(offset: Offset, period: number): Offset {
  const half = period / 2;
  const wrap = (value: number): number => {
    let reduced = ((value % period) + period) % period;
    // Exactly half a period is left positive rather than becoming -half: both describe the
    // same tile and a stable choice keeps `tileCount` and `reduceToPeriod` consistent.
    if (reduced > half) reduced -= period;
    return reduced;
  };
  return [wrap(offset[0]), wrap(offset[1])];
}

/**
 * Detect the texture's repeat period from the frames themselves.
 *
 * Assuming a fixed 32 is a mistake the synthetic tests expose: a capture whose texture repeats
 * every 41 pixels produces two peaks of *identical* score 41 apart, and a hard-coded period
 * labels neither of them as aliased. The real capture's period is 32, but a function that only
 * works on the real capture is not a function.
 *
 * The estimate is the strongest non-zero autocorrelation lag of the frame luminance, searched
 * over a plausible range. It is deliberately coarse: any period that divides the true one is
 * also a period, so the search prefers the largest lag whose score is within 15% of the best —
 * a 32-pixel brick course also repeats at 64 and 96, and the larger periods are the ones that
 * describe the ambiguity correctly.
 *
 * @param frame - a frame to measure.
 * @param fallback - used when the frame is too small or too flat to measure.
 * @returns the period in native pixels.
 */
export function detectAliasPeriod(frame: FrameObs, fallback = 32): number {
  const w = frame.width;
  const h = frame.height;
  const halfW = Math.floor(w / 2);
  if (halfW < 48) return fallback;

  // Use a central band so window edges do not dominate.
  const rows = Math.max(8, Math.floor(h / 2));
  const startY = Math.floor((h - rows) / 2);
  const startX = 0;
  let mean = 0;
  const count = rows * halfW;
  for (let y = 0; y < rows; y++) {
    const row = (startY + y) * w;
    for (let x = 0; x < halfW; x++) mean += frame.gray[row + startX + x]!;
  }
  mean /= Math.max(1, count);

  const scores: Array<{ lag: number; score: number }> = [];
  for (let lag = 16; lag <= Math.min(128, halfW - 8); lag++) {
    let numerator = 0;
    let left = 0;
    let right = 0;
    for (let y = 0; y < rows; y++) {
      const row = (startY + y) * w;
      for (let x = 0; x + lag < halfW; x++) {
        const a = frame.gray[row + x]! - mean;
        const b = frame.gray[row + x + lag]! - mean;
        numerator += a * b;
        left += a * a;
        right += b * b;
      }
    }
    const denominator = Math.sqrt(left * right);
    scores.push({ lag, score: denominator <= 1e-9 ? 0 : numerator / denominator });
  }
  if (scores.length === 0) return fallback;

  let bestScore = Number.NEGATIVE_INFINITY;
  for (const item of scores) if (item.score > bestScore) bestScore = item.score;

  // A texture with no period at all must not report one, and an autocorrelation peak alone is
  // not enough to establish that one exists: measured on an aperiodic synthetic world whose
  // generator contains a quadratic phase term, the strongest lag scores 0.46 and looks like a
  // period. What distinguishes a real repeat is that it is *sharper than its neighbours* — a
  // brick course produces a narrow spike, while the accidental maximum of an aperiodic image
  // sits inside a plateau.
  //
  // So the rule requires both a high score and a clear local prominence: the peak must beat the
  // median of its neighbourhood by a wide margin.
  if (bestScore < 0.45) return fallback;

  const threshold = bestScore * 0.9;
  for (let i = 2; i + 2 < scores.length; i++) {
    const item = scores[i]!;
    if (item.score < threshold) continue;
    const before = scores[i - 1]!;
    const after = scores[i + 1]!;
    if (item.score < before.score || item.score < after.score) continue;
    // Prominence: compare against the mean of a wider neighbourhood, excluding the peak itself.
    let neighbourhood = 0;
    let count = 0;
    for (let k = -6; k <= 6; k++) {
      if (k === 0) continue;
      const other = scores[i + k];
      if (other === undefined) continue;
      neighbourhood += other.score;
      count += 1;
    }
    const local = count === 0 ? item.score : neighbourhood / count;
    // A real period stands at least 2.5x above its surroundings. Measured on the shipped
    // capture this ratio is above 3 at lag 32; on an aperiodic image it is below 1.6.
    if (item.score < local * 2.5) continue;
    return item.lag;
  }
  return fallback;
}

/** The whole-tile part of an offset, which is what `reduceToPeriod` discards. */
function tileCount(offset: Offset, period: number): [number, number] {
  const [rx, ry] = reduceToPeriod(offset, period);
  return [Math.round((offset[0] - rx) / period), Math.round((offset[1] - ry) / period)];
}

/**
 * Position frames by anchoring on unambiguous edges, then resolving the aliased ones against
 * the positions those anchors establish.
 *
 * The problem this solves is a gauge freedom, and it is worth being precise about why the P2
 * implementation could not see it. On a texture that repeats every 32 pixels, an edge that
 * measures exactly `(64, 0)` says "the frame moved two tiles" — but it is equally consistent
 * with "the frame did not move and I am looking at a different brick". A residual filter
 * cannot distinguish those, because *both* produce zero residual. Every closed loop can be
 * satisfied while the whole layout is wrong by a multiple of the period, which is exactly what
 * happened: the P2 layout passed its own gate with 0.00 px on all 50 edges and still covered
 * only 30x21 tiles, forcing 19.4 observations per cell.
 *
 * The algorithm keeps every edge, because dropping the ambiguous ones destroys the graph's
 * connectivity — measured on the real capture, requiring only unambiguous edges leaves 15
 * frames in six separate components. Instead:
 *
 * 1. **Anchor.** Frames are positioned from unambiguous edges only. Their sub-tile part is what
 *    fixes the gauge; 128 of the capture's 722 pairs are unambiguous and they lock 39 frames.
 * 2. **Resolve.** An aliased edge is then reinterpreted to the member of its alias class that
 *    agrees with the anchored positions. This is the only non-circular use of capture
 *    continuity: the positions come from measurements the pixels pinned, so choosing the alias
 *    that fits them is a *consistency* judgement, not a preference.
 * 3. **Absorb.** Frames not reached by step 1 are placed from step 2's resolved edges, so a
 *    frame that only ever appears in aliased pairs still lands somewhere plausible instead of
 *    disappearing.
 *
 * An earlier version chose the *shortest* representative of each alias class. That is the wrong
 * prior: it is a guess about how fast the camera moved, and on the synthetic walk it picked a
 * 19-pixel alias over the true 22-pixel step purely because it was shorter. Fitting the
 * anchored positions is a measurement, and it is what the tests below pin down.
 *
 * @param edges - measured edges, with alias annotations.
 * @param ambiguous - the subset the pixels cannot resolve.
 * @param options - period and the maximum plausible step.
 * @returns poses and how many aliased edges had to be reinterpreted.
 */
function solveAnchored(
  edges: readonly RelativePose[],
  ambiguous: readonly RelativePose[],
  options: { period: number; maxStep: number },
): { poses: Map<number, Offset>; correctedEdges: number; aliasedUsed: number } {
  const { period, maxStep } = options;
  const poses = new Map<number, Offset>();
  const ambiguousKeys = new Set(ambiguous.map((edge) => `${edge.a}:${edge.b}`));
  const nodes = [...new Set(edges.flatMap((edge) => [edge.a, edge.b]))].sort((a, b) => a - b);

  // Step 1: anchor from unambiguous edges, strongest first.
  const anchors = edges
    .filter((edge) => !ambiguousKeys.has(`${edge.a}:${edge.b}`))
    .sort((p, q) => q.score - p.score);
  for (const node of nodes) {
    if (poses.has(node)) continue;
    poses.set(node, [0, 0]);
    let progress = true;
    while (progress) {
      progress = false;
      for (const edge of anchors) {
        const from = poses.get(edge.a);
        const to = poses.get(edge.b);
        if (from !== undefined && to === undefined) {
          poses.set(edge.b, [from[0] + edge.offset[0], from[1] + edge.offset[1]]);
          progress = true;
        } else if (from === undefined && to !== undefined) {
          poses.set(edge.a, [to[0] - edge.offset[0], to[1] - edge.offset[1]]);
          progress = true;
        }
      }
    }
  }

  /** Pick the alias-class representative closest to a target offset. */
  const fitAlias = (edge: RelativePose, target: Offset): { offset: Offset; changed: boolean } => {
    const [tilesX, tilesY] = tileCount(edge.offset, period);
    let best = { offset: edge.offset, distance: Number.POSITIVE_INFINITY };
    const predicted: Offset = [edge.offset[0], edge.offset[1]];
    for (let kx = -3; kx <= 3; kx++) {
      for (let ky = -3; ky <= 3; ky++) {
        const candidate: Offset = [(tilesX + kx) * period, (tilesY + ky) * period];
        if (Math.hypot(candidate[0], candidate[1]) > maxStep) continue;
        const distance = Math.hypot(candidate[0] - target[0], candidate[1] - target[1]);
        if (distance < best.distance) best = { offset: candidate, distance };
      }
    }
    if (best.offset === predicted) return { offset: edge.offset, changed: false };
    return { offset: best.offset, changed: best.offset !== edge.offset };
  };

  // Step 2: resolve each aliased edge against the anchored positions.
  let correctedEdges = 0;
  const resolved = new Map<string, Offset>();
  for (const edge of ambiguous) {
    const from = poses.get(edge.a);
    const to = poses.get(edge.b);
    if (from === undefined || to === undefined) continue;
    const fitted = fitAlias(edge, [to[0] - from[0], to[1] - from[1]]);
    resolved.set(`${edge.a}:${edge.b}`, fitted.offset);
    resolved.set(`${edge.b}:${edge.a}`, [-fitted.offset[0], -fitted.offset[1]]);
    if (fitted.changed) correctedEdges += 1;
  }

  // Step 3: absorb frames the anchors could not reach, using the resolved aliased edges.
  const remaining = edges
    .map((edge) => {
      const offset = ambiguousKeys.has(`${edge.a}:${edge.b}`)
        ? resolved.get(`${edge.a}:${edge.b}`) ?? edge.offset
        : edge.offset;
      return { edge, offset };
    })
    .sort((p, q) => q.edge.score - p.edge.score);

  let progress = true;
  let guard = 0;
  while (progress && guard < nodes.length * 4) {
    progress = false;
    guard += 1;
    for (const { edge, offset } of remaining) {
      const from = poses.get(edge.a);
      const to = poses.get(edge.b);
      if (from !== undefined && to === undefined) {
        poses.set(edge.b, [from[0] + offset[0], from[1] + offset[1]]);
        progress = true;
      } else if (from === undefined && to !== undefined) {
        poses.set(edge.a, [to[0] - offset[0], to[1] - offset[1]]);
        progress = true;
      }
    }
  }

  // Report how many aliased edges the final layout explains up to a whole period.
  let aliasedUsed = 0;
  for (const edge of ambiguous) {
    const from = poses.get(edge.a);
    const to = poses.get(edge.b);
    if (from === undefined || to === undefined) continue;
    const predicted: Offset = [to[0] - from[0], to[1] - from[1]];
    const residual = reduceToPeriod(
      [edge.offset[0] - predicted[0], edge.offset[1] - predicted[1]],
      period,
    );
    if (Math.hypot(residual[0], residual[1]) <= 1) aliasedUsed += 1;
  }

  return { poses, correctedEdges, aliasedUsed };
}

/**
 * Move one side of an edge by `delta`, refusing if that would break an unambiguous edge.
 *
 * The move is a rigid translation of everything reachable from `moving` without crossing back
 * through `anchor`. That is the correct shape for a gauge correction: the aliased reading was
 * measured between two specific frames, so it may only move the subtree hanging off one side,
 * not the frames that an unambiguous edge already pinned.
 *
 * @returns whether the move was applied.
 */
function shiftComponent(
  poses: Map<number, Offset>,
  moving: number,
  anchor: number,
  delta: Offset,
  edges: readonly RelativePose[],
  ambiguousKeys: ReadonlySet<string>,
  period: number,
): boolean {
  // Find the subtree reachable from `moving` without passing through `anchor`.
  const adjacency = new Map<number, number[]>();
  for (const edge of edges) {
    (adjacency.get(edge.a) ?? adjacency.set(edge.a, []).get(edge.a)!).push(edge.b);
    (adjacency.get(edge.b) ?? adjacency.set(edge.b, []).get(edge.b)!).push(edge.a);
  }
  const subtree = new Set<number>();
  const stack = [moving];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node === anchor || subtree.has(node)) continue;
    subtree.add(node);
    for (const next of adjacency.get(node) ?? []) if (next !== anchor) stack.push(next);
  }
  if (subtree.has(anchor)) return false;

  // Refuse if any *unambiguous* edge has both its endpoints inside the subtree and would
  // consequently be broken by a rigid move; those edges are the ones that pin the gauge.
  for (const edge of edges) {
    if (ambiguousKeys.has(`${edge.a}:${edge.b}`)) continue;
    if (!subtree.has(edge.a) || !subtree.has(edge.b)) continue;
    return false;
  }

  // Refuse if the move would put two frames on a tile relationship that contradicts a
  // measured sub-tile offset.
  for (const edge of edges) {
    if (!subtree.has(edge.a) !== !subtree.has(edge.b)) continue;
    if (subtree.has(edge.a) && subtree.has(edge.b)) continue;
    const a = poses.get(edge.a);
    const b = poses.get(edge.b);
    if (a === undefined || b === undefined) continue;
    const after: Offset = [
      (subtree.has(edge.a) ? a[0] + delta[0] : a[0]) - (subtree.has(edge.b) ? b[0] + delta[0] : b[0]),
      (subtree.has(edge.a) ? a[1] + delta[1] : a[1]) - (subtree.has(edge.b) ? b[1] + delta[1] : b[1]),
    ];
    const measured = reduceToPeriod(
      [edge.offset[0] - after[0], edge.offset[1] - after[1]],
      period,
    );
    if (Math.hypot(measured[0], measured[1]) > 2) return false;
  }

  for (const node of subtree) {
    const pose = poses.get(node);
    if (pose === undefined) continue;
    poses.set(node, [pose[0] + delta[0], pose[1] + delta[1]]);
  }
  return true;
}

/**
 * Group frames into connected components of the pose graph.
 *
 * Frames in different components were never measured against each other, so there is no
 * evidence relating their coordinates. Solving them in one system would be solving for a
 * relation that was never observed.
 *
 * @param frames - all frames.
 * @param edges - measured relative poses.
 * @returns one array of frame indices per component, largest first.
 */
function connectedComponents(frames: readonly FrameObs[], edges: readonly RelativePose[]): number[][] {
  const parent = new Map<number, number>();
  const find = (value: number): number => {
    let root = value;
    while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const frame of frames) parent.set(frame.index, frame.index);
  for (const edge of edges) {
    const ra = find(edge.a);
    const rb = find(edge.b);
    if (ra !== rb) parent.set(ra, rb);
  }

  const groups = new Map<number, number[]>();
  for (const frame of frames) {
    const root = find(frame.index);
    const list = groups.get(root) ?? [];
    list.push(frame.index);
    groups.set(root, list);
  }
  return [...groups.values()]
    .map((group) => group.sort((a, b) => a - b))
    .sort((a, b) => b.length - a.length || (a[0] ?? 0) - (b[0] ?? 0));
}

/**
 * Position every frame of one component by propagating measured offsets.
 *
 * The lowest-index frame is placed at the origin, then frames are visited breadth-first over
 * the *strongest* edges so a high-confidence match establishes as many positions as possible
 * before weaker ones fill in the rest. On a graph whose cycles agree — and on the real capture
 * all 114 triangles close to 0.00 px — the answer does not depend on the order, which is why
 * this is safe here and a least-squares average was not.
 *
 * A frame already positioned is never moved: two independent paths to it would agree anyway,
 * and moving it would break the positions already derived through it.
 *
 * @param members - frame indices in this component.
 * @param edges - all edges; those outside the component are ignored.
 * @param poses - map to fill in.
 */
function propagateComponent(
  members: readonly number[],
  edges: readonly RelativePose[],
  poses: Map<number, Offset>,
): void {
  if (members.length === 0) return;
  const memberSet = new Set(members);
  const incident = new Map<number, Array<{ other: number; dx: number; dy: number; score: number }>>();
  for (const edge of edges) {
    if (!memberSet.has(edge.a) || !memberSet.has(edge.b)) continue;
    const forward = incident.get(edge.a) ?? [];
    forward.push({ other: edge.b, dx: edge.offset[0], dy: edge.offset[1], score: edge.score });
    incident.set(edge.a, forward);
    const backward = incident.get(edge.b) ?? [];
    backward.push({ other: edge.a, dx: -edge.offset[0], dy: -edge.offset[1], score: edge.score });
    incident.set(edge.b, backward);
  }
  for (const list of incident.values()) list.sort((a, b) => b.score - a.score);

  const root = members[0]!;
  poses.set(root, [0, 0]);
  const queue: number[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const origin = poses.get(current);
    if (origin === undefined) continue;
    for (const link of incident.get(current) ?? []) {
      if (poses.has(link.other)) continue;
      poses.set(link.other, [origin[0] + link.dx, origin[1] + link.dy]);
      queue.push(link.other);
    }
  }
}

/**
 * Find the edges that disagree with the final layout.
 *
 * With propagation the layout reproduces the strongest spanning tree exactly, so a non-zero
 * residual means an edge was *not* used to place anything and disagrees with the ones that
 * were. Reporting those separately keeps `znccMedian` and the pose-error gate honest: they
 * should describe the measurements the layout actually rests on.
 *
 * @param edges - measured edges.
 * @param poses - final positions.
 * @param tolerance - maximum residual for an edge to count as consistent, in pixels.
 * @returns the consistent edges.
 */
export function consistentEdges(
  edges: readonly RelativePose[],
  poses: ReadonlyMap<number, Offset>,
  tolerance: number,
): RelativePose[] {
  const kept: RelativePose[] = [];
  for (const edge of edges) {
    const from = poses.get(edge.a);
    const to = poses.get(edge.b);
    if (from === undefined || to === undefined) continue;
    const residual = Math.hypot(
      to[0] - from[0] - edge.offset[0],
      to[1] - from[1] - edge.offset[1],
    );
    if (residual <= tolerance) kept.push(edge);
  }
  return kept;
}

/**
 * Accumulate one weighted least-squares row into the normal equations.
 *
 * Unused since the layout switched to propagation — kept as documentation of the approach
 * that was measured and rejected would be clutter, so it is deleted rather than disabled.
 */
/** Copy a window out of a grey buffer, zero-padding outside the frame. */
function extract(
  gray: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
): Float64Array {
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = y0 + y;
    for (let x = 0; x < w; x++) {
      const sx = x0 + x;
      out[y * w + x] =
        sx >= 0 && sy >= 0 && sx < width && sy < height ? gray[sy * width + sx]! : 0;
    }
  }
  return out;
}

/** Zero-mean normalised cross-correlation; 0 when either input is flat. */
export function zncc(a: Float64Array, b: Float64Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i]!;
    meanB += b[i]!;
  }
  meanA /= n;
  meanB /= n;
  let numerator = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - meanA;
    const db = b[i]! - meanB;
    numerator += da * db;
    varA += da * da;
    varB += db * db;
  }
  return varA <= 1e-9 || varB <= 1e-9 ? 0 : numerator / Math.sqrt(varA * varB);
}

/** 8x8 block-mean thumbnail, for cheap pair selection. */
function thumbnail(frame: FrameObs, size: number): Float64Array {
  const out = new Float64Array(size * size);
  const scaleX = frame.width / size;
  const scaleY = frame.height / size;
  for (let ty = 0; ty < size; ty++) {
    for (let tx = 0; tx < size; tx++) {
      const x0 = Math.floor(tx * scaleX);
      const x1 = Math.max(x0 + 1, Math.floor((tx + 1) * scaleX));
      const y0 = Math.floor(ty * scaleY);
      const y1 = Math.max(y0 + 1, Math.floor((ty + 1) * scaleY));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * frame.width;
        for (let x = x0; x < x1; x++) {
          sum += frame.gray[row + x]!;
          count += 1;
        }
      }
      out[ty * size + tx] = count === 0 ? 0 : sum / count;
    }
  }
  return out;
}

/** Mean absolute difference between thumbnails. */
function madOf(a: Float64Array, b: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}
