import type { FrameObs, Lattice } from './types.ts';

/**
 * Native pixel size of one cell.
 *
 * Confirmed 32. Two independent measurements agree: the brick layer's vertical seam
 * spacing in native pixels is 32 (autocorrelation peak at lag 32 = 29,999,365, well
 * above lag 16 = 19,970,834), and the design document's stated tile is 32 native
 * pixels = 64 file pixels.
 *
 * 16 is a *sub-harmonic*: brick rows also line up every 16, so a 16 grid accumulates
 * plenty of edge energy, but a 16 pixel cell would split a brick and is never valid.
 */
export const NATIVE_TILE = 32;

/** A frame's content box, when the game window does not fill the file. */
export interface ContentBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Find the lit part of a frame.
 *
 * One frame of the shipped capture (`s0033.png`) has the game window occupying exactly
 * 544x416 pixels in the top-left corner of a 1088x832 black canvas. Undoubling it is wrong
 * — measured on its lit region, the within-block spread is 21.8 against an across-block
 * spread of 23.5, which is a natural 1:1 image, not a doubled one. Treating the whole
 * buffer as native is equally wrong: every coordinate past 544 would be black, and those
 * cells would be recorded as observed `void` when nothing was there at all.
 *
 * So the frame is cropped to its lit box instead. The threshold is on luminance alone
 * (`> 6`) and the box is snapped outward to even coordinates, because the undouble path
 * expects to work on whole 2x2 blocks.
 *
 * @param gray - luminance, row-major.
 * @param w - width.
 * @param h - height.
 * @returns the lit box, or `undefined` when the frame is lit edge to edge.
 */
export function contentBox(gray: Uint8Array, w: number, h: number): ContentBox | undefined {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (gray[row + x]! <= 6) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0) return undefined;
  // Nothing to crop when the frame is already edge to edge.
  if (minX === 0 && minY === 0 && maxX === w - 1 && maxY === h - 1) return undefined;

  const x0 = minX & ~1;
  const y0 = minY & ~1;
  const x1 = Math.min(w, (maxX + 2) & ~1);
  const y1 = Math.min(h, (maxY + 2) & ~1);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Detect whether a frame was saved at 2x nearest-neighbour scale, and undo it.
 *
 * The test is exact rather than statistical: nearest-neighbour doubling makes each
 * 2x2 block a copy of one pixel, so the within-block spread is 0 (measured 0 on the
 * real capture) while step-to-step differences are large (measured 9.4).
 *
 * Both the stride *and the starting offset* must be even. Starting at an odd coordinate
 * samples the second pixel of a block, whose right neighbour already belongs to the next
 * block — the same frame then reads a within-block spread of 15.7 and looks natural.
 *
 * **Dark blocks are excluded, and that is not a detail.** One frame of the shipped capture
 * (`s0033.png`) has the game window in its top-left corner and pure black everywhere else.
 * Black is trivially constant inside a block, so counting it drags the within-block mean
 * toward zero while adding nothing to the across-block mean. Its lit region measures 21.8
 * within against 23.5 across — a natural 1:1 image — so it is correctly reported as scale
 * 1 and then cropped to its lit box by {@link contentBox}, not treated as a doubled frame.
 *
 * @param gray - luminance of the file, row-major.
 * @param w - file width in pixels.
 * @param h - file height in pixels.
 * @returns the detected scale and the native dimensions.
 */
export function detectNativeScale(
  gray: Uint8Array,
  w: number,
  h: number,
): { scale: 1 | 2; native: { w: number; h: number } } {
  if (w < 4 || h < 4) return { scale: 1, native: { w, h } };

  const stepX = Math.max(2, Math.floor(w / 256)) & ~1;
  const stepY = Math.max(2, Math.floor(h / 256)) & ~1;
  let within = 0;
  let across = 0;
  let blocks = 0;

  for (let y = 0; y + 1 < h; y += 2 * stepY) {
    for (let x = 0; x + 1 < w; x += 2 * stepX) {
      const p00 = gray[y * w + x]!;
      const p01 = gray[y * w + x + 1]!;
      const p10 = gray[(y + 1) * w + x]!;
      const p11 = gray[(y + 1) * w + x + 1]!;
      // A block with no luminance carries no information about the upscale factor.
      if (p00 + p01 + p10 + p11 <= 4) continue;
      within += Math.abs(p00 - p01) + Math.abs(p00 - p10) + Math.abs(p00 - p11);
      if (x + 2 < w) across += Math.abs(p00 - gray[y * w + x + 2]!);
      blocks += 1;
    }
  }

  // Too few lit blocks to decide: report the file as-is rather than guessing `scale: 2`,
  // which would halve a frame that might not be doubled.
  if (blocks < 16) return { scale: 1, native: { w, h } };
  const withinMean = within / (blocks * 3);
  const acrossMean = across / blocks;

  // Doubling means "inside a block nothing changes, between blocks it does". A natural
  // image has comparable variation in both directions, so the pair decides it.
  const doubled = withinMean <= 2 && acrossMean >= 3 && acrossMean >= withinMean * 4;
  return doubled
    ? { scale: 2, native: { w: w >> 1, h: h >> 1 } }
    : { scale: 1, native: { w, h } };
}

/**
 * Undo nearest-neighbour doubling by taking the top-left pixel of each 2x2 block.
 *
 * Averaging would be wrong: it mixes a block boundary into its neighbour, which is
 * exactly the seam the lattice depends on.
 *
 * @param gray - doubled luminance.
 * @param w - doubled width.
 * @param h - doubled height.
 * @returns native luminance and dimensions.
 */
export function undouble(
  gray: Uint8Array,
  w: number,
  h: number,
): { gray: Uint8Array; w: number; h: number } {
  const nw = w >> 1;
  const nh = h >> 1;
  const out = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const sourceRow = (y * 2) * w;
    const targetRow = y * nw;
    for (let x = 0; x < nw; x++) out[targetRow + x] = gray[sourceRow + x * 2]!;
  }
  return { gray: out, w: nw, h: nh };
}

/**
 * Estimate cell size and phase from the capture itself.
 *
 * Cell size comes from autocorrelation of the edge-strength profile, not from scoring
 * "energy on a grid": a grid score rises for every divisor of the true period, and the
 * per-line normalisation I first used made a 64 grid look better than the real 32.
 * Autocorrelation asks a sharper question — "how far apart are the repeated structures"
 * — and answers 32 for columns on the real frame (29.9M at lag 32 versus 20.0M at 16).
 *
 * Phase is where those structures actually fall. Assuming zero phase, which the old
 * import did, offsets every cell by up to half a tile; the design document measured the
 * consequence as a `greenShare` of 0.45 for a tile whose own median is 0.79.
 *
 * The returned phase is in `[0, tile)`. Two frames whose phases differ by `tile` are the
 * same lattice, so a comparison between frames must be modulo the tile.
 *
 * @param gray - native-space luminance, row-major.
 * @param w - native width.
 * @param h - native height.
 * @returns the lattice, with a confidence in 0..1.
 */
export function estimateLattice(gray: Uint8Array, w: number, h: number): Lattice {
  const colProfile = edgeProfile(gray, w, h, 'x');
  const rowProfile = edgeProfile(gray, w, h, 'y');

  const colPeriod = bestPeriod(colProfile);
  const rowPeriod = bestPeriod(rowProfile);
  // Columns carry the brick seams, so they lead; rows only break the tie.
  const tile = colPeriod.score >= rowPeriod.score ? colPeriod.period : rowPeriod.period;
  const confidence = Math.max(
    0,
    Math.min(1, 0.5 * Math.max(colPeriod.strength, rowPeriod.strength) +
      0.5 * Math.min(colPeriod.score, rowPeriod.score)),
  );

  return {
    tile: tile === 0 ? NATIVE_TILE : tile,
    phase: [bestPhase(colProfile, tile), bestPhase(rowProfile, tile)],
    confidence,
  };
}

/**
 * Edge strength per column (`x`) or per row (`y`).
 *
 * `out[b]` is the gradient across the boundary between pixel `b-1` and pixel `b`, so a
 * seam whose first dark pixel is at `s` produces a peak at index `s`. The old indexing
 * put it at `s - 1`, which shifted every cell by one pixel.
 */
function edgeProfile(
  gray: Uint8Array,
  w: number,
  h: number,
  axis: 'x' | 'y',
): Float64Array {
  if (axis === 'x') {
    const out = new Float64Array(w);
    for (let x = 1; x < w; x++) {
      let sum = 0;
      for (let y = 1; y < h - 1; y++) sum += Math.abs(gray[y * w + x]! - gray[y * w + x - 1]!);
      out[x] = sum;
    }
    return out;
  }
  const out = new Float64Array(h);
  for (let y = 1; y < h; y++) {
    let sum = 0;
    for (let x = 1; x < w - 1; x++) sum += Math.abs(gray[y * w + x]! - gray[(y - 1) * w + x]!);
    out[y] = sum;
  }
  return out;
}

/**
 * The strongest autocorrelation lag, with sub-harmonics rejected.
 *
 * A periodic signal correlates at every multiple of its period, so a 32 pixel lattice
 * also peaks at 64, and a strong 16 pixel rhythm (brick rows) can beat the true 32 one.
 *
 * The rule is asymmetric on purpose:
 *
 * - A **shorter** lag that correlates indicates a sub-harmonic. If the profile also peaks
 *   at half the winner's lag, the shorter period is producing the pattern and the winner
 *   is its multiple. Measured on the real capture: a 16 pixel rhythm exists (brick rows)
 *   but a 16 pixel cell would split a brick, so it must not win.
 * - A **longer** lag is *not* preferred. Chasing "the fundamental is always longer"
 *   pushed a correct 32 up to 64 on a synthetic 32 grid, because a 32 pattern also
 *   correlates at 64. So the doubling step is only taken when the shorter candidate is
 *   itself a plausible sub-harmonic interval (16 into 32), not generically.
 */
function bestPeriod(profile: Float64Array): { period: number; score: number; strength: number } {
  if (profile.length < 40) return { period: NATIVE_TILE, score: 0, strength: 0 };
  let mean = 0;
  for (const value of profile) mean += value;
  mean /= profile.length;
  const centered = profile.map((value) => value - mean);
  let energy = 0;
  for (const value of centered) energy += value * value;
  if (energy <= 0) return { period: NATIVE_TILE, score: 0, strength: 0 };

  const at = (lag: number): number => {
    let sum = 0;
    for (let i = 0; i + lag < centered.length; i++) sum += centered[i]! * centered[i + lag]!;
    return sum;
  };

  const lags: Array<{ lag: number; value: number }> = [];
  for (let lag = 16; lag <= 80; lag++) lags.push({ lag, value: at(lag) });
  lags.sort((a, b) => b.value - a.value);

  const top = lags[0] ?? { lag: NATIVE_TILE, value: 0 };
  let period = top.lag;

  // Only 16 -> 32 is treated as a sub-harmonic step, because 16 into 32 is the one
  // relationship the capture actually exhibits (brick rows inside brick courses). A
  // generic "prefer the double" rule promoted a genuine 32 to 64 on a clean 32 grid.
  if (period === 16) {
    const doubled = lags.find((item) => item.lag === 32);
    if (doubled !== undefined && doubled.value >= top.value * 0.5) period = 32;
  }

  const chosen = lags.find((item) => item.lag === period) ?? top;
  const runnerUp = lags.find((item) => item.lag !== period)?.value ?? 0;
  return {
    period,
    score: energy <= 0 ? 0 : chosen.value / energy,
    strength: chosen.value <= 0 ? 0 : (chosen.value - runnerUp) / chosen.value,
  };
}

/** The phase in `[0, tile)` with the strongest edge energy. */
function bestPhase(profile: Float64Array, tile: number): number {
  if (tile <= 0) return 0;
  const bins = new Float64Array(tile);
  for (let index = 0; index < profile.length; index++) {
    bins[index % tile]! += profile[index]!;
  }
  let best = 0;
  let bestValue = Number.NEGATIVE_INFINITY;
  for (let phase = 0; phase < tile; phase++) {
    if (bins[phase]! > bestValue) {
      bestValue = bins[phase]!;
      best = phase;
    }
  }
  return best;
}

/** Build a frame's lattice from its native buffer. */
export function latticeOf(frame: FrameObs): Lattice {
  return estimateLattice(frame.gray, frame.width, frame.height);
}
