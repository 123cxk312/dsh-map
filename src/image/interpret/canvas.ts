import type { Offset } from './pose.ts';

/**
 * The world canvas: the union of every frame's footprint.
 *
 * The canvas is *derived* from the solved poses rather than assumed. The old import fixed
 * it at 66×84 tiles, which is smaller than the real map in one direction and larger in the
 * other, so parts of the world fell outside it and parts of the canvas were never observed.
 * The design document's measured canvas is 75×61 tiles; a derived canvas that lands within
 * ±2 of that is the check that the poses are sane.
 */
export interface CanvasExtent {
  /** Top-left corner in native pixels; may be negative. */
  readonly origin: readonly [number, number];
  /** Size in native pixels. */
  readonly size: readonly [number, number];
}

/** Thrown when the derived canvas is outside the plausible range. */
export class InterpretCanvasError extends Error {
  readonly code: 'INTERPRET_CANVAS_TOO_SMALL' | 'INTERPRET_CANVAS_TOO_LARGE';
  readonly measured: { readonly w: number; readonly h: number };

  constructor(
    code: 'INTERPRET_CANVAS_TOO_SMALL' | 'INTERPRET_CANVAS_TOO_LARGE',
    message: string,
    measured: { w: number; h: number },
  ) {
    super(message);
    this.name = 'InterpretCanvasError';
    this.code = code;
    this.measured = measured;
  }
}

/**
 * Thrown when the layout puts far too many observations into each observed cell.
 *
 * This is the fingerprint of a compressed layout, and it is worth explaining because it is the
 * only check that catches a *self-consistent* wrong answer. A capture of 44 frames, each
 * covering 221 cells, totals 9724 observations. If the layout is right, those spread over
 * ~2656 cells and each cell is seen about 3.7 times — which is what the design document
 * measured on the ground truth (2656 observed, ratio 3.66). If the layout collapses frames
 * onto each other, the same observations pile into a few hundred cells: the P2 result had 630
 * cells and 19.4 observations per cell.
 *
 * No residual check can see that, because a uniformly wrong layout still matches every
 * measurement it was given. Observation density is independent of the measurements, so it is
 * the check that has teeth.
 */
export class InterpretDegenerateLayoutError extends Error {
  readonly code = 'INTERPRET_DEGENERATE_LAYOUT';
  readonly density: number;

  constructor(density: number, message: string) {
    super(message);
    this.name = 'InterpretDegenerateLayoutError';
    this.density = density;
  }
}

/** Options for {@link buildCanvas}. */
export interface CanvasOptions {
  /** Reject a canvas smaller than this, in native pixels. Default 60x50 tiles of 32. */
  readonly minSize?: { readonly w: number; readonly h: number };
  /** Reject a canvas larger than this. Default 128x128 tiles of 32. */
  readonly maxSize?: { readonly w: number; readonly h: number };
  /** Tile size used to express the bounds. Default 32. */
  readonly tile?: number;
}

/**
 * Build the canvas from frame footprints.
 *
 * The bounds exist because a derived canvas can be *silently* wrong in a way that no later
 * stage notices. A layout compressed by periodic aliasing still produces a perfectly valid —
 * just tiny — canvas, and every downstream stage will happily build a map on it. Refusing
 * loudly is the difference between "the poses are wrong" and "the map is 30 tiles wide".
 *
 * The defaults are expressed in tiles and converted with `tile`, so a capture with a different
 * cell size gets the same physical expectation.
 *
 * @param poses - absolute frame origins in native pixels.
 * @param footprint - one frame's size in native pixels (all frames are the same size).
 * @param options - bounds and tile size.
 * @returns the bounding box of every footprint.
 * @throws {InterpretCanvasError} when the box is outside the bounds.
 */
export function buildCanvas(
  poses: Iterable<readonly [number, number]>,
  footprint: { w: number; h: number },
  options: CanvasOptions = {},
): CanvasExtent {
  const tile = Math.max(1, Math.trunc(options.tile ?? 32));
  const minTiles = options.minSize ?? { w: 60, h: 50 };
  const maxTiles = options.maxSize ?? { w: 128, h: 128 };
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let any = false;

  for (const [x, y] of poses) {
    any = true;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + footprint.w > maxX) maxX = x + footprint.w;
    if (y + footprint.h > maxY) maxY = y + footprint.h;
  }

  if (!any) {
    return { origin: [0, 0], size: [footprint.w, footprint.h] };
  }

  const extent: CanvasExtent = {
    origin: [minX, minY],
    size: [maxX - minX, maxY - minY],
  };
  const tilesW = extent.size[0] / tile;
  const tilesH = extent.size[1] / tile;

  if (tilesW < minTiles.w || tilesH < minTiles.h) {
    throw new InterpretCanvasError(
      'INTERPRET_CANVAS_TOO_SMALL',
      `canvas ${tilesW.toFixed(1)}x${tilesH.toFixed(1)} tiles is below the ${String(minTiles.w)}x${String(minTiles.h)} minimum; a layout this small means the poses collapsed (periodic aliasing), not that the map is small`,
      { w: tilesW, h: tilesH },
    );
  }
  if (tilesW > maxTiles.w || tilesH > maxTiles.h) {
    throw new InterpretCanvasError(
      'INTERPRET_CANVAS_TOO_LARGE',
      `canvas ${tilesW.toFixed(1)}x${tilesH.toFixed(1)} tiles is above the ${String(maxTiles.w)}x${String(maxTiles.h)} maximum; a layout this large means some poses jumped`,
      { w: tilesW, h: tilesH },
    );
  }

  return extent;
}

/**
 * Count how many observations each observed cell received, and the resulting density.
 *
 * @param observationsPerCell - total observations per cell, including zero for unobserved.
 * @returns observed cell count, total observations, and the ratio between them.
 */
export function observationDensity(observationsPerCell: Iterable<number>): {
  observed: number;
  observations: number;
  density: number;
} {
  let observed = 0;
  let observations = 0;
  for (const count of observationsPerCell) {
    if (count <= 0) continue;
    observed += 1;
    observations += count;
  }
  return { observed, observations, density: observed === 0 ? 0 : observations / observed };
}

/**
 * Reject a layout whose observation density says frames piled up.
 *
 * The upper bound of 8 is the design's, and it is generous: the ground truth measures 3.66 and
 * a legitimate partial map can reach 5-6 where frames genuinely overlap heavily. 19.4 — what a
 * compressed layout produces — is not close.
 *
 * @param density - from {@link observationDensity}.
 * @param max - permitted ratio, default 8.
 * @throws {InterpretDegenerateLayoutError} when the density exceeds the bound.
 */
export function assertObservationDensity(density: number, max = 8): void {
  if (density <= max) return;
  throw new InterpretDegenerateLayoutError(
    density,
    `observations/observed=${density.toFixed(1)} > ${String(max)}; the layout is compressed (periodic aliasing or a collapsed pose chain)`,
  );
}

/**
 * Where a frame sits on the canvas, in canvas pixels.
 *
 * @param pose - absolute frame origin in native pixels.
 * @param canvas - the canvas it belongs to.
 * @returns the frame's origin relative to the canvas top-left.
 */
export function frameOriginOnCanvas(pose: Offset, canvas: CanvasExtent): [number, number] {
  return [pose[0] - canvas.origin[0], pose[1] - canvas.origin[1]];
}

/** Tile-exact bounds of a canvas, sized for {@link CanvasOptions}. */
export function canvasTiles(canvas: CanvasExtent, tile = 32): { w: number; h: number } {
  return {
    w: Math.ceil(canvas.size[0] / Math.max(1, tile)),
    h: Math.ceil(canvas.size[1] / Math.max(1, tile)),
  };
}
