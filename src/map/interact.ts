import type { BaseMap, Hotspot, LoadedMap, Pos } from '../map/types.ts';
import { MapIndex, MapQueryError, type PointRef } from '../query/index.ts';

/** A bare `"x,y"` target is a point, not an id. Same shape as the facing parser in nav.ts. */
const COORDINATE = /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/;
const INTERACTABLE_GROUPS = new Set(['poi', 'objective', 'slot', 'resource', 'spawn', 'actor']);
/**
 * How far a bare coordinate may snap to an entity. Picking the nearest entity
 * across the map made `target:"9,3"` return a spawn eleven tiles away and read
 * as a hit.
 */
const TARGET_SNAP_TILES = 1.5;

export type InteractionMode = 'proximity' | 'raycast' | 'mouse' | 'graph';

export interface InteractionTarget {
  readonly id: string;
  readonly kind: string;
  readonly pos: Pos;
  readonly verbs: readonly string[];
  readonly range: number;
  readonly requires: readonly unknown[];
  readonly source: 'hotspot' | 'entity';
}

export interface InteractQuery {
  readonly at: PointRef;
  readonly facing?: Pos;
  readonly target?: PointRef;
  readonly verb?: string;
  readonly range?: number;
}

export type InteractPoint = PointRef;

export interface InteractResult {
  readonly map_id: string;
  readonly mode: InteractionMode;
  readonly from: Pos;
  readonly facing: Pos | null;
  readonly targets: readonly InteractionTarget[];
  readonly hit: InteractionTarget | null;
  readonly reason?: string;
}

export interface RaycastResult {
  readonly target: InteractionTarget | null;
  readonly wall: Pos | null;
  readonly steps: number;
}

function round3(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeFacing(facing: Pos | undefined): Pos | null {
  if (facing === undefined) return null;
  const [x, y] = facing;
  if (!Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0)) return null;
  const length = Math.hypot(x, y);
  return [round3(x / length), round3(y / length)];
}

function hotspotTarget(hotspot: Hotspot): InteractionTarget {
  return {
    id: hotspot.id,
    kind: hotspot.kind ?? 'hotspot',
    pos: hotspot.pos,
    verbs: hotspot.verbs ?? ['look'],
    range: 1,
    requires: hotspot.requires ?? [],
    source: 'hotspot',
  };
}

function hotspotContains(hotspot: Hotspot, point: Pos): boolean {
  const shape = hotspot.shape;
  if (shape === undefined) {
    return hotspot.pos[0] === point[0] && hotspot.pos[1] === point[1];
  }
  const [x, y] = point;
  return x >= shape.x && y >= shape.y && x < shape.x + shape.w && y < shape.y + shape.h;
}

/** Resolve a click/tile to a hotspot, falling back to the nearest interactive entity. */
export function pickHotspot(
  loaded: LoadedMap,
  at: PointRef,
  options: { index?: MapIndex; verb?: string; namedIdOnly?: boolean } = {},
): InteractionTarget | null {
  const index = options.index ?? new MapIndex(loaded);
  const point = index.resolve(at).pos;
  const hotspots = loaded.base.entities.hotspots ?? [];
  const direct = hotspots.find((hotspot) => hotspotContains(hotspot, point));
  if (direct !== undefined) {
    const target = hotspotTarget(direct);
    // A hotspot that does not offer the requested verb is not a hit. Returning it
    // anyway made `verb:"open"` succeed on a door that only supports `look`, and
    // the caller could not tell the difference from a real success.
    if (options.verb !== undefined && !target.verbs.includes(options.verb)) return null;
    return target;
  }
  if (options.namedIdOnly === true) {
    // The caller named an id. Returning the nearest entity here is how `target:"K3"`
    // came back as the player's own spawn: the choke exists, but it is not in an
    // interactable group, so the honest answer is a refusal.
    const named = index.entity(at as string);
    if (named === undefined || !INTERACTABLE_GROUPS.has(named.group)) return null;
    const target = entityTarget(named);
    if (options.verb !== undefined && !target.verbs.includes(options.verb)) return null;
    return target;
  }
  const nearest = index.nearest(point, ['poi', 'objective', 'slot', 'resource', 'spawn'], 1)[0];
  if (nearest === undefined) return null;
  if (
    Math.hypot(nearest.pos[0] - point[0], nearest.pos[1] - point[1]) > TARGET_SNAP_TILES
  ) {
    return null;
  }
  const target = entityTarget(nearest);
  // The same rule applies to the fallback: a generic entity does not support
  // arbitrary verbs either.
  if (options.verb !== undefined && !target.verbs.includes(options.verb)) return null;
  return target;
}

/** A generic entity as an interaction target; verbs stay the same for every kind. */
function entityTarget(entity: {
  id: string;
  kind: string;
  pos: Pos;
}): InteractionTarget {
  const target: InteractionTarget = {
    id: entity.id,
    kind: entity.kind,
    pos: entity.pos,
    verbs: ['look', 'use'],
    range: 1,
    requires: [],
    source: 'entity',
  };
  return target;
}

/**
 * Grid first-person: walk the facing direction cell by cell and return the
 * first hotspot or blocking cell. This is 2D interaction targeting, not a
 * pseudo-3D raycast renderer.
 */
export function raycastHotspot(
  loaded: LoadedMap,
  at: Pos,
  facing: Pos,
  maxSteps?: number,
): RaycastResult {
  const [width, height] = loaded.base.coord.size;
  const walkable = loaded.walkable;
  const [dx, dy] = facing;
  const limit = maxSteps ?? Math.max(1, Math.ceil(Math.hypot(width, height)));
  const hotspots = loaded.base.entities.hotspots ?? [];
  let x = at[0];
  let y = at[1];
  for (let step = 0; step < limit; step++) {
    x += dx;
    y += dy;
    const cell: Pos = [Math.round(x), Math.round(y)];
    if (cell[0] < 0 || cell[1] < 0 || cell[0] >= width || cell[1] >= height) {
      return { target: null, wall: null, steps: step + 1 };
    }
    const hotspot = hotspots.find((item) => hotspotContains(item, cell));
    if (hotspot !== undefined) {
      return { target: hotspotTarget(hotspot), wall: null, steps: step + 1 };
    }
    if (walkable !== undefined && walkable[cell[1] * width + cell[0]] !== 1) {
      return { target: null, wall: cell, steps: step + 1 };
    }
  }
  return { target: null, wall: null, steps: limit };
}

/** Unified interaction entry used by `nav({op:"interact"})`. */
export function resolveInteraction(
  loaded: LoadedMap,
  mode: InteractionMode,
  query: InteractQuery,
  options: { index?: MapIndex } = {},
): InteractResult {
  // The caller may already hold a DYN-aware index (a moving player, for
  // example). Rebuilding a static one here would make `at:"C1"` — the default
  // actor — an unknown id even though the snapshot resolved it a moment ago.
  const index = options.index ?? new MapIndex(loaded);
  const from = index.resolve(query.at).pos;
  const facing = normalizeFacing(query.facing);
  if (mode === 'raycast' || mode === 'graph') {
    if (facing === null) {
      return {
        map_id: loaded.base.id,
        mode,
        from,
        facing,
        targets: [],
        hit: null,
        reason: 'FACING_REQUIRED',
      };
    }
    const result = raycastHotspot(loaded, from, facing);
    return {
      map_id: loaded.base.id,
      mode,
      from,
      facing,
      targets: result.target === null ? [] : [result.target],
      hit: result.target,
      ...(result.target === null
        ? { reason: result.wall === null ? 'NO_TARGET' : 'BLOCKED' }
        : {}),
    };
  }
  const maxRange = query.range ?? 1;
  // Resolve without the verb first, so a verb mismatch can still report *which*
  // hotspot was found. Returning a bare NO_TARGET would hide an existing door and
  // read as "nothing here".
  // A caller that named a target must get that target or an explicit refusal.
  // Falling through to "nearest entity" made `target:"K3"` return the player's
  // own spawn and read as success; a bare "x,y" stays a point and only snaps nearby.
  const namedTarget =
    typeof query.target === 'string' && !COORDINATE.test(query.target) ? query.target : undefined;
  let found: ReturnType<typeof pickHotspot>;
  try {
    found = pickHotspot(loaded, query.target ?? query.at, {
      index,
      ...(namedTarget === undefined ? {} : { namedIdOnly: true }),
    });
  } catch (error) {
    if (namedTarget !== undefined && error instanceof MapQueryError && error.code === 'UNKNOWN_ID') {
      return {
        map_id: loaded.base.id,
        mode,
        from,
        facing,
        targets: [],
        hit: null,
        reason: 'TARGET_UNKNOWN',
      };
    }
    throw error;
  }
  if (found === null && namedTarget !== undefined) {
    // An id that exists but is not in an interactable group is a different answer
    // from an id that does not exist at all.
    const known = index.entity(namedTarget) !== undefined;
    return {
      map_id: loaded.base.id,
      mode,
      from,
      facing,
      targets: [],
      hit: null,
      reason: known ? 'TARGET_NOT_INTERACTABLE' : 'TARGET_UNKNOWN',
    };
  }
  if (found === null) {
    return {
      map_id: loaded.base.id,
      mode,
      from,
      facing,
      targets: [],
      hit: null,
      reason: 'NO_TARGET',
    };
  }
  if (query.verb !== undefined && !found.verbs.includes(query.verb)) {
    return {
      map_id: loaded.base.id,
      mode,
      from,
      facing,
      targets: [found],
      hit: null,
      reason: 'VERB_UNSUPPORTED',
    };
  }
  const target = found;
  const distance = Math.hypot(target.pos[0] - from[0], target.pos[1] - from[1]);
  if (distance > maxRange) {
    return {
      map_id: loaded.base.id,
      mode,
      from,
      facing,
      targets: [target],
      hit: null,
      reason: 'OUT_OF_RANGE',
    };
  }
  return { map_id: loaded.base.id, mode, from, facing, targets: [target], hit: target };
}

export function interactionIssues(map: BaseMap): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  const [width, height] = map.coord.size;
  for (const hotspot of map.entities.hotspots ?? []) {
    if (seen.has(hotspot.id)) issues.push(`duplicate hotspot id: ${hotspot.id}`);
    seen.add(hotspot.id);
    const [x, y] = hotspot.pos;
    if (x < 0 || y < 0 || x >= width || y >= height) {
      issues.push(`hotspot ${hotspot.id} is outside the map`);
    }
  }
  return issues;
}

export function assertInteractionTarget(map: BaseMap, id: string): InteractionTarget {
  const hotspot = (map.entities.hotspots ?? []).find((item) => item.id === id);
  if (hotspot !== undefined) return hotspotTarget(hotspot);
  throw new MapQueryError('UNKNOWN_ID', `unknown hotspot: ${id}`);
}
