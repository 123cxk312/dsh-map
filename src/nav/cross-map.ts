import type { Portal, Pos } from '../map/types.ts';
import type { VarContext } from '../map/var.ts';
import { computeRoute } from './route.ts';
import type { MapStore } from '../map/store.ts';
import type { WorldSnapshot } from '../map/world.ts';
import type { PortalTarget } from '../map/types.ts';
import { MapIndex } from '../query/index.ts';

export interface PortalEdge {
  readonly mapId: string;
  readonly portalId: string;
  readonly pos: Pos;
  readonly to: PortalTarget;
  readonly cost: number;
  readonly oneWay: boolean;
  readonly req?: Portal['req'];
}

export interface PortalRequirement {
  readonly quest?: string;
  readonly state?: string;
  readonly save?: string;
  readonly flag?: string;
  readonly eq?: boolean;
}

export interface CrossMapLeg {
  readonly map_id: string;
  readonly from: Pos;
  readonly to: Pos;
  readonly cost: number;
  readonly path: Pos[];
  readonly via_portal?: string;
}

export interface CrossMapRoute {
  readonly found: boolean;
  readonly from: { map_id: string; pos: Pos };
  readonly to: { map_id: string; pos: Pos };
  readonly legs: readonly CrossMapLeg[];
  readonly cost: number;
  readonly maps: readonly string[];
  readonly reason?: 'NO_PATH' | 'UNREACHABLE' | 'REQUIREMENT' | 'PORTAL_MISSING';
  readonly missing?: readonly PortalRequirement[];
}

export interface PortalGraphOptions {
  /** Supplied when the caller already has loaded snapshots. */
  readonly snapshots: ReadonlyMap<string, WorldSnapshot | undefined>;
  /** Context used to evaluate portal requirements. */
  readonly context?: VarContext;
}

/** Flatten every portal with a cross-map target into directed edges. */
export function collectPortalEdges(
  snapshots: ReadonlyMap<string, WorldSnapshot | undefined>,
): PortalEdge[] {
  const edges: PortalEdge[] = [];
  for (const [mapId, snapshot] of snapshots) {
    if (snapshot === undefined) continue;
    for (const portal of snapshot.base.entities.portals ?? []) {
      if (portal.to === undefined) continue;
      edges.push({
        mapId,
        portalId: portal.id,
        pos: portal.pos,
        to: portal.to,
        cost: portal.cost ?? 1,
        oneWay: portal.one_way === true,
        ...(portal.req === undefined ? {} : { req: portal.req }),
      });
    }
  }
  return edges;
}

/** Evaluate a portal requirement against the current VAR context. */
export function portalRequirementMet(
  req: PortalRequirement | undefined,
  context: VarContext | undefined,
): boolean {
  if (req === undefined) return true;
  if (req.quest !== undefined) {
    const state = context?.quests?.[req.quest];
    if (state === undefined) return false;
    if (req.state !== undefined && state !== req.state) return false;
  }
  if (req.save !== undefined && context?.save !== req.save) return false;
  if (req.flag !== undefined) {
    const value = context?.flags?.[req.flag] ?? false;
    if (value !== (req.eq ?? true)) return false;
  }
  return true;
}

function describeRequirement(req: PortalRequirement): string {
  const parts: string[] = [];
  if (req.quest !== undefined) parts.push(`quest:${req.quest}${req.state === undefined ? '' : `=${req.state}`}`);
  if (req.save !== undefined) parts.push(`save:${req.save}`);
  if (req.flag !== undefined) parts.push(`flag:${req.flag}=${req.eq ?? true}`);
  return parts.join(' ');
}

/**
 * Multi-map search: build the map-transition graph from cross-map portals,
 * then Dijkstra over (map, portal) states. Condition-gated portals are skipped
 * and reported, so callers can say what is missing.
 */
export function findMapChain(
  edges: readonly PortalEdge[],
  fromMap: string,
  toMap: string,
  context: VarContext | undefined,
): { maps: string[] | null; missing: PortalRequirement[]; edges: PortalEdge[] | null } {
  if (fromMap === toMap) return { maps: [fromMap], missing: [], edges: [] };
  const adjacency = new Map<string, PortalEdge[]>();
  for (const edge of edges) {
    const list = adjacency.get(edge.mapId) ?? [];
    list.push(edge);
    adjacency.set(edge.mapId, list);
  }
  const missing: PortalRequirement[] = [];
  const blocked = new Set<string>();
  const distance = new Map<string, number>([[fromMap, 0]]);
  const parent = new Map<string, { map: string; edge: PortalEdge }>();
  const visited = new Set<string>();
  const queue: Array<{ map: string; cost: number }> = [{ map: fromMap, cost: 0 }];

  while (queue.length > 0) {
    queue.sort((a, b) => a.cost - b.cost);
    const current = queue.shift()!;
    if (visited.has(current.map)) continue;
    visited.add(current.map);
    if (current.map === toMap) break;
    for (const edge of adjacency.get(current.map) ?? []) {
      if (!portalRequirementMet(edge.req, context)) {
        const description = edge.req === undefined ? '' : describeRequirement(edge.req);
        if (description.length > 0 && !missing.some((item) => describeRequirement(item) === description)) {
          missing.push(edge.req!);
        }
        blocked.add(edge.portalId);
        continue;
      }
      const cost = current.cost + edge.cost + 1;
      if (cost >= (distance.get(edge.to.map_id) ?? Number.POSITIVE_INFINITY)) continue;
      distance.set(edge.to.map_id, cost);
      parent.set(edge.to.map_id, { map: current.map, edge });
      queue.push({ map: edge.to.map_id, cost });
    }
  }

  if (!distance.has(toMap)) return { maps: null, missing, edges: null };
  const chain: string[] = [toMap];
  const chainEdges: PortalEdge[] = [];
  let cursor = toMap;
  while (cursor !== fromMap) {
    const previous = parent.get(cursor);
    if (previous === undefined) return { maps: null, missing, edges: null };
    chain.push(previous.map);
    // `previous.edge` is the edge that entered `cursor`; reversing both keeps them aligned with `chain`.
    chainEdges.push(previous.edge);
    cursor = previous.map;
  }
  chain.reverse();
  chainEdges.reverse();
  void blocked;
  return { maps: chain, missing, edges: chainEdges };
}

export interface CrossMapRouteOptions {
  readonly store: MapStore;
  readonly fromMap: string;
  readonly toMap: string;
  readonly from: Pos | string;
  readonly to: Pos | string;
  readonly context?: VarContext;
  /** Loader used in tests; defaults to loadWorldSnapshot. */
  readonly load?: (mapId: string) => Promise<WorldSnapshot>;
  readonly movement?: 'grid4' | 'grid8';
}

/** Route across maps by chaining per-map A* legs through portals. */
export async function crossMapRoute(options: CrossMapRouteOptions): Promise<CrossMapRoute> {
  const loadSnapshot =
    options.load ??
    (async (mapId: string) => {
      const { loadWorldSnapshot } = await import('../map/world.ts');
      return loadWorldSnapshot(options.store, mapId, {
        ...(options.context === undefined ? {} : { context: options.context }),
      });
    });

  const snapshots = new Map<string, import('../map/world.ts').WorldSnapshot>();
  const ensure = async (mapId: string): Promise<import('../map/world.ts').WorldSnapshot | undefined> => {
    const cached = snapshots.get(mapId);
    if (cached !== undefined) return cached;
    try {
      const snapshot = await loadSnapshot(mapId);
      snapshots.set(mapId, snapshot);
      return snapshot;
    } catch {
      return undefined;
    }
  };

  const startSnapshot = await ensure(options.fromMap);
  const goalSnapshot = await ensure(options.toMap);
  if (startSnapshot === undefined || goalSnapshot === undefined) {
    return {
      found: false,
      from: { map_id: options.fromMap, pos: [0, 0] },
      to: { map_id: options.toMap, pos: [0, 0] },
      legs: [],
      cost: Number.POSITIVE_INFINITY,
      maps: [],
      reason: 'NO_PATH',
    };
  }

  const startResolved = resolveOn(startSnapshot, options.from);
  const goalResolved = resolveOn(goalSnapshot, options.to);

  // Discover the map chain lazily: only portals on the frontier are loaded.
  const edges: PortalEdge[] = [];
  const seenMaps = new Set<string>();
  const frontier: string[] = [options.fromMap];
  while (frontier.length > 0) {
    const mapId = frontier.shift()!;
    if (seenMaps.has(mapId)) continue;
    seenMaps.add(mapId);
    const snapshot = await ensure(mapId);
    if (snapshot === undefined) continue;
    for (const portal of snapshot.base.entities.portals ?? []) {
      if (portal.to === undefined) continue;
      edges.push({
        mapId,
        portalId: portal.id,
        pos: portal.pos,
        to: portal.to,
        cost: portal.cost ?? 1,
        oneWay: portal.one_way === true,
        ...(portal.req === undefined ? {} : { req: portal.req }),
      });
      if (!seenMaps.has(portal.to.map_id)) frontier.push(portal.to.map_id);
    }
  }

  const chain = findMapChain(
    edges,
    options.fromMap,
    options.toMap,
    options.context,
  );
  if (chain.maps === null) {
    return {
      found: false,
      from: { map_id: options.fromMap, pos: startResolved.pos },
      to: { map_id: options.toMap, pos: goalResolved.pos },
      legs: [],
      cost: Number.POSITIVE_INFINITY,
      maps: [],
      reason: chain.missing.length > 0 ? 'REQUIREMENT' : 'NO_PATH',
      missing: chain.missing,
    };
  }

  const legs: CrossMapLeg[] = [];
  let total = 0;
  let cursorMap = options.fromMap;
  let cursorPoint = startResolved.pos;
  for (let i = 0; i < chain.maps.length; i++) {
    const mapId = chain.maps[i]!;
    if (i === chain.maps.length - 1) {
      const snapshot = await ensure(mapId);
      if (snapshot === undefined) break;
      const leg = routeLeg(snapshot, cursorPoint, goalResolved.pos, options.movement);
      if (leg === null) {
        return {
          found: false,
          from: { map_id: options.fromMap, pos: startResolved.pos },
          to: { map_id: options.toMap, pos: goalResolved.pos },
          legs,
          cost: Number.POSITIVE_INFINITY,
          maps: chain.maps,
          reason: 'NO_PATH',
        };
      }
      legs.push({ map_id: mapId, ...leg });
      total += leg.cost;
      break;
    }
    const nextMap = chain.maps[i + 1]!;
    // Use the edge the chain actually chose. `edges.find` picked the first portal between two maps, which could
    // be the one a requirement had just rejected.
    const edge = chain.edges?.[i];
    if (edge === undefined) {
      return {
        found: false,
        from: { map_id: options.fromMap, pos: startResolved.pos },
        to: { map_id: options.toMap, pos: goalResolved.pos },
        legs,
        cost: Number.POSITIVE_INFINITY,
        maps: chain.maps,
        reason: 'NO_PATH',
      };
    }
    // Defence in depth: the chain filtered on requirements, but context is evaluated again here so a caller
    // cannot get a route through a gate the final check would reject.
    if (!portalRequirementMet(edge.req, options.context)) {
      return {
        found: false,
        from: { map_id: options.fromMap, pos: startResolved.pos },
        to: { map_id: options.toMap, pos: goalResolved.pos },
        legs,
        cost: Number.POSITIVE_INFINITY,
        maps: chain.maps,
        reason: 'REQUIREMENT',
        missing: edge.req === undefined ? [] : [edge.req],
      };
    }
    const snapshot = await ensure(mapId);
    if (snapshot === undefined) break;
    const leg = routeLeg(snapshot, cursorPoint, edge.pos, options.movement);
    if (leg === null) {
      return {
        found: false,
        from: { map_id: options.fromMap, pos: startResolved.pos },
        to: { map_id: options.toMap, pos: goalResolved.pos },
        legs,
        cost: Number.POSITIVE_INFINITY,
        maps: chain.maps,
        reason: 'NO_PATH',
      };
    }
    legs.push({ map_id: mapId, ...leg, via_portal: edge.portalId });
    total += leg.cost + edge.cost;
    cursorMap = nextMap;
    const targetSnapshot = await ensure(nextMap);
    if (targetSnapshot === undefined) {
      return {
        found: false,
        from: { map_id: options.fromMap, pos: startResolved.pos },
        to: { map_id: options.toMap, pos: goalResolved.pos },
        legs,
        cost: Number.POSITIVE_INFINITY,
        maps: chain.maps,
        reason: 'PORTAL_MISSING',
      };
    }
    const targetPortal = (targetSnapshot.base.entities.portals ?? []).find(
      (portal) => portal.id === edge.to.portal_id,
    );
    if (targetPortal === undefined) {
      // The edge points at a portal the target map does not have. Continuing would place the next leg at the old
      // cursor and still report `found: true`, which is a silently wrong route.
      return {
        found: false,
        from: { map_id: options.fromMap, pos: startResolved.pos },
        to: { map_id: options.toMap, pos: goalResolved.pos },
        legs,
        cost: Number.POSITIVE_INFINITY,
        maps: chain.maps,
        reason: 'PORTAL_MISSING',
      };
    }
    cursorPoint = targetPortal.pos;
  }
  void cursorMap;

  return {
    found: true,
    from: { map_id: options.fromMap, pos: startResolved.pos },
    to: { map_id: options.toMap, pos: goalResolved.pos },
    legs,
    cost: total,
    maps: chain.maps,
  };
}

function resolveOn(snapshot: WorldSnapshot, ref: Pos | string): { pos: Pos; label: string } {
  const index = new MapIndex(snapshot.map, { dyn: snapshot.facts });
  const resolved = index.resolve(ref);
  return { pos: resolved.pos, label: resolved.label };
}

function routeLeg(
  snapshot: WorldSnapshot,
  from: Pos,
  to: Pos,
  movement: 'grid4' | 'grid8' | undefined,
): { from: Pos; to: Pos; cost: number; path: Pos[] } | null {
  const index = new MapIndex(snapshot.map, { dyn: snapshot.facts });
  const result = computeRoute(index, from, to, {
    ...(movement === undefined ? {} : { movement }),
    landmarks: 0,
  });
  if (!result.found) return null;
  return { from: result.from.pos, to: result.to.pos, cost: result.cost, path: result.path };
}
