import type { Pos } from '../map/types.ts';

export const EXPERIENCE_SCHEMA = 'dsh-map/experience/1' as const;

export interface ExperienceNode {
  readonly id: string;
  readonly map_id: string;
  readonly pos: Pos;
  readonly kind?: string;
  conf: number;
  hits: number;
  last_used: number;
}

export interface ExperienceEdge {
  readonly id: string;
  readonly map_id: string;
  readonly from: string;
  readonly to: string;
  time: number;
  risk: number;
  resource: number;
  success: number;
  hits: number;
  last_used: number;
  conf: number;
  source?: string;
  tags?: string[];
}

export interface ExperienceCase {
  readonly id: string;
  readonly map_id: string;
  readonly from: string;
  readonly to: string;
  readonly profile?: string;
  readonly landmarks: string[];
  readonly cost: number;
  readonly risk: number;
  readonly map_version: number;
  readonly base_hash: string;
  readonly created: number;
  hits: number;
  ttl?: number;
}

export interface ExperienceGraph {
  readonly schema: typeof EXPERIENCE_SCHEMA;
  readonly map_id: string;
  readonly base_hash: string;
  readonly map_version: number;
  nodes: ExperienceNode[];
  edges: ExperienceEdge[];
  cases?: ExperienceCase[];
}

export interface TraversalObservation {
  readonly time?: number;
  readonly risk?: number;
  readonly resource?: number;
  readonly ok?: boolean;
}

export interface LearnOptions {
  /** Nodes closer than this (tiles) are merged. Default 1. */
  readonly mergeDistance?: number;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly now?: number;
}

export interface ExperienceProfile {
  readonly id: string;
  readonly maxRisk: number;
  /** Experience path may be up to this factor of the base cost. */
  readonly tolerance: number;
  readonly riskWeight: number;
  readonly resourceWeight: number;
  readonly timeWeight: number;
}

export const EXPERIENCE_PROFILES: Readonly<Record<string, ExperienceProfile>> = {
  fast: { id: 'fast', maxRisk: 0.6, tolerance: 1.02, riskWeight: 0.5, resourceWeight: 0.2, timeWeight: 1 },
  safe: { id: 'safe', maxRisk: 0.2, tolerance: 1.2, riskWeight: 4, resourceWeight: 1, timeWeight: 0.6 },
  stealth: { id: 'stealth', maxRisk: 0.1, tolerance: 1.2, riskWeight: 8, resourceWeight: 1, timeWeight: 0.4 },
  collect: { id: 'collect', maxRisk: 0.5, tolerance: 1.25, riskWeight: 1, resourceWeight: 2, timeWeight: 0.5 },
};

/**
 * Unit conversions for the experience cost.
 *
 * The cost is **weighted seconds**: connector distance is converted from tiles at one second per tile, and every
 * edge term carries its own unit constant. Without this the connector stayed in tiles while edge time was in
 * seconds, and `risk * 2` was an unexplained magic number. `timeWeight` now scales both the connector and the
 * edge time, so a profile means the same thing along the whole path.
 */
const SECONDS_PER_TILE = 1;
const RISK_SECONDS = 2;
const RESOURCE_SECONDS = 1;
const CONFIDENCE_SECONDS = 1;

export class ExperienceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ExperienceError';
    this.code = code;
  }
}

export function emptyExperienceGraph(
  mapId: string,
  baseHash: string,
  mapVersion: number,
): ExperienceGraph {
  return {
    schema: EXPERIENCE_SCHEMA,
    map_id: mapId,
    base_hash: baseHash,
    map_version: mapVersion,
    nodes: [],
    edges: [],
    cases: [],
  };
}

export function experienceIssues(graph: unknown): string[] {
  const issues: string[] = [];
  if (graph === null || typeof graph !== 'object' || Array.isArray(graph)) {
    return ['experience graph must be an object'];
  }
  const value = graph as Record<string, unknown>;
  if (value.schema !== EXPERIENCE_SCHEMA) issues.push(`schema must be ${EXPERIENCE_SCHEMA}`);
  if (typeof value.map_id !== 'string') issues.push('map_id must be a string');
  if (typeof value.base_hash !== 'string') issues.push('base_hash must be a string');
  if (!Array.isArray(value.nodes)) issues.push('nodes must be an array');
  if (!Array.isArray(value.edges)) issues.push('edges must be an array');
  if (issues.length > 0) return issues;

  const nodeIds = new Set<string>();
  for (const [index, node] of (value.nodes as unknown[]).entries()) {
    if (node === null || typeof node !== 'object') {
      issues.push(`nodes[${index}] must be an object`);
      continue;
    }
    const item = node as Record<string, unknown>;
    if (typeof item.id !== 'string' || item.id.length === 0) issues.push(`nodes[${index}].id is required`);
    else nodeIds.add(item.id);
    if (
      !Array.isArray(item.pos) ||
      item.pos.length !== 2 ||
      !item.pos.every((n) => typeof n === 'number' && Number.isFinite(n))
    ) {
      issues.push(`nodes[${index}].pos must be [x,y]`);
    }
  }
  const pairs = new Set<string>();
  for (const [index, edge] of (value.edges as unknown[]).entries()) {
    if (edge === null || typeof edge !== 'object') {
      issues.push(`edges[${index}] must be an object`);
      continue;
    }
    const item = edge as Record<string, unknown>;
    const from = item.from;
    const to = item.to;
    if (typeof from !== 'string' || !nodeIds.has(from)) {
      issues.push(`edges[${index}].from must reference a node`);
    }
    if (typeof to !== 'string' || !nodeIds.has(to)) {
      issues.push(`edges[${index}].to must reference a node`);
    }
    if (typeof from === 'string' && typeof to === 'string') {
      if (from === to) issues.push(`edges[${index}] cannot be a self loop`);
      const key = from < to ? `${from}>${to}` : `${to}>${from}`;
      if (pairs.has(key)) issues.push(`edges[${index}] duplicates ${from}<->${to}`);
      pairs.add(key);
    }
  }
  return issues;
}

function round3(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function distance(a: Pos, b: Pos): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function edgeKey(from: string, to: string): string {
  return from < to ? `${from}>${to}` : `${to}>${from}`;
}

function nodeAt(graph: ExperienceGraph, pos: Pos, mergeDistance: number): ExperienceNode | undefined {
  let best: ExperienceNode | undefined;
  let bestDistance = mergeDistance;
  for (const node of graph.nodes) {
    const d = distance(node.pos, pos);
    // Strictly closer than one tile merges; exactly one tile stays distinct.
    if (d < bestDistance) {
      best = node;
      bestDistance = d;
    }
  }
  return best;
}

/** Simple direction-change detector used to sample waypoints. */
export function turnsOf(path: readonly Pos[], thresholdDeg = 30): Pos[] {
  if (path.length < 3) return path.slice(1, -1);
  const threshold = (thresholdDeg * Math.PI) / 180;
  const result: Pos[] = [];
  for (let i = 1; i < path.length - 1; i++) {
    const prev = path[i - 1]!;
    const current = path[i]!;
    const next = path[i + 1]!;
    const a: Pos = [current[0] - prev[0], current[1] - prev[1]];
    const b: Pos = [next[0] - current[0], next[1] - current[1]];
    const lenA = Math.hypot(a[0], a[1]);
    const lenB = Math.hypot(b[0], b[1]);
    if (lenA === 0 || lenB === 0) continue;
    const cosine = Math.min(1, Math.max(-1, (a[0] * b[0] + a[1] * b[1]) / (lenA * lenB)));
    if (Math.acos(cosine) > threshold) result.push(current);
  }
  return result;
}

/**
 * Learn from an actually walked path: add nodes at turns/endpoints and update
 * each consecutive edge with the documented exponential smoothing.
 */
export function learnFromTraversal(
  graph: ExperienceGraph,
  path: readonly Pos[],
  observation: TraversalObservation = {},
  options: LearnOptions = {},
): { graph: ExperienceGraph; nodes: number; edges: number } {
  if (path.length < 2) return { graph, nodes: 0, edges: 0 };
  const now = options.now ?? Date.now() / 1000;
  const mergeDistance = options.mergeDistance ?? 1;
  const sample: Pos[] = [path[0]!, ...turnsOf(path), path[path.length - 1]!];
  const unique: Pos[] = [];
  for (const point of sample) {
    if (unique.some((existing) => distance(existing, point) < mergeDistance)) continue;
    unique.push(point);
  }
  if (unique.length < 2) return { graph, nodes: 0, edges: 0 };

  const nodes = graph.nodes.map((node) => ({ ...node }));
  let nodeCount = 0;
  const touched: ExperienceNode[] = [];
  for (const pos of unique) {
    const existing = nodeAt({ ...graph, nodes }, pos, mergeDistance);
    if (existing !== undefined) {
      touched.push(existing);
      continue;
    }
    let id = `N${nodes.length + 1}`;
    while (nodes.some((item) => item.id === id)) {
      id = `N${Number(id.slice(1)) + 1}`;
    }
    const node: ExperienceNode = {
      id,
      map_id: graph.map_id,
      pos: [pos[0], pos[1]],
      kind: 'waypoint',
      conf: 0,
      hits: 0,
      last_used: now,
    };
    nodes.push(node);
    touched.push(node);
    nodeCount += 1;
  }

  const edges = graph.edges.map((edge) => ({ ...edge }));
  let edgeCount = 0;
  const perSegmentTime =
    observation.time === undefined ? undefined : observation.time / Math.max(1, touched.length - 1);
  for (let i = 1; i < touched.length; i++) {
    const from = touched[i - 1]!;
    const to = touched[i]!;
    const key = edgeKey(from.id, to.id);
    const index = edges.findIndex((edge) => edgeKey(edge.from, edge.to) === key);
    const ok = observation.ok !== false;
    if (index < 0) {
      edges.push({
        id: `E${edges.length + 1}`,
        map_id: graph.map_id,
        from: from.id,
        to: to.id,
        time: perSegmentTime ?? 1,
        risk: clamp01(observation.risk ?? 0),
        resource: clamp01(observation.resource ?? 0),
        success: ok ? 1 : 0,
        hits: 1,
        last_used: now,
        conf: Math.min(1, 1 / 5),
        ...(options.source === undefined ? {} : { source: options.source }),
        ...(options.tags === undefined ? {} : { tags: [...options.tags] }),
      });
      edgeCount += 1;
      continue;
    }
    const edge = edges[index]!;
    const hits = edge.hits + 1;
    edge.time =
      perSegmentTime === undefined ? edge.time : 0.8 * edge.time + 0.2 * perSegmentTime;
    edge.risk = 0.9 * edge.risk + 0.1 * clamp01(observation.risk ?? 0);
    edge.resource = 0.9 * edge.resource + 0.1 * clamp01(observation.resource ?? 0);
    edge.success = (edge.success * edge.hits + (ok ? 1 : 0)) / hits;
    edge.hits = hits;
    edge.conf = Math.min(1, hits / 5);
    edge.last_used = now;
    edgeCount += 1;
  }

  for (const node of touched) {
    node.hits += 1;
    node.conf = Math.min(1, node.hits / 5);
    node.last_used = now;
  }

  return {
    graph: { ...graph, nodes, edges },
    nodes: nodeCount,
    edges: edgeCount,
  };
}

export interface ExperienceQuery {
  readonly start: Pos;
  readonly goal: Pos;
  readonly mapVersion: number;
  readonly baseHash: string;
  readonly profile?: string;
  readonly maxNodeDistance?: number;
  /** Base planner result used for the tolerance check. Unit: tiles. */
  readonly baseCost: number;
  /** True when every cell of a segment is walkable in the current snapshot. */
  readonly isClear: (from: Pos, to: Pos) => boolean;
}

export interface ExperienceQueryResult {
  readonly found: boolean;
  readonly used: boolean;
  readonly path: Pos[];
  readonly cost: number;
  readonly risk: number;
  readonly reason?: string;
  readonly nodes: number;
  readonly edges: number;
}

/** Drop the graph when the map version or base hash no longer matches. */
export function invalidateExperience(
  graph: ExperienceGraph,
  mapVersion: number,
  baseHash: string,
): { graph: ExperienceGraph; invalidated: boolean } {
  if (graph.map_version === mapVersion && graph.base_hash === baseHash) {
    return { graph, invalidated: false };
  }
  return {
    graph: emptyExperienceGraph(graph.map_id, baseHash, mapVersion),
    invalidated: true,
  };
}

/** Remove edges whose segment is no longer walkable (VAR close, DYN blocker). */
export function pruneBlockedEdges(
  graph: ExperienceGraph,
  isClear: (from: Pos, to: Pos) => boolean,
): { graph: ExperienceGraph; removed: number } {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const kept: ExperienceEdge[] = [];
  let removed = 0;
  for (const edge of graph.edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (from === undefined || to === undefined) {
      removed += 1;
      continue;
    }
    if (!isClear(from.pos, to.pos)) {
      removed += 1;
      continue;
    }
    kept.push(edge);
  }
  return { graph: { ...graph, edges: kept }, removed };
}

function nearestNodes(
  graph: ExperienceGraph,
  point: Pos,
  k: number,
  isClear: (from: Pos, to: Pos) => boolean,
  maxDistance: number,
): ExperienceNode[] {
  return [...graph.nodes]
    .map((node) => ({ node, d: distance(node.pos, point) }))
    .filter((item) => item.d <= maxDistance && isClear(point, item.node.pos))
    .sort((a, b) => a.d - b.d || (a.node.id < b.node.id ? -1 : 1))
    .slice(0, k)
    .map((item) => item.node);
}

/**
 * Experience route: connect start/goal to the k nearest verified nodes, run a
 * small Dijkstra over learned edges, then accept only if the result respects
 * hard walkability and the profile's tolerance/risk budget.
 */
export function routeWithExperience(
  graph: ExperienceGraph,
  query: ExperienceQuery,
): ExperienceQueryResult {
  const nodes = graph.nodes.length;
  const edges = graph.edges.length;
  const empty: ExperienceQueryResult = {
    found: false,
    used: false,
    path: [],
    cost: Number.POSITIVE_INFINITY,
    risk: 0,
    reason: 'EMPTY',
    nodes,
    edges,
  };
  if (nodes < 2 || edges === 0) return { ...empty, reason: 'EMPTY' };
  if (graph.map_version !== query.mapVersion || graph.base_hash !== query.baseHash) {
    return { ...empty, reason: 'STALE' };
  }

  const profile = EXPERIENCE_PROFILES[query.profile ?? 'fast'] ?? EXPERIENCE_PROFILES.fast!;
  const maxNodeDistance = query.maxNodeDistance ?? 12;
  const startNodes = nearestNodes(graph, query.start, 3, query.isClear, maxNodeDistance);
  const goalNodes = nearestNodes(graph, query.goal, 3, query.isClear, maxNodeDistance);
  if (startNodes.length === 0 || goalNodes.length === 0) {
    return { ...empty, reason: 'NO_ANCHOR' };
  }

  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const goalIds = new Set(goalNodes.map((node) => node.id));
  interface PathState {
    readonly cost: number;
    readonly risk: number;
    readonly path: string[];
  }
  const adjacency = new Map<string, ExperienceEdge[]>();
  let usable = 0;
  for (const edge of graph.edges) {
    if (edge.success < 0.5) continue;
    usable += 1;
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge);
    adjacency.set(edge.from, list);
    const reverse = adjacency.get(edge.to) ?? [];
    reverse.push(edge);
    adjacency.set(edge.to, reverse);
  }
  if (usable === 0) return { ...empty, reason: 'NO_PATH' };

  const best = new Map<string, PathState>();
  const queue: Array<{ key: string; id: string; traversed: boolean; state: PathState }> = [];
  const stateKey = (id: string, traversed: boolean): string => `${id}|${traversed ? 1 : 0}`;
  for (const node of startNodes) {
    if (!query.isClear(query.start, node.pos)) continue;
    const state: PathState = {
      cost: profile.timeWeight * distance(query.start, node.pos) * SECONDS_PER_TILE,
      risk: 0,
      path: [node.id],
    };
    best.set(stateKey(node.id, false), state);
    queue.push({ key: stateKey(node.id, false), id: node.id, traversed: false, state });
  }
  let winner: PathState | undefined;

  while (queue.length > 0) {
    queue.sort((a, b) => a.state.cost - b.state.cost);
    const current = queue.shift()!;
    const known = best.get(current.key);
    if (known !== undefined && current.state.cost > known.cost + 1e-9) continue;
    if (current.traversed && goalIds.has(current.id)) {
      const goalNode = byId.get(current.id);
      if (goalNode !== undefined && query.isClear(goalNode.pos, query.goal)) {
        const state: PathState = {
          cost:
            current.state.cost +
            profile.timeWeight * distance(goalNode.pos, query.goal) * SECONDS_PER_TILE,
          risk: current.state.risk,
          path: current.state.path,
        };
        if (winner === undefined || state.cost < winner.cost) winner = state;
      }
    }
    for (const edge of adjacency.get(current.id) ?? []) {
      const otherId = edge.from === current.id ? edge.to : edge.from;
      if (current.state.path.includes(otherId)) continue;
      const other = byId.get(otherId);
      if (other === undefined || !query.isClear(byId.get(current.id)!.pos, other.pos)) continue;
      const edgeCost =
        profile.timeWeight * Math.max(0, edge.time) +
        profile.riskWeight * edge.risk * RISK_SECONDS +
        profile.resourceWeight * edge.resource * RESOURCE_SECONDS +
        (1 - Math.min(1, edge.conf)) * CONFIDENCE_SECONDS;
      const state: PathState = {
        cost: current.state.cost + edgeCost,
        risk: current.state.risk + edge.risk,
        path: [...current.state.path, otherId],
      };
      const key = stateKey(otherId, true);
      const previous = best.get(key);
      if (previous !== undefined && previous.cost <= state.cost) continue;
      best.set(key, state);
      queue.push({ key, id: otherId, traversed: true, state });
    }
  }

  if (winner === undefined || winner.path.length < 1) {
    return { ...empty, reason: 'NO_PATH' };
  }
  const path: Pos[] = [query.start];
  for (const id of winner.path) {
    const node = byId.get(id);
    if (node !== undefined) path.push(node.pos);
  }
  path.push(query.goal);
  const totalRisk = Math.min(1, winner.risk / Math.max(1, winner.path.length));
  if (totalRisk > profile.maxRisk) {
    return { found: true, used: false, path, cost: winner.cost, risk: totalRisk, reason: 'RISK', nodes, edges };
  }
  if (winner.cost > query.baseCost * SECONDS_PER_TILE * profile.timeWeight * profile.tolerance) {
    return { found: true, used: false, path, cost: winner.cost, risk: totalRisk, reason: 'SLOWER', nodes, edges };
  }
  return { found: true, used: true, path, cost: winner.cost, risk: totalRisk, nodes, edges };
}
export function experienceSummary(graph: ExperienceGraph): {
  map_id: string;
  nodes: number;
  edges: number;
  cases: number;
  average_success: number;
  stale: boolean;
} {
  const successes = graph.edges.map((edge) => edge.success);
  return {
    map_id: graph.map_id,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    cases: graph.cases?.length ?? 0,
    average_success:
      successes.length === 0 ? 0 : successes.reduce((sum, value) => sum + value, 0) / successes.length,
    stale: false,
  };
}

export function pruneStaleEdges(
  graph: ExperienceGraph,
  now: number,
  maxAgeSec = 7 * 24 * 60 * 60,
): { graph: ExperienceGraph; removed: number } {
  const kept = graph.edges.filter((edge) => now - edge.last_used <= maxAgeSec || edge.hits >= 3);
  return { graph: { ...graph, edges: kept }, removed: graph.edges.length - kept.length };
}

export function roundGraph(graph: ExperienceGraph): ExperienceGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      pos: [round3(node.pos[0]), round3(node.pos[1])],
      conf: round3(node.conf),
    })),
    edges: graph.edges.map((edge) => ({
      ...edge,
      time: round3(edge.time),
      risk: round3(edge.risk),
      resource: round3(edge.resource),
      success: round3(edge.success),
      conf: round3(edge.conf),
    })),
  };
}
