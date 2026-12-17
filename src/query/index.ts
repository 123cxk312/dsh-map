import { inBounds, isGridType } from '../map/coord.ts';
import type { DynActorState } from '../core/hash/types.ts';
import type { DynFactView } from '../map/dyn-facts.ts';
import type { BaseMap, CoordSpec, LoadedMap, Pos } from '../map/types.ts';

export type PointRef = string | Pos;

export interface IndexedEntity {
  id: string;
  group: string;
  kind: string;
  name?: string;
  pos: Pos;
  /** Runtime facts are read-only overlays; they never enter BASE. */
  dyn?: boolean;
  state?: DynActorState;
  conf?: number;
  ttl?: number;
  blocking?: boolean;
  /** No real position of its own; `pos` is derived (a route's midpoint). */
  synthetic?: boolean;
}

export interface MapIndexOptions {
  readonly dyn?: readonly DynFactView[];
}

export interface ResolvedPoint {
  pos: Pos;
  label: string;
  id?: string;
  entity?: IndexedEntity;
}

export interface NearResult extends IndexedEntity {
  distance: number;
}

export class MapQueryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MapQueryError';
    this.code = code;
  }
}

const COORDINATE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;

function collectEntities(base: BaseMap): IndexedEntity[] {
  const entities: IndexedEntity[] = [];
  for (const spawn of base.entities.spawns ?? []) {
    entities.push({ id: spawn.id, group: 'spawn', kind: 'spawn', pos: spawn.pos });
  }
  for (const slot of base.entities.slots ?? []) {
    entities.push({ id: slot.id, group: 'slot', kind: 'slot', pos: slot.pos });
  }
  for (const resource of base.entities.resources ?? []) {
    entities.push({ id: resource.id, group: 'resource', kind: resource.kind, pos: resource.pos });
  }
  for (const objective of base.entities.objectives ?? []) {
    entities.push({
      id: objective.id,
      group: 'objective',
      kind: objective.kind,
      pos: objective.pos,
      ...(objective.name === undefined ? {} : { name: objective.name }),
    });
  }
  for (const poi of base.entities.pois ?? []) {
    entities.push({
      id: poi.id,
      group: 'poi',
      kind: poi.kind,
      pos: poi.pos,
      ...(poi.name === undefined ? {} : { name: poi.name }),
    });
  }
  for (const hotspot of base.entities.hotspots ?? []) {
    entities.push({ id: hotspot.id, group: 'hotspot', kind: hotspot.kind ?? 'hotspot', pos: hotspot.pos });
  }
  for (const hazard of base.entities.hazards ?? []) {
    entities.push({ id: hazard.id, group: 'hazard', kind: hazard.kind ?? 'hazard', pos: hazard.pos });
  }
  for (const choke of base.derived?.chokes ?? []) {
    entities.push({ id: choke.id, group: 'choke', kind: 'choke', pos: choke.pos });
  }
  for (const platform of base.entities.platforms ?? []) {
    entities.push({
      id: platform.id,
      group: 'platform',
      kind: platform.kind ?? 'platform',
      pos: platform.pos,
    });
  }
  for (const pipe of base.entities.pipes ?? []) {
    entities.push({ id: pipe.id, group: 'pipe', kind: 'pipe', pos: pipe.pos });
  }
  for (const portal of base.entities.portals ?? []) {
    entities.push({ id: portal.id, group: 'portal', kind: 'portal', pos: portal.pos });
  }
  for (const lane of base.entities.lanes ?? []) {
    // A lane is a path, not a point. Index its first waypoint so `resolve`/`near` can name it; a lane with no
    // waypoints has no defensible position and is skipped rather than placed at an invented one.
    const start = lane.waypoints?.[0];
    if (start === undefined) continue;
    entities.push({ id: lane.id, group: 'lane', kind: 'lane', pos: start });
  }
  // Routes reference two entity ids; they can only be placed after those ids exist. The midpoint is the route's
  // own position, and a route whose endpoint is not indexed is skipped (its position would be a guess).
  const positions = new Map(entities.map((entity) => [entity.id, entity.pos]));
  for (const route of base.derived?.routes ?? []) {
    const from = positions.get(route.from);
    const to = positions.get(route.to);
    if (from === undefined || to === undefined) continue;
    entities.push({
      id: route.id,
      group: 'route',
      kind: 'route',
      pos: [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2],
      synthetic: true,
    });
  }
  return entities;
}

function distance(a: Pos, b: Pos): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function collectDynEntities(facts: readonly DynFactView[]): IndexedEntity[] {
  return facts.map((fact) => ({
    id: fact.actor.id,
    group: 'actor',
    kind: fact.actor.kind,
    pos: fact.actor.pos,
    dyn: true,
    state: fact.state,
    conf: fact.conf,
    ...(fact.actor.ttl === undefined ? {} : { ttl: fact.actor.ttl }),
    ...(fact.blocking ? { blocking: true } : {}),
  }));
}

/** Next hints quote a coordinate label such as "(13,0)"; accept one matching pair of parentheses. */
function unwrapCoordinate(text: string): string {
  return text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1).trim() : text;
}

/**
 * A midpoint such as (4.5, 9) is a display coordinate, not a cell. On a grid map
 * it can be served by flooring — the cell that contains the point — but only
 * when the point itself is inside the map. Out-of-bounds fractions stay rejected.
 */
function snapToCell(coord: CoordSpec | undefined, pos: Pos): Pos | undefined {
  if (!coord || !Array.isArray(coord.size)) return undefined;
  if (!isGridType(coord.type)) return undefined;
  if (pos.every(Number.isInteger)) return undefined;
  if (![pos[0], pos[1]].every(Number.isFinite)) return undefined;
  const [w, h] = coord.size;
  if (pos[0] < 0 || pos[1] < 0 || pos[0] >= w || pos[1] >= h) return undefined;
  return [Math.floor(pos[0]), Math.floor(pos[1])];
}

export class MapIndex {
  readonly map: LoadedMap;
  readonly entities: IndexedEntity[];
  readonly dyn: readonly DynFactView[];
  private readonly byId = new Map<string, IndexedEntity>();
  private readonly byGroup = new Map<string, IndexedEntity[]>();

  constructor(map: LoadedMap, options: MapIndexOptions = {}) {
    this.map = map;
    this.dyn = options.dyn ?? [];
    const baseEntities = collectEntities(map.base);
    const baseIds = new Set(baseEntities.map((entity) => entity.id));
    // BASE always wins id collisions; B-25 flags duplicate DYN ids for writers.
    this.entities = [
      ...baseEntities,
      ...collectDynEntities(this.dyn).filter((entity) => !baseIds.has(entity.id)),
    ];
    for (const entity of this.entities) {
      this.byId.set(entity.id, entity);
      const group = this.byGroup.get(entity.group) ?? [];
      group.push(entity);
      this.byGroup.set(entity.group, group);
    }
  }

  entity(id: string): IndexedEntity | undefined {
    return this.byId.get(id);
  }

  group(name: string): IndexedEntity[] {
    return this.byGroup.get(name) ?? [];
  }

  resolve(ref: PointRef): ResolvedPoint {
    if (Array.isArray(ref)) {
      const raw: Pos = [ref[0], ref[1]];
      if (!Number.isFinite(raw[0]) || !Number.isFinite(raw[1])) {
        throw new MapQueryError('INVALID_POINT', 'point must contain finite numbers');
      }
      const pos = inBounds(this.map.base.coord, raw)
        ? raw
        : snapToCell(this.map.base.coord, raw);
      if (pos === undefined) {
        throw new MapQueryError('OUT_OF_BOUNDS', `point (${raw[0]},${raw[1]}) is outside the map`);
      }
      // The label keeps the coordinate the caller wrote; `pos` is the cell used for math.
      return { pos, label: `(${raw[0]},${raw[1]})` };
    }

    const text = ref.trim();
    const entity = this.byId.get(text);
    if (entity) {
      return { pos: entity.pos, label: entity.id, id: entity.id, entity };
    }
    const match = COORDINATE.exec(unwrapCoordinate(text));
    if (match) {
      const raw: Pos = [Number(match[1]), Number(match[2])];
      const pos = inBounds(this.map.base.coord, raw)
        ? raw
        : snapToCell(this.map.base.coord, raw);
      if (pos === undefined) {
        throw new MapQueryError('OUT_OF_BOUNDS', `point (${raw[0]},${raw[1]}) is outside the map`);
      }
      return { pos, label: `(${raw[0]},${raw[1]})` };
    }
    throw new MapQueryError('UNKNOWN_ID', `unknown entity id: ${text}`);
  }

  near(at: PointRef, radius = Number.POSITIVE_INFINITY, kinds?: string[], k = 10): NearResult[] {
    const origin = this.resolve(at).pos;
    const filters =
      kinds && kinds.length > 0 ? new Set(kinds.map((kind) => kind.toLowerCase())) : undefined;
    const results: NearResult[] = [];
    for (const entity of this.entities) {
      if (filters && !filters.has(entity.kind.toLowerCase()) && !filters.has(entity.group.toLowerCase())) {
        continue;
      }
      const d = distance(origin, entity.pos);
      if (d <= radius) results.push({ ...entity, distance: d });
    }
    results.sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id));
    return results.slice(0, Math.max(0, Math.trunc(k)));
  }

  nearest(at: PointRef, kinds?: string[], k = 1): NearResult[] {
    return this.near(at, Number.POSITIVE_INFINITY, kinds, k);
  }

  search(query: string, k = 10): IndexedEntity[] {
    const text = query.trim().toLowerCase();
    if (text.length === 0) return [];
    const scored: Array<{ entity: IndexedEntity; score: number }> = [];
    for (const entity of this.entities) {
      const id = entity.id.toLowerCase();
      const name = entity.name?.toLowerCase();
      const group = entity.group.toLowerCase();
      const kind = entity.kind.toLowerCase();
      let score = Number.POSITIVE_INFINITY;
      if (id === text) score = 0;
      else if (name === text) score = 1;
      else if (group === text) score = 2;
      else if (kind === text) score = 3;
      else if (id.startsWith(text)) score = 4;
      else if (name?.startsWith(text)) score = 5;
      else if (group.startsWith(text)) score = 6;
      else if (kind.startsWith(text)) score = 7;
      else if (id.includes(text)) score = 8;
      else if (name?.includes(text)) score = 9;
      else if (group.includes(text)) score = 10;
      else if (kind.includes(text)) score = 11;
      if (Number.isFinite(score)) scored.push({ entity, score });
    }
    scored.sort((a, b) => a.score - b.score || a.entity.id.localeCompare(b.entity.id));
    return scored.slice(0, Math.max(0, Math.trunc(k))).map((item) => item.entity);
  }
}
