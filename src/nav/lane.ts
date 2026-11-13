import type { Lane, LoadedMap, Pos } from '../map/types.ts';

export interface LaneSegment {
  readonly laneId: string;
  readonly index: number;
  readonly from: Pos;
  readonly to: Pos;
  readonly length: number;
  readonly width: number;
  /** Direction of travel along the segment. */
  readonly forward: boolean;
}

export interface LaneGraph {
  readonly lanes: readonly Lane[];
  readonly segments: readonly LaneSegment[];
  /** Lane id -> segments in travel order. */
  readonly byLane: ReadonlyMap<string, readonly LaneSegment[]>;
}

export interface LaneRouteOptions {
  readonly fromLane?: string;
  readonly toLane?: string;
  readonly from?: Pos;
  readonly to?: Pos;
  /** Penalty applied when switching lanes (junction cost). Default 2. */
  readonly transferCost?: number;
}

export interface LaneRoute {
  readonly found: boolean;
  readonly lanes: readonly string[];
  readonly path: Pos[];
  readonly cost: number;
  readonly reason?: 'NO_LANES' | 'NO_PATH' | 'NO_CONNECTION';
}

function distance(a: Pos, b: Pos): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Build directed lane segments from BASE lane waypoints. */
export function buildLaneGraph(map: LoadedMap): LaneGraph {
  const lanes = map.base.entities.lanes ?? [];
  const segments: LaneSegment[] = [];
  const byLane = new Map<string, LaneSegment[]>();
  for (const lane of lanes) {
    const points = lane.waypoints ?? [];
    if (points.length < 2) {
      byLane.set(lane.id, []);
      continue;
    }
    const list: LaneSegment[] = [];
    for (let i = 1; i < points.length; i++) {
      const from = points[i - 1]!;
      const to = points[i]!;
      const segment: LaneSegment = {
        laneId: lane.id,
        index: i - 1,
        from,
        to,
        length: distance(from, to),
        width: lane.width ?? 1,
        forward: lane.direction !== 'backward',
      };
      segments.push(segment);
      list.push(segment);
      if (lane.direction === 'both') {
        const reverse: LaneSegment = {
          laneId: lane.id,
          index: i - 1,
          from: to,
          to: from,
          length: segment.length,
          width: segment.width,
          forward: false,
        };
        segments.push(reverse);
        list.push(reverse);
      }
    }
    byLane.set(lane.id, list);
  }
  return { lanes, segments, byLane };
}

interface Node {
  readonly laneId: string;
  readonly point: Pos;
  readonly index: number;
}

/** Nearest lane endpoint to a point, used to enter/exit lanes from arbitrary positions. */
function nearestNode(graph: LaneGraph, point: Pos): { node: Node; distance: number } | null {
  let best: { node: Node; distance: number } | null = null;
  for (const [laneId, segments] of graph.byLane) {
    if (segments.length === 0) continue;
    const first = segments[0]!;
    const last = segments[segments.length - 1]!;
    for (const candidate of [
      { node: { laneId, point: first.from, index: 0 }, distance: distance(point, first.from) },
      {
        node: { laneId, point: last.to, index: segments.length },
        distance: distance(point, last.to),
      },
    ]) {
      if (best === null || candidate.distance < best.distance) best = candidate;
    }
  }
  return best;
}

/**
 * Lane-graph shortest path.
 *
 * Segments connect head-to-tail inside a lane; switching lanes is allowed when
 * two segment endpoints coincide (same junction) and costs `transferCost`.
 * This keeps MOBA/TD routing on lanes instead of forcing grid A*.
 */
export function computeLaneRoute(
  map: LoadedMap,
  options: LaneRouteOptions = {},
): LaneRoute {
  const graph = buildLaneGraph(map);
  if (graph.segments.length === 0) {
    return { found: false, lanes: [], path: [], cost: Number.POSITIVE_INFINITY, reason: 'NO_LANES' };
  }
  const transferCost = Math.max(0, options.transferCost ?? 2);

  let startNode: Node | null = null;
  if (options.fromLane !== undefined) {
    const segments = graph.byLane.get(options.fromLane);
    if (segments === undefined || segments.length === 0) {
      return { found: false, lanes: [], path: [], cost: Number.POSITIVE_INFINITY, reason: 'NO_LANES' };
    }
    startNode = { laneId: options.fromLane, point: segments[0]!.from, index: 0 };
  } else if (options.from !== undefined) {
    const nearest = nearestNode(graph, options.from);
    if (nearest === null) {
      return { found: false, lanes: [], path: [], cost: Number.POSITIVE_INFINITY, reason: 'NO_PATH' };
    }
    startNode = nearest.node;
  }
  if (startNode === null) {
    return { found: false, lanes: [], path: [], cost: Number.POSITIVE_INFINITY, reason: 'NO_PATH' };
  }

  // Dijkstra over (laneId, nextSegmentIndex). `index` is the array position of
  // the segment about to be traversed; `point` is the current position.
  interface State {
    readonly laneId: string;
    readonly index: number;
    readonly point: Pos;
    readonly cost: number;
    readonly path: Pos[];
    readonly lanes: string[];
  }
  const stateKey = (laneId: string, index: number): string => `${laneId}:${index}`;
  const best = new Map<string, number>();
  const queue: State[] = [];

  const startSegments = graph.byLane.get(startNode.laneId) ?? [];
  const startIndex = startSegments.findIndex(
    (segment) =>
      segment.from[0] === startNode!.point[0] && segment.from[1] === startNode!.point[1],
  );
  if (startIndex < 0) {
    return { found: false, lanes: [], path: [], cost: Number.POSITIVE_INFINITY, reason: 'NO_PATH' };
  }
  const initialPath =
    options.from === undefined ? [startNode.point] : [options.from, startNode.point];
  queue.push({
    laneId: startNode.laneId,
    index: startIndex,
    point: startNode.point,
    cost: 0,
    path: initialPath,
    lanes: [startNode.laneId],
  });
  best.set(stateKey(startNode.laneId, startIndex), 0);

  const goalLane = options.toLane;
  let winner: State | null = null;

  while (queue.length > 0) {
    queue.sort((a, b) => a.cost - b.cost);
    const current = queue.shift()!;
    if (
      (best.get(stateKey(current.laneId, current.index)) ?? Number.POSITIVE_INFINITY) <
      current.cost
    ) {
      continue;
    }

    const segments = graph.byLane.get(current.laneId) ?? [];
    const atLaneEnd = current.index >= segments.length;

    if (goalLane !== undefined) {
      if (current.laneId === goalLane && atLaneEnd) {
        winner = current;
        break;
      }
    } else if (options.to !== undefined) {
      const remaining = Math.hypot(
        current.point[0] - options.to[0],
        current.point[1] - options.to[1],
      );
      if (remaining < 1e-9) {
        winner = current;
        break;
      }
      if (atLaneEnd && remaining <= 0.5) {
        winner = {
          ...current,
          cost: current.cost + remaining,
          path: [...current.path, options.to],
        };
        break;
      }
    }

    if (!atLaneEnd) {
      // Walk the next segment of this lane.
      const segment = segments[current.index]!;
      const cost = current.cost + segment.length;
      const key = stateKey(current.laneId, current.index + 1);
      if (cost < (best.get(key) ?? Number.POSITIVE_INFINITY)) {
        best.set(key, cost);
        queue.push({
          laneId: current.laneId,
          index: current.index + 1,
          point: segment.to,
          cost,
          path: [...current.path, segment.to],
          lanes: current.lanes,
        });
      }
      continue;
    }

    // At a junction: transfer to another lane whose first segment starts here.
    for (const [laneId, laneSegments] of graph.byLane) {
      if (laneId === current.laneId) continue;
      for (let i = 0; i < laneSegments.length; i++) {
        const candidate = laneSegments[i]!;
        if (
          Math.hypot(
            candidate.from[0] - current.point[0],
            candidate.from[1] - current.point[1],
          ) > 1e-9
        ) {
          continue;
        }
        const cost = current.cost + transferCost;
        const key = stateKey(laneId, i);
        if (cost >= (best.get(key) ?? Number.POSITIVE_INFINITY)) continue;
        best.set(key, cost);
        queue.push({
          laneId,
          index: i,
          point: candidate.from,
          cost,
          path: [...current.path],
          lanes: current.lanes.includes(laneId) ? current.lanes : [...current.lanes, laneId],
        });
      }
    }
  }

  if (winner === null) {
    return { found: false, lanes: [], path: [], cost: Number.POSITIVE_INFINITY, reason: 'NO_CONNECTION' };
  }
  return {
    found: true,
    lanes: winner.lanes,
    path: winner.path,
    cost: winner.cost,
  };
}

/** Lane-level validation: waypoints in bounds, at least two points, unique ids. */
export function laneIssues(map: LoadedMap): string[] {
  const issues: string[] = [];
  const [width, height] = map.base.coord.size;
  const seen = new Set<string>();
  for (const lane of map.base.entities.lanes ?? []) {
    if (seen.has(lane.id)) issues.push(`duplicate lane id ${lane.id}`);
    seen.add(lane.id);
    const points = lane.waypoints ?? [];
    if (points.length < 2) issues.push(`lane ${lane.id} needs at least two waypoints`);
    for (const [x, y] of points) {
      if (x < 0 || y < 0 || x >= width || y >= height) {
        issues.push(`lane ${lane.id} waypoint ${x},${y} is outside the map`);
      }
    }
  }
  return issues;
}
