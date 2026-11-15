/**
 * Turn a visual annotation into ladder tiles.
 *
 * The visual module reports what it saw, in screen pixels. This module owns the
 * other half: project those boxes into map tiles through the map's own
 * calibration, apply the confidence bands, and refuse results that cannot be
 * true.
 *
 * Three rules are enforced here rather than in the caller, because each one is a
 * claim about the map that the caller cannot check:
 *
 * 1. **Every box projects through `coord.calibration`.** A detector that guessed
 *    tile coordinates would bypass the calibration the map publishes, so boxes
 *    are always in pixels and the projection happens once, here. Pixels must be
 *    in the calibration's own space (`coord.screen`), which is what makes the
 *    frame's reported size checkable.
 * 2. **A projected tile must be inside the map.** A box near the frame edge can
 *    project outside the grid; clamping would silently invent ladders along the
 *    border, so those tiles are dropped and reported.
 * 3. **A ladder tile must touch walkable space.** A ladder surrounded by walls is
 *    not climbable, so a projected ladder with no walkable neighbour is a
 *    detection error. Reporting it is what makes a bad model visible instead of
 *    turning into an unreachable tile.
 *
 * The result is a plain description the store can write; this module never
 * touches disk.
 */

import type { BaseMap, Pos } from '../map/types.ts';
import { unproject } from '../map/coord.ts';
import {
  ANNOTATION_CONFIDENCE,
  annotationVerdict,
  type AnnotationVerdict,
  type CaptureAnnotation,
  type LadderObservation,
  type PixelBox,
} from '../vision/adapters.ts';

/** One ladder tile the build should write. */
export interface LadderTile {
  /** Tile coordinates, `[x, y]`. */
  readonly pos: Pos;
  /** Linear index into the grid, `y * width + x`. */
  readonly index: number;
  /** Confidence of the observation that produced it. */
  readonly confidence: number;
  /** Band the confidence fell into; `review` tiles are written but flagged. */
  readonly verdict: AnnotationVerdict;
  /** Index of the observation in the annotation, for diagnostics. */
  readonly observation: number;
}

/** A tile that was dropped, with the reason. */
export interface DroppedLadderTile {
  readonly pos: Pos;
  readonly observation: number;
  readonly confidence: number;
  readonly reason: 'outside-map' | 'not-walkable' | 'isolated';
}

/** Everything the projection produced. */
export interface LadderProjection {
  /** Tiles to write, deduplicated and sorted for deterministic output. */
  readonly tiles: readonly LadderTile[];
  /** Tiles that were rejected, so a caller can report detection quality. */
  readonly dropped: readonly DroppedLadderTile[];
  /** Observations below the reject threshold, dropped before projection. */
  readonly rejectedObservations: readonly LadderObservation[];
  /** Problems that invalidated a whole annotation rather than a single tile. */
  readonly warnings: readonly string[];
}

export interface LadderProjectionOptions {
  /**
   * Walkable grid, used only to reject isolated ladders.
   *
   * Ladders are written *into* walkable by the caller, so this is the grid as it
   * was before ladders existed. Passing nothing skips the isolation check, which
   * a caller may want when the walkable layer is not loaded yet.
   */
  readonly walkable?: Uint8Array;
}

/**
 * Expand a pixel box into the tile rectangle it covers.
 *
 * The box is projected corner to corner: calibration can rotate or skew, so the
 * extremes of the projected quad are the safe bounds. A rotated box therefore
 * covers its axis-aligned envelope rather than being clipped.
 *
 * Tile `n` owns pixels `[n, n+1)`, so the upper edge is rounded *up* and then
 * backed off by one. Rounding it down instead would include the tile that only
 * starts at the box's edge: a box exactly one tile wide would claim two tiles,
 * inventing a ladder the detector never saw. A box that overhangs by a fraction
 * of a pixel does include the next tile, because it really does cover part of it.
 *
 * @param base - map whose calibration applies.
 * @param box - `[x, y, width, height]` in screen pixels.
 * @returns inclusive tile bounds, or `undefined` when calibration is missing.
 */
export function projectBox(
  base: BaseMap,
  box: PixelBox,
): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
  const cal = base.coord.calibration;
  if (cal === undefined || cal.type === 'none' || cal.matrix.length === 0) {
    // Without calibration there is no honest way to relate pixels to tiles.
    return undefined;
  }
  const [x, y, width, height] = box;
  const corners: Pos[] = [
    [x, y],
    [x + width, y],
    [x, y + height],
    [x + width, y + height],
  ];
  const projected = corners.map((corner) => unproject(base.coord, corner));
  const xs = projected.map((point) => point[0]);
  const ys = projected.map((point) => point[1]);
  return {
    minX: Math.floor(Math.min(...xs)),
    minY: Math.floor(Math.min(...ys)),
    maxX: Math.ceil(Math.max(...xs)) - 1,
    maxY: Math.ceil(Math.max(...ys)) - 1,
  };
}

/**
 * Project every ladder observation onto map tiles.
 *
 * @param base - map being annotated; its `coord.size` and calibration bound the
 *   result.
 * @param annotation - what the visual module reported.
 * @param options - optional walkable grid for the isolation check.
 * @returns the tiles to write, plus everything rejected and why.
 */
export function projectLadderAnnotation(
  base: BaseMap,
  annotation: CaptureAnnotation,
  options: LadderProjectionOptions = {},
): LadderProjection {
  const [width, height] = base.coord.size;
  const tiles = new Map<number, LadderTile>();
  const dropped: DroppedLadderTile[] = [];
  const rejectedObservations: LadderObservation[] = [];
  const warnings: string[] = [];

  // A box is expressed in its frame's pixels, and the calibration is expressed
  // in `coord.screen` pixels. If those sizes differ, projecting would silently
  // place every ladder somewhere it never was — e.g. a 1920x1080 game window
  // measured against a 4096x2048 stitched map. There is no scale/offset on
  // record to convert between them, so the honest answer is to project nothing.
  const screen = base.coord.screen;
  if (
    screen !== undefined &&
    (annotation.frame.width !== screen[0] || annotation.frame.height !== screen[1])
  ) {
    warnings.push(
      `frame is ${annotation.frame.width}x${annotation.frame.height} but calibration space is ` +
        `${screen[0]}x${screen[1]}: annotations must be in the map's calibrated pixel space`,
    );
    return {
      tiles: [],
      dropped: [],
      rejectedObservations: [...annotation.ladders],
      warnings,
    };
  }

  for (const [observation, ladder] of annotation.ladders.entries()) {
    const verdict = annotationVerdict(ladder.confidence);
    if (verdict === 'reject') {
      rejectedObservations.push(ladder);
      continue;
    }
    const bounds = projectBox(base, ladder.box);
    if (bounds === undefined) {
      // No calibration: nothing can be projected honestly. The caller sees an
      // empty result rather than a guess.
      rejectedObservations.push(ladder);
      continue;
    }

    for (let y = bounds.minY; y <= bounds.maxY; y++) {
      for (let x = bounds.minX; x <= bounds.maxX; x++) {
        const inside = x >= 0 && y >= 0 && x < width && y < height;
        if (!inside) {
          dropped.push({
            pos: [x, y],
            observation,
            confidence: ladder.confidence,
            reason: 'outside-map',
          });
          continue;
        }
        const index = y * width + x;
        if (options.walkable !== undefined && options.walkable[index] === 0) {
          // A ladder may only occupy a tile the character can stand on. The
          // caller writes ladders into walkable, so a non-walkable tile would
          // create a ladder nobody can reach.
          dropped.push({
            pos: [x, y],
            observation,
            confidence: ladder.confidence,
            reason: 'not-walkable',
          });
          continue;
        }
        const existing = tiles.get(index);
        // Overlapping detections: keep the most confident one so the verdict of
        // a tile is never worse than the best observation that covered it.
        if (existing !== undefined && existing.confidence >= ladder.confidence) continue;
        tiles.set(index, {
          pos: [x, y],
          index,
          confidence: ladder.confidence,
          verdict,
          observation,
        });
      }
    }
  }

  const ordered = [...tiles.values()].sort((a, b) => a.index - b.index);

  // Isolation is checked after deduplication, and per connected component: a
  // ladder is a strip, so its tiles holding each other up says nothing about
  // reachability. A component is good only if some tile in it touches floor.
  //
  // Four-way connectivity is the right relation here because the grid planners
  // default to `cornerCutting: false`: a diagonal step needs both orthogonals
  // open, so a ladder reachable only diagonally would need walkable orthogonal
  // neighbours too — which is to say it is four-adjacent to floor anyway.
  const kept: LadderTile[] = [];
  if (options.walkable !== undefined) {
    const walkable = options.walkable;
    const byIndex = new Map(ordered.map((tile) => [tile.index, tile]));
    const visited = new Set<number>();
    for (const start of ordered) {
      if (visited.has(start.index)) continue;
      const component: LadderTile[] = [];
      const queue: number[] = [start.index];
      visited.add(start.index);
      let touchesFloor = false;
      while (queue.length > 0) {
        const index = queue.pop()!;
        const tile = byIndex.get(index)!;
        component.push(tile);
        const x = index % width;
        const y = (index - x) / width;
        const neighbours: number[] = [];
        if (x > 0) neighbours.push(index - 1);
        if (x < width - 1) neighbours.push(index + 1);
        if (y > 0) neighbours.push(index - width);
        if (y < height - 1) neighbours.push(index + width);
        for (const neighbour of neighbours) {
          if (byIndex.has(neighbour)) {
            if (!visited.has(neighbour)) {
              visited.add(neighbour);
              queue.push(neighbour);
            }
          } else if (walkable[neighbour] !== 0) {
            touchesFloor = true;
          }
        }
      }
      if (touchesFloor) {
        kept.push(...component);
      } else {
        for (const tile of component) {
          dropped.push({
            pos: tile.pos,
            observation: tile.observation,
            confidence: tile.confidence,
            reason: 'isolated',
          });
        }
      }
    }
    kept.sort((a, b) => a.index - b.index);
  } else {
    kept.push(...ordered);
  }

  return {
    tiles: kept,
    dropped: dropped.sort((a, b) => a.observation - b.observation || a.pos[0] - b.pos[0]),
    rejectedObservations,
    warnings,
  };
}

/**
 * Apply projected tiles to a copy of the walkable grid.
 *
 * Ladders are written to both grids: `ladders` records the identity, and
 * `walkable` makes the tile passable. The store enforces the same invariant on
 * save, so this is convenience rather than the guarantee.
 *
 * @param walkable - the grid to extend.
 * @param tiles - projected ladder tiles.
 * @param existing - a ladder grid already on the map, preserved as-is.
 * @returns new walkable and ladder grids.
 * @throws {Error} when `existing` is not sized like `walkable`; a mismatched
 *   grid would silently place ladders at the wrong tiles.
 */
export function applyLadderTiles(
  walkable: Uint8Array,
  tiles: readonly LadderTile[],
  existing?: Uint8Array,
): { walkable: Uint8Array; ladders: Uint8Array } {
  if (existing !== undefined && existing.length !== walkable.length) {
    throw new Error(
      `existing ladder grid has ${existing.length} tiles, walkable has ${walkable.length}`,
    );
  }
  const nextWalkable = Uint8Array.from(walkable);
  const ladders = existing === undefined ? new Uint8Array(walkable.length) : Uint8Array.from(existing);
  for (const tile of tiles) {
    nextWalkable[tile.index] = 1;
    ladders[tile.index] = 1;
  }
  return { walkable: nextWalkable, ladders };
}

/** The confidence a tile must reach to be written without review. */
export const LADDER_AUTO_CONFIDENCE = ANNOTATION_CONFIDENCE.auto;
