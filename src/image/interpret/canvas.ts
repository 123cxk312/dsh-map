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
  /**
   * Reject a canvas smaller than this, in tiles. Default 60x40.
   *
   * The height bound is 40, not 50: the 60x50 pair was one number too strict on the vertical
   * axis, and it disagreed with gate G7 in `report.ts`, which asks for `h >= 40`. Two separate
   * paths with two separate constants is exactly how they drifted — 79x43 was refused at
   * construction while the report called it a pass. Both now say 60x40.
   */
  readonly minSize?: { readonly w: number; readonly h: number };
  /** Reject a canvas larger than this. Default 128x128 tiles of 32. */
  readonly maxSize?: { readonly w: number; readonly h: number };
  /** Tile size used to express the bounds. Default 32. */
  readonly tile?: number;
}

/** The bounding box of a set of frame footprints, with no judgement about its size. */
export function measureCanvas(
  poses: Iterable<readonly [number, number]>,
  footprint: { w: number; h: number },
): CanvasExtent {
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

  if (!any) return { origin: [0, 0], size: [footprint.w, footprint.h] };
  return { origin: [minX, minY], size: [maxX - minX, maxY - minY] };
}

/** The verdict on a canvas extent, without throwing. */
export type CanvasVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'CANVAS_TOO_SMALL' | 'CANVAS_TOO_LARGE';
      readonly measured: { readonly w: number; readonly h: number };
      readonly message: string;
    };

/**
 * Judge a canvas against the bounds, without throwing.
 *
 * Separating this from `buildCanvas` is what lets a refused run still report its own numbers.
 * The pipeline needs the extent — to build provenance, to compute coverage, to render the gates —
 * even when the answer is "this is not a map". Throwing at construction time would force it to
 * either duplicate the measurement or give up on the report, and giving up is how P2.5 ended up
 * with a module that could not diagnose itself.
 *
 * @param canvas - the extent to judge.
 * @param options - bounds and tile size.
 * @returns the verdict, carrying the measured size when it fails.
 */
export function judgeCanvas(canvas: CanvasExtent, options: CanvasOptions = {}): CanvasVerdict {
  const tile = Math.max(1, Math.trunc(options.tile ?? 32));
  // Defaults must match gate G7 in `report.ts` exactly. They are written out here rather than
  // imported because `canvas.ts` must not depend on the report layer, so the consistency test
  // is what keeps them honest.
  const minTiles = options.minSize ?? { w: 60, h: 40 };
  const maxTiles = options.maxSize ?? { w: 128, h: 128 };
  const tilesW = canvas.size[0] / tile;
  const tilesH = canvas.size[1] / tile;
  const measured = { w: tilesW, h: tilesH };

  if (tilesW < minTiles.w || tilesH < minTiles.h) {
    return {
      ok: false,
      reason: 'CANVAS_TOO_SMALL',
      measured,
      message: `canvas ${tilesW.toFixed(1)}x${tilesH.toFixed(1)} tiles is below the ${String(minTiles.w)}x${String(minTiles.h)} minimum; a layout this small means the poses collapsed (periodic aliasing), not that the map is small`,
    };
  }
  if (tilesW > maxTiles.w || tilesH > maxTiles.h) {
    return {
      ok: false,
      reason: 'CANVAS_TOO_LARGE',
      measured,
      message: `canvas ${tilesW.toFixed(1)}x${tilesH.toFixed(1)} tiles is above the ${String(maxTiles.w)}x${String(maxTiles.h)} maximum; a layout this large means some poses jumped`,
    };
  }
  return { ok: true };
}

/**
 * Build the canvas from frame footprints, refusing an implausible one.
 *
 * The bounds exist because a derived canvas can be *silently* wrong in a way that no later
 * stage notices. A layout compressed by periodic aliasing still produces a perfectly valid —
 * just tiny — canvas, and every downstream stage will happily build a map on it. Refusing
 * loudly is the difference between "the poses are wrong" and "the map is 30 tiles wide".
 *
 * Callers that need the numbers from a refused run should use {@link measureCanvas} and
 * {@link judgeCanvas} directly; this function is the fail-fast path.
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
  const extent = measureCanvas(poses, footprint);
  const verdict = judgeCanvas(extent, options);
  if (!verdict.ok) {
    throw new InterpretCanvasError(
      verdict.reason === 'CANVAS_TOO_SMALL' ? 'INTERPRET_CANVAS_TOO_SMALL' : 'INTERPRET_CANVAS_TOO_LARGE',
      verdict.message,
      verdict.measured,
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
