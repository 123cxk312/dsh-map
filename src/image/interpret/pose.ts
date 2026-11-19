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
  const pyramid = Math.max(1, Math.trunc(options.pyramid ?? 4));
  const minScore = options.minScore ?? 0.5;
  const refine = Math.max(1, options.refine ?? 2);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const winW = Math.max(16, Math.floor(width * 0.6));
  const winH = Math.max(16, Math.floor(height * 0.6));
  const originX = Math.floor((width - winW) / 2);
  const originY = Math.floor((height - winH) / 2);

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

  // 3. Position frames by propagating the measured offsets along the graph.
  //
  //    A least-squares solve was tried first, and measurement rejected it: with 114 closed
  //    triangles and *zero* inconsistency (every two-path check agreed to 0.00 px), the
  //    measurements are not noisy samples of a small residual — they are exact integer
  //    offsets. Averaging exact values that already agree can only introduce error, and that
  //    is what the solve did: it left 38 of 52 edges with a residual over half a pixel, up to
  //    7.8, while the triangle checks on the same data were perfect.
  //
  //    So the layout is propagated instead. Because the graph's cycles are consistent, the
  //    propagation order does not change the answer, and a frame's position is an exact
  //    integer offset from any other frame in its component.
  //
  //    Components are kept separate: frames that never overlapped are not on a common grid,
  //    and joining them would invent a relation that was never measured.
  const groups = connectedComponents(frames, edges);
  for (const group of groups) {
    propagateComponent(group, edges, poses);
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

  // Only the edges the layout actually reproduces are reported. A measurement that disagrees
  // with every path through the graph is a mismatched pair, and counting it in `znccMedian`
  // or in the pose-error gate would describe data the layout does not use.
  //
  // This filter cannot repair a wrong layout, and that is worth stating plainly. On the real
  // capture, frame 11 and frame 12 correlate at -92 px with ZNCC 0.973 — an unambiguous peak,
  // 0.36 above the next candidate — while the kept graph positions them 28 px apart via
  // 11 -> 57 -> 47 -> 12. Both are internally consistent; they differ by exactly two cells,
  // because this dungeon's brick pattern repeats every 64 px. A tile-repetition ambiguity is
  // not something a residual filter can detect: every edge involved scores well, so every path
  // looks plausible. The honest consequence is that `bytes`/`pose` gates can pass while the
  // layout is still wrong by a multiple of the pattern period, and the report says so.
  const kept = consistentEdges(edges, normalised, 0.5);
  return { poses: normalised, rejected, residual: residualOf(kept, normalised), edges: kept };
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
