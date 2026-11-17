import type { Offset } from './pose.ts';

/**
 * The world canvas: the union of every frame's footprint.
 *
 * The canvas is *derived* from the solved poses rather than assumed. The old import fixed
 * it at 66×84 tiles, which is smaller than the real map in one direction and larger in the
 * other, so parts of the world fell outside it and parts of the canvas were never
 * observed. The design document's measured canvas is 75×61 tiles; a derived canvas that
 * lands within ±2 of that is the check that the poses are sane.
 */
export interface CanvasExtent {
  /** Top-left corner in native pixels; may be negative. */
  readonly origin: readonly [number, number];
  /** Size in native pixels. */
  readonly size: readonly [number, number];
}

/**
 * Build the canvas from frame footprints.
 *
 * @param poses - absolute frame origins in native pixels.
 * @param footprint - one frame's size in native pixels (all frames are the same size).
 * @returns the bounding box of every footprint.
 */
export function buildCanvas(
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

  if (!any) {
    return { origin: [0, 0], size: [footprint.w, footprint.h] };
  }

  return {
    origin: [minX, minY],
    size: [maxX - minX, maxY - minY],
  };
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
