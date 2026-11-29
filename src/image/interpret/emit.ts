/**
 * Fuse real pixels into one texture per observed world cell.
 *
 * P2 produced a topology and a label per cell; it never read the pixels back. This stage does, and
 * the constraint that shapes everything here is that it may only *select* — every output pixel is
 * copied from a frame that actually saw that cell. No upscaling, no inpainting, no gap filling. A cell
 * nobody saw stays untextured and says so.
 *
 * Three measurements from the real capture decided the design:
 *
 * - **Most cells are barely seen.** Of 4015 cells, 1588 (39.6%) have no observation at all and only
 *   1844 (45.9%) are seen twice or more. So the common case is "one patch" or "no patch", and the
 *   code has to be honest about both rather than reaching for a synthesised fill.
 * - **Picking a frame matters.** Over 200 cells seen by three or more frames, the sharpest patch has a
 *   Laplacian variance a median of 3.09x the dullest (p10 1.37, p90 16.5). A ratio near 1.0 would have
 *   made "choose the sharpest" pointless; 3x says the choice is real.
 * - **Two frames are better than one.** Blending the top two by sharpness averages out compression
 *   noise while every output pixel remains a weighted mean of two *measured* pixels at the same
 *   location. That is still real pixels, which is why it is allowed where upscaling is not.
 *
 * The coordinate convention is not obvious and getting it wrong silently misplaces every texture, so it
 * is worth stating: a cell is read *backwards from the canvas*. Cell `(cx, cy)` covers canvas pixels
 * `[phase + cx*tile, phase + (cx+1)*tile)`, which are frame pixels `world - (pose - canvasOrigin)`.
 * This is exactly what `evidence.ts` uses to classify cells, and reusing it is what makes the fused
 * texture of a cell the same content the classifier judged.
 */

import { createHash } from 'node:crypto';
import { LABEL_CODE } from './types.ts';
import type { FrameObs } from './types.ts';
import type { AtlasEntry, GridSpec, RgbaImage, TerrainModel } from '../types.ts';

/** One cell's fused texture, and where every pixel came from. */
export interface FusedCell {
  /** Row-major index into the label grid. */
  readonly cellIndex: number;
  /** Frame the primary patch came from, or `undefined` when the cell was never observed. */
  readonly sourceFrame: number | undefined;
  /** Frame the secondary patch came from, when two were blended. */
  readonly secondFrame: number | undefined;
  /** Laplacian variance of the primary patch; 0 when there is no patch. */
  readonly sharpness: number;
  /** True when there is no texture, or the texture is in the dullest fifth of observed cells. */
  readonly lowSharp: boolean;
  /** Index into the atlas, or `undefined` when the cell has no texture. */
  readonly atlasIndex: number | undefined;
  /** What the classifier called this cell, carried so `TerrainModel.kinds` needs no second grid. */
  readonly terrainKind: 'floor' | 'wall' | undefined;
}

/** Knobs for {@link fuseTextures}. */
export interface FuseOptions {
  /** Cell side length in native pixels. Default 32. */
  readonly tile?: number;
  /** Lattice phase: the offset of the first cell boundary from the canvas origin. Default `[0, 0]`. */
  readonly phase?: readonly [number, number];
  /** Percentile of observed sharpness below which a cell is `low_sharp`. Default 20. */
  readonly lowSharpPercentile?: number;
  /** Exponent applied to sharpness when computing the blend weight. Default 2. */
  readonly blendExponent?: number;
}

/** The cells, their atlas, and the per-cell evidence a report needs. */
export interface FusedTextures {
  readonly cells: readonly FusedCell[];
  readonly atlas: RgbaImage;
  readonly entries: readonly AtlasEntry[];
  /**
   * Sharpness per cell, row-major, already normalised to `[0, 1]`.
   *
   * Normalised rather than raw because its consumer is `TerrainModel.confidence`, which is a `[0, 1]`
   * channel. The raw value is still available on `cells[i].sharpness` for diagnostics.
   */
  readonly sharpness: Float32Array;
}


/**
 * Fuse one real patch per observed cell.
 *
 * Every output pixel is copied from a frame; nothing is synthesised. For a cell seen by two or more
 * frames the two sharpest patches are blended so compression noise averages out — that is still real
 * pixels, which is why it is allowed while upscaling is not.
 *
 * The measured spread justifies picking a frame at all: over 200 cells seen by three or more frames,
 * the sharpest patch has a Laplacian variance a median of 3.09x the dullest (p10 1.37, p90 16.5). A
 * ratio near 1.0 would have made this pointless.
 *
 * @param frames - the unique frames, at native resolution.
 * @param poses - solved origins in native pixels, as returned by `interpretFrames`.
 * @param grid - the label grid to texture. `labels` is row-major, `0 = void`, `1 = floor`, `2 = wall`.
 * @param options - tile size, phase, low-sharpness percentile and blend exponent.
 * @returns the fused cells, an atlas holding one tile per distinct texture, and normalised sharpness.
 */
export function fuseTextures(
  frames: readonly FrameObs[],
  poses: ReadonlyMap<number, readonly [number, number]>,
  grid: {
    readonly cols: number;
    readonly rows: number;
    readonly labels: Uint8Array;
  },
  options: FuseOptions = {},
): FusedTextures {
  const tile = Math.max(1, Math.trunc(options.tile ?? 32));
  const phase = options.phase ?? [0, 0];
  const lowPct = Math.min(100, Math.max(0, options.lowSharpPercentile ?? 20));
  const blendExp = Math.max(1, options.blendExponent ?? 2);

  const cols = grid.cols;
  const rows = grid.rows;
  const cellCount = cols * rows;
  if (grid.labels.length < cellCount) {
    throw new RangeError(`label grid has ${grid.labels.length} cells, expected ${cellCount}`);
  }
  const byIndex = new Map(frames.map((frame) => [frame.index, frame]));

  // 1. Every (frame, sharpness) that can supply a full patch, per cell.
  //
  // A patch is only a candidate when its whole window lies inside the frame. A window that hangs off
  // the edge would have to be padded, and padding is invented pixels — the one thing this stage must
  // not do. That single check is also what bounds a frame's reach to `floor(w/tile) x floor(h/tile)`
  // cells regardless of how many cells its pose nominally overlaps.
  const candidates: Array<Array<{ readonly frame: number; readonly sharpness: number }>> = Array.from(
    { length: cellCount },
    () => [],
  );

  // The canvas origin is the smallest pose coordinate, matching `measureCanvas`. Recomputing it here
  // from the poses keeps the function self-contained; the caller's `canvasOrigin` is the same number.
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  for (const pose of poses.values()) {
    if (pose[0] < minX) minX = pose[0];
    if (pose[1] < minY) minY = pose[1];
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return emptyResult(cellCount);
  }

  for (const [index, pose] of poses) {
    const frame = byIndex.get(index);
    if (frame === undefined) continue;
    const frameOriginX = pose[0] - minX;
    const frameOriginY = pose[1] - minY;

    // Iterate the cells the frame can actually cover, not the whole canvas. A frame spans 17x13 cells
    // on this capture, so this is 221 iterations instead of 4015 — and it avoids a per-cell bound test.
    const firstCol = Math.max(0, Math.floor((frameOriginX - phase[0]) / tile));
    const lastCol = Math.min(cols - 1, Math.ceil((frameOriginX + frame.width - phase[0]) / tile));
    const firstRow = Math.max(0, Math.floor((frameOriginY - phase[1]) / tile));
    const lastRow = Math.min(rows - 1, Math.ceil((frameOriginY + frame.height - phase[1]) / tile));

    for (let cy = firstRow; cy <= lastRow; cy++) {
      for (let cx = firstCol; cx <= lastCol; cx++) {
        const x0 = phase[0] + cx * tile - frameOriginX;
        const y0 = phase[1] + cy * tile - frameOriginY;
        if (x0 < 0 || y0 < 0 || x0 + tile > frame.width || y0 + tile > frame.height) continue;
        const cellIndex = cy * cols + cx;
        // `void` cells carry no texture. On this capture the classifier never produces one (measured:
        // floor 848, wall 1573, unknown 1594, void 0), so this check currently changes nothing — but a
        // capture with empty space would, and the behaviour must be "no texture" rather than "texture
        // whatever pixels happen to sit there".
        //
        // `unknown` is deliberately NOT excluded. An unknown cell that a frame observed still has real
        // pixels; dropping them would discard measurement. The 1588 texture-less unknowns are empty
        // because no frame could supply a full 32x32 patch, not because of this check.
        if (grid.labels[cellIndex] === LABEL_CODE.void) continue;
        candidates[cellIndex]!.push({
          frame: index,
          sharpness: laplacianVariance(frame.rgb, frame.width, x0, y0, tile),
        });
      }
    }
  }

  // 2. Choose the sharpest, and keep the runner-up for blending.
  //
  // Ties break on frame index so the output is byte-reproducible: two equally sharp patches of the same
  // cell would otherwise be chosen by enumeration order, and a report that changes between runs is not
  // a measurement.
  const chosen: Array<{ primary?: number; secondary?: number; sharpness: number }> = new Array(cellCount);
  for (let i = 0; i < cellCount; i++) {
    const list = candidates[i]!;
    if (list.length === 0) {
      chosen[i] = { sharpness: 0 };
      continue;
    }
    list.sort((a, b) => b.sharpness - a.sharpness || a.frame - b.frame);
    const primary = list[0]!;
    const secondary = list[1];
    chosen[i] = {
      primary: primary.frame,
      ...(secondary === undefined ? {} : { secondary: secondary.frame }),
      sharpness: primary.sharpness,
    };
  }

  // 3. The low-sharpness floor is a percentile of *observed* cells only.
  //
  // Including unobserved cells would drag the floor to zero on a sparse capture and quietly mark
  // nothing as dull, which is the failure the percentile is meant to prevent. Unobserved cells are
  // handled explicitly instead: they are always `low_sharp` and never carry a patch.
  const observedSharpness = chosen
    .map((cell) => cell.sharpness)
    .filter((value) => value > 0)
    .sort((a, b) => a - b);
  const floorIndex = Math.floor((observedSharpness.length - 1) * (lowPct / 100));
  const lowSharpFloor = observedSharpness[floorIndex] ?? 0;

  // 4. Materialise one RGBA tile per observed cell, and hash-dedupe into the atlas as we go.
  //
  // The same brick tile repeats across the map, so without dedup the atlas would hold hundreds of
  // byte-identical copies and `visual.bin` would be far larger than the information it carries.
  const cells: FusedCell[] = new Array(cellCount);
  const byHash = new Map<string, number>();
  const entries: AtlasEntry[] = [];
  const distinct: Buffer[] = [];
  const tiles = new Uint16Array(cellCount);
  let sharpest = 0;

  for (let i = 0; i < cellCount; i++) {
    const pick = chosen[i]!;
    const primary = pick.primary;
    const label = grid.labels[i]!;
    if (primary === undefined) {
      cells[i] = {
        cellIndex: i,
        sourceFrame: undefined,
        secondFrame: undefined,
        sharpness: 0,
        lowSharp: true,
        atlasIndex: undefined,
        terrainKind: undefined,
      };
      continue;
    }

    const patch = readPatch(byIndex.get(primary)!, poses, minX, minY, phase, tile, cols, i);
    let rgba = patch;
    if (pick.secondary !== undefined) {
      const second = readPatch(byIndex.get(pick.secondary)!, poses, minX, minY, phase, tile, cols, i);
      const secondSharpness = candidates[i]!.find((entry) => entry.frame === pick.secondary)?.sharpness ?? 0;
      // The weight comes from the same sharpness ranking the choice used, so the sharper patch
      // dominates by construction.
      rgba = blendRgba(patch, second, blendWeight(pick.sharpness, secondSharpness, blendExp));
    }

    if (pick.sharpness > sharpest) sharpest = pick.sharpness;

    const hash = createHash('sha256').update(rgba).digest('hex');
    let atlasIndex = byHash.get(hash);
    if (atlasIndex === undefined) {
      atlasIndex = entries.length;
      byHash.set(hash, atlasIndex);
      distinct.push(rgba);
      entries.push({
        index: atlasIndex,
        kind: 'terrain',
        // The rect is filled in after the atlas layout is known; the hash is what dedup keys on.
        rect: [0, 0, tile, tile],
        hash,
        ...(label === LABEL_CODE.wall
          ? { terrainKind: 'wall' as const }
          : label === LABEL_CODE.floor
            ? { terrainKind: 'floor' as const }
            : {}),
      });
    }
    tiles[i] = atlasIndex;
    cells[i] = {
      cellIndex: i,
      sourceFrame: primary,
      secondFrame: pick.secondary,
      sharpness: pick.sharpness,
      lowSharp: pick.sharpness <= lowSharpFloor,
      atlasIndex,
      terrainKind:
        label === LABEL_CODE.wall ? 'wall' : label === LABEL_CODE.floor ? 'floor' : undefined,
    };
  }

  // 5. Lay the distinct textures out in a grid atlas, then fix up the rects now that the width is known.
  const columns = entries.length === 0 ? 1 : Math.ceil(Math.sqrt(entries.length));
  const atlasRows = Math.max(1, Math.ceil(entries.length / columns));
  const atlasWidth = columns * tile;
  const atlasHeight = atlasRows * tile;
  const atlasData = Buffer.alloc(atlasWidth * atlasHeight * 4);
  for (let index = 0; index < distinct.length; index++) {
    const rect = atlasRect(index, columns, tile);
    entries[index]!.rect = rect;
    blit(distinct[index]!, atlasData, atlasWidth, rect[0], rect[1], tile);
  }

  // 6. Normalised sharpness for `TerrainModel.confidence`.
  const sharpness = new Float32Array(cellCount);
  const scale = sharpest > 0 ? sharpest : 1;
  for (let i = 0; i < cellCount; i++) sharpness[i] = chosen[i]!.sharpness / scale;

  return {
    cells,
    atlas: { width: atlasWidth, height: atlasHeight, data: atlasData },
    entries,
    sharpness,
  };
}

/** No frames, no canvas: every cell unobserved. */
function emptyResult(cellCount: number): FusedTextures {
  const cells: FusedCell[] = Array.from({ length: cellCount }, (_, cellIndex) => ({
    cellIndex,
    sourceFrame: undefined,
    secondFrame: undefined,
    sharpness: 0,
    lowSharp: true,
    atlasIndex: undefined,
    terrainKind: undefined,
  }));
  return {
    cells,
    atlas: { width: 1, height: 1, data: Buffer.alloc(4) },
    entries: [],
    sharpness: new Float32Array(cellCount),
  };
}

/** Atlas slot for a distinct texture, laid out square-ish so a long map does not make a one-row atlas. */
function atlasRect(index: number, columns: number, tile: number): [number, number, number, number] {
  const col = index % columns;
  const row = Math.floor(index / columns);
  return [col * tile, row * tile, tile, tile];
}

/** Copy one RGBA tile into an atlas buffer at `(x, y)`. */
function blit(tile: Buffer, target: Buffer, targetWidth: number, x: number, y: number, size: number): void {
  for (let row = 0; row < size; row++) {
    const source = row * size * 4;
    const destination = ((y + row) * targetWidth + x) * 4;
    tile.copy(target, destination, source, source + size * 4);
  }
}

/**
 * Laplacian variance of one patch.
 *
 * This is the sharpness proxy the whole stage rests on. It was measured on the real capture before
 * being adopted: over 200 cells seen by three or more frames the sharpest patch scores a median 3.09x
 * the dullest, so the ranking is not noise.
 *
 * The Laplacian is the four-neighbour kernel `[0,1,0; 1,-4,1; 0,1,0]`, and its variance over the patch
 * is high where there are crisp edges. The one-pixel border is skipped because the kernel needs all
 * four neighbours.
 *
 * @param rgb - native RGB bytes, three per pixel.
 * @param stride - pixels per row of the whole frame.
 * @param x0 - patch left edge inside the frame.
 * @param y0 - patch top edge inside the frame.
 * @param size - patch side length in pixels.
 * @returns the variance of the Laplacian response, or 0 when the patch is too small to measure.
 */
export function laplacianVariance(
  rgb: Buffer,
  stride: number,
  x0: number,
  y0: number,
  size: number,
): number {
  if (size < 3) return 0;
  let count = 0;
  let sum = 0;
  let sumSquares = 0;
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const centre = luminance(rgb, stride, x0 + x, y0 + y);
      const up = luminance(rgb, stride, x0 + x, y0 + y - 1);
      const down = luminance(rgb, stride, x0 + x, y0 + y + 1);
      const left = luminance(rgb, stride, x0 + x - 1, y0 + y);
      const right = luminance(rgb, stride, x0 + x + 1, y0 + y);
      const response = up + down + left + right - 4 * centre;
      sum += response;
      sumSquares += response * response;
      count += 1;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  return sumSquares / count - mean * mean;
}

/** Rec. 601 luminance, matching `classify.ts` so the two stages agree on what "bright" means. */
function luminance(rgb: Buffer, stride: number, x: number, y: number): number {
  const offset = (y * stride + x) * 3;
  return 0.299 * rgb[offset]! + 0.587 * rgb[offset + 1]! + 0.114 * rgb[offset + 2]!;
}

/**
 * Weight for the sharper patch when blending two observations of one cell.
 *
 * `sA^e / (sA^e + sB^e)` with `e = 2`: a 3.09x sharper patch gets 0.905, so the result is dominated by
 * the better observation without discarding the other one entirely. Both weights sum to exactly 1, which
 * matters because a sum above 1 would brighten the output and below 1 would darken it — an invented
 * pixel value either way.
 *
 * @param sharpA - Laplacian variance of the primary patch.
 * @param sharpB - Laplacian variance of the secondary patch.
 * @param exponent - blend exponent; 1 is linear, higher values favour the sharper patch.
 * @returns the primary patch's weight in `[0, 1]`.
 */
export function blendWeight(sharpA: number, sharpB: number, exponent = 2): number {
  const a = Math.max(0, sharpA);
  const b = Math.max(0, sharpB);
  const ea = Math.pow(a, exponent);
  const eb = Math.pow(b, exponent);
  if (ea + eb <= 0) return 0.5;
  return ea / (ea + eb);
}

/**
 * Blend two real RGBA patches by weight.
 *
 * Both inputs are real observations of the same world cell; averaging them cancels compression noise
 * without inventing anything. This is deliberately *not* upscaling: the output has the same resolution as
 * the inputs, and every output pixel is a weighted mean of two measured pixels at the same location.
 *
 * @param a - primary patch, RGBA.
 * @param b - secondary patch, RGBA.
 * @param weightA - primary weight in `[0, 1]`; the secondary gets `1 - weightA`.
 * @returns the blended patch.
 */
export function blendRgba(a: Buffer, b: Buffer, weightA: number): Buffer {
  if (a.length !== b.length) {
    throw new RangeError(`patch size mismatch: ${a.length} vs ${b.length}`);
  }
  const clamped = Math.min(1, Math.max(0, weightA));
  const weightB = 1 - clamped;
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = Math.round(a[i]! * clamped + b[i]! * weightB);
  }
  return out;
}

/**
 * Read one cell's pixels from one frame as RGBA.
 *
 * The cell is located backwards from the canvas, exactly as `evidence.ts` does: the cell covers canvas
 * pixels `[phase + cx*tile, ...)`, which are frame pixels `world - (pose - canvasOrigin)`. Sharing that
 * convention is what makes a cell's texture the same content the classifier judged; deriving the window
 * independently would let the two disagree by a pose rounding.
 */
function readPatch(
  frame: FrameObs,
  poses: ReadonlyMap<number, readonly [number, number]>,
  minX: number,
  minY: number,
  phase: readonly [number, number],
  tile: number,
  cols: number,
  cellIndex: number,
): Buffer {
  const pose = poses.get(frame.index);
  if (pose === undefined) throw new Error(`frame ${String(frame.index)} has no pose`);
  const frameOriginX = pose[0] - minX;
  const frameOriginY = pose[1] - minY;
  const cx = cellIndex % cols;
  const cy = Math.floor(cellIndex / cols);
  const x0 = phase[0] + cx * tile - frameOriginX;
  const y0 = phase[1] + cy * tile - frameOriginY;

  const out = Buffer.allocUnsafe(tile * tile * 4);
  let write = 0;
  for (let row = 0; row < tile; row++) {
    let read = ((y0 + row) * frame.width + x0) * 3;
    for (let column = 0; column < tile; column++) {
      out[write] = frame.rgb[read]!;
      out[write + 1] = frame.rgb[read + 1]!;
      out[write + 2] = frame.rgb[read + 2]!;
      out[write + 3] = 255;
      write += 4;
      read += 3;
    }
  }
  return out;
}

/**
 * Turn the fused cells into the `TerrainModel` shape `buildVisualAtlas` consumes.
 *
 * Reusing the existing model rather than inventing a second one is what keeps `visual.bin` readable by
 * the code that already ships: `encodeVisualBinary` and `decodeVisualBinary` are format contracts, not
 * implementation details.
 *
 * @param fused - output of {@link fuseTextures}.
 * @param grid - the `GridSpec` describing the cells, in the units `visual.bin` expects.
 * @returns a complete terrain model.
 */
export function toTerrainModel(fused: FusedTextures, grid: GridSpec): TerrainModel {
  const cellCount = grid.cols * grid.rows;
  if (fused.cells.length !== cellCount) {
    throw new RangeError(`fused ${fused.cells.length} cells, grid has ${cellCount}`);
  }

  const tiles = new Uint16Array(cellCount);
  const walkable = new Uint8Array(cellCount);
  const kinds = new Uint8Array(cellCount);
  let observed = 0;

  for (let index = 0; index < cellCount; index++) {
    const cell = fused.cells[index]!;
    if (cell.sourceFrame !== undefined) observed += 1;
    // `tiles` must index `entries`, and an untextured cell has no entry. Index 0 is only safe when
    // something was observed; when nothing was, the model has no entries and `tiles` is all zeros,
    // which `buildVisualAtlas` rejects — correctly, because there is no visual layer to emit.
    tiles[index] = cell.atlasIndex ?? 0;
    kinds[index] =
      cell.terrainKind === 'wall' ? LABEL_CODE.wall : cell.terrainKind === 'floor' ? LABEL_CODE.floor : LABEL_CODE.void;
    walkable[index] = kinds[index] === LABEL_CODE.floor ? 1 : 0;
  }

  return {
    grid,
    tiles,
    atlas: fused.atlas,
    entries: [...fused.entries],
    coverage: cellCount === 0 ? 0 : observed / cellCount,
    contentCoverage: cellCount === 0 ? 0 : observed / cellCount,
    walkable,
    confidence: fused.sharpness,
    kinds,
    rawTiles: cellCount,
    uniqueTiles: fused.entries.length,
    mergedTiles: Math.max(0, cellCount - fused.entries.length),
    dedupAuditPairs: 0,
  };
}
