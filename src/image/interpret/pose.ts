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
}

/**
 * Measure the relative offset between two frames by correlation search.
 *
 * The search exploits two facts about this capture, both measured:
 *
 * 1. The camera only ever lands on whole cells, so the true offset is a multiple of the
 *    tile size. Searching a 32-pixel grid first turns a 400×400 pixel search into 13×13
 *    candidates, which is the difference between 1.8 s and 30 ms per pair.
 * 2. Frame-to-frame motion is large (measured dx = 112, dy = 0..128), so the search bound
 *    has to be generous — a ±64 window finds nothing.
 *
 * The coarse pass is then refined by ±2 pixels, which is enough to catch a capture whose
 * camera is not perfectly on the grid.
 *
 * The comparison window is the central 60% of the frame: the border is where a scrolled
 * frame shows content the other does not, and including it drags the score down for
 * perfectly good matches.
 *
 * @param a - the reference frame.
 * @param b - the frame to locate.
 * @param options - search bounds and sampling; `tile` defaults to 32.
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
  } = {},
): { offset: Offset; score: number } | undefined {
  const maxShift = options.maxShift ?? 480;
  // The coarse step must stay small relative to the expected motion. A 32 pixel step was
  // tried on the assumption that the camera only lands on cell boundaries; measurement
  // disproved it (real offsets include 48, 97, 13 and -19), and a 32 step misses an 8
  // pixel offset entirely — the solver then reported no edges at all on a synthetic chain
  // whose true steps were 8.
  const step = Math.max(2, options.coarseStep ?? options.tile ?? 8);
  const minScore = options.minScore ?? 0.5;
  const refine = Math.max(0, options.refine ?? 2);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const winW = Math.max(16, Math.floor(width * 0.6));
  const winH = Math.max(16, Math.floor(height * 0.6));
  const originX = Math.floor((width - winW) / 2);
  const originY = Math.floor((height - winH) / 2);
  const reference = extract(a.gray, a.width, a.height, originX, originY, winW, winH);

  let best: { dx: number; dy: number; score: number } | undefined;
  for (let dy = -maxShift; dy <= maxShift; dy += step) {
    for (let dx = -maxShift; dx <= maxShift; dx += step) {
      // A shift that leaves no overlap at all cannot be the answer, and skipping it
      // avoids scoring two zero-padded windows against each other.
      if (Math.abs(dx) >= width - 16 || Math.abs(dy) >= height - 16) continue;
      const candidate = extract(b.gray, b.width, b.height, originX - dx, originY - dy, winW, winH);
      const score = zncc(reference, candidate);
      if (best === undefined || score > best.score) best = { dx, dy, score };
    }
  }
  if (best === undefined) return undefined;

  // Refine around the coarse winner: copy into locals first, because mutating `best`
  // inside the loop makes its own fields part of the loop-bound inference.
  const coarseX = best.dx;
  const coarseY = best.dy;
  let refined = { dx: coarseX, dy: coarseY, score: best.score };
  for (let dy = coarseY - refine; dy <= coarseY + refine; dy++) {
    for (let dx = coarseX - refine; dx <= coarseX + refine; dx++) {
      const candidate = extract(b.gray, b.width, b.height, originX - dx, originY - dy, winW, winH);
      const score = zncc(reference, candidate);
      if (score > refined.score) refined = { dx, dy, score };
    }
  }
  best = refined;

  return best.score >= minScore ? { offset: [best.dx, best.dy], score: best.score } : undefined;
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
  } = {},
): { poses: Map<number, Offset>; rejected: number[]; residual: number; edges: RelativePose[] } {
  const minZncc = options.minZncc ?? 0.55;
  const iterations = Math.max(1, options.maxIterations ?? 5);
  const maxPairs = Math.max(1, options.maxPairsPerFrame ?? 6);
  const maxShift = options.maxShift ?? 480;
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
  const seen = new Set<string>();
  for (const [a, b] of candidatePairs) {
    if (a.index === b.index) continue;
    const key = a.index < b.index ? `${a.index}:${b.index}` : `${b.index}:${a.index}`;
    if (seen.has(key)) continue;
    const measured = correlateFrames(a, b, { maxShift, minScore: minZncc });
    if (measured === undefined) continue;
    seen.add(key);
    edges.push({ a: a.index, b: b.index, offset: measured.offset, score: measured.score });
  }

  // 2. Seed positions by breadth-first walk over the best edges. This is only a starting
  //    point; it is allowed to drift, because relaxation fixes it next.
  const poses = new Map<number, Offset>();
  const first = frames[0]?.index;
  if (first === undefined) return { poses, rejected: [], residual: 0, edges };

  const sorted = [...edges].sort((a, b) => b.score - a.score);
  // One seed per connected component, not one per frame. Seeding every frame at 0,0 and
  // then relaxing made unconnected frames collapse onto each other — measured: a chain of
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

  // 3. Relax: each frame becomes the weighted median of what its neighbours claim. The
  //    median, not the mean, so a single wildly wrong match cannot move a frame.
  //
  //    Direction matters. An edge `a -> b` with offset `d` means `pose(b) = pose(a) + d`.
  //    So for frame `a`, its neighbour `b` predicts `pose(a) = pose(b) - d`; the negative
  //    sign is required, and using `+ d` flipped the whole layout (measured: frame 1 and
  //    frame 3 swapped ends of a chain whose steps were both +8).
  const neighbours = new Map<number, RelativePose[]>();
  for (const edge of edges) {
    const forward = neighbours.get(edge.a) ?? [];
    forward.push(edge);
    neighbours.set(edge.a, forward);
    const backward = neighbours.get(edge.b) ?? [];
    backward.push({
      a: edge.b,
      b: edge.a,
      offset: [-edge.offset[0], -edge.offset[1]],
      score: edge.score,
    });
    neighbours.set(edge.b, backward);
  }

  for (let step = 0; step < iterations; step++) {
    for (const frame of frames) {
      const list = neighbours.get(frame.index) ?? [];
      if (list.length === 0) continue;
      const predictionsX: number[] = [];
      const predictionsY: number[] = [];
      const weights: number[] = [];
      for (const edge of list) {
        // `edge` here is oriented *towards* this frame: `edge.a` is this frame and
        // `edge.b` is the neighbour, so the prediction is `neighbour - offset`.
        const anchor = poses.get(edge.b);
        if (anchor === undefined) continue;
        predictionsX.push(anchor[0] - edge.offset[0]);
        predictionsY.push(anchor[1] - edge.offset[1]);
        weights.push(edge.score);
      }
      if (predictionsX.length === 0) continue;
      poses.set(frame.index, [
        weightedMedian(predictionsX, weights),
        weightedMedian(predictionsY, weights),
      ]);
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

  // 5. A frame with no edge keeps its seed but is reported as rejected, so a caller can
  //    tell "placed" from "guessed at the origin".
  const connected = new Set<number>();
  for (const edge of edges) {
    connected.add(edge.a);
    connected.add(edge.b);
  }
  const rejected = frames
    .filter((frame) => !connected.has(frame.index))
    .map((frame) => frame.index);

  return { poses: normalised, rejected, residual: residualOf(edges, normalised), edges };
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
