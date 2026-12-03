import type { Movement, Pos } from '../map/types.ts';
import { astar, type PathResult } from './astar.ts';

export interface HpaOptions {
  /** Cluster edge length in tiles. Default 32. */
  readonly clusterSize?: number;
  /** Below this area (tiles), plain A* is faster. Default 128*128. */
  readonly minArea?: number;
  readonly movement?: Movement;
  readonly cornerCutting?: boolean;
  readonly blocked?: Uint8Array;
  /**
   * Reuse a cached abstract graph for the same walkable bytes. Default true.
   * The cache key includes dimensions, cluster size and a content hash.
   */
  readonly cache?: boolean;
}

export interface HpaStats {
  readonly clusters: number;
  readonly portals: number;
  readonly abstractExpanded: number;
  readonly refined: number;
  readonly graphCached: boolean;
  /** Portals kept after the per-cluster cap. */
  readonly portalsKept: number;
  /** Portals the cap discarded; non-zero means the graph is incomplete. */
  readonly droppedPortals: number;
  /** Clusters that hit the portal cap. */
  readonly truncatedClusters: number;
}

export interface HpaResult extends PathResult {
  readonly algorithm: 'hpa' | 'astar';
  readonly hpa?: HpaStats;
  /**
   * Why HPA was abandoned, when it produced no usable answer.
   *
   * A fallback is not a failure of the query — A* still answers it — but it *is* a
   * fact about the HPA layer: a graph it cannot use is a graph that needs attention,
   * and a silent fallback hides that.
   */
  readonly fallbackReason?: string;
}

const INF = Number.POSITIVE_INFINITY;
/** Hard cap per cluster; more portals make the abstract graph quadratic. */
const MAX_PORTALS_PER_CLUSTER = 6;

interface Portal {
  readonly index: number;
  readonly cell: Pos;
  readonly cluster: number;
}

interface AbstractEdge {
  readonly to: number;
  readonly cost: number;
  /** Dense cell path for this hop, from -> to (inclusive). */
  readonly steps: readonly Pos[];
}

interface AbstractGraph {
  readonly width: number;
  readonly height: number;
  readonly clusterSize: number;
  readonly cols: number;
  readonly portals: readonly Portal[];
  readonly byCluster: ReadonlyMap<number, readonly number[]>;
  readonly edges: ReadonlyMap<number, readonly AbstractEdge[]>;
  /** Portals the per-cluster cap discarded; non-zero means the graph is incomplete. */
  readonly droppedPortals: number;
  /** How many clusters hit the cap. */
  readonly truncatedClusters: number;
}

const graphCache = new Map<string, AbstractGraph>();

/**
 * Signature cache keyed by array identity.
 *
 * HPA used to hash the whole walkable array on every query, so a "cache hit" still cost a megabyte scan on a
 * 1024² map. A `Uint8Array` is treated as immutable once loaded (the planner never writes into it), so the hash
 * can be memoised per object. `blocked` is part of the key because a different overlay produces a different graph.
 */
let signatureCache = new WeakMap<Uint8Array, { blocked: Uint8Array | undefined; hash: string }>();

/**
 * FNV-1a signature of a walkable/blocked pair.
 *
 * Exported so a test can prove the second call on the same array performs no reads. Collisions only cost a graph
 * rebuild, never a wrong path.
 */
export function walkableSignature(walkable: Uint8Array, blocked?: Uint8Array): string {
  const cached = signatureCache.get(walkable);
  if (cached !== undefined && cached.blocked === blocked) return cached.hash;
  let hash = 0x811c9dc5;
  for (let i = 0; i < walkable.length; i++) {
    const value = blocked === undefined ? walkable[i]! : walkable[i]! ^ (blocked[i]! << 1);
    hash ^= value;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const signature = `${hash.toString(16)}`;
  signatureCache.set(walkable, { blocked, hash: signature });
  return signature;
}

/**
 * Segment portals: for each cluster side, contiguous walkable runs become one
 * portal at the run midpoint. Every walkable boundary cell is still reachable
 * through the run, so this keeps the abstract graph small without losing
 * connectivity.
 */
function runsOn(
  length: number,
  isOpenAt: (index: number) => boolean,
): number[] {
  const points: number[] = [];
  let start = -1;
  for (let i = 0; i <= length; i++) {
    const open = i < length && isOpenAt(i);
    if (open && start < 0) start = i;
    if (!open && start >= 0) {
      // Both ends of the run are useful portals: approaching from either side
      // of the opening can be materially shorter than the run midpoint.
      points.push(start);
      const end = i - 1;
      if (end !== start) points.push(end);
      start = -1;
    }
  }
  return points;
}

function buildAbstractGraph(
  walkable: Uint8Array,
  width: number,
  height: number,
  clusterSize: number,
  blocked: Uint8Array | undefined,
  movement: Movement = 'grid8',
  cornerCutting = true,
): AbstractGraph {
  const cols = Math.ceil(width / clusterSize);
  const rows = Math.ceil(height / clusterSize);
  const clusterOf = (x: number, y: number): number =>
    Math.floor(y / clusterSize) * cols + Math.floor(x / clusterSize);
  const isOpen = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const index = y * width + x;
    if (walkable[index] !== 1) return false;
    return blocked === undefined || blocked[index] !== 1;
  };

  const portalCells: Pos[] = [];
  const seen = new Set<string>();
  const push = (x: number, y: number): void => {
    const key = `${x},${y}`;
    if (seen.has(key)) return;
    seen.add(key);
    portalCells.push([x, y]);
  };

  // Vertical boundaries between horizontally adjacent clusters.
  for (let cx = 1; cx < cols; cx++) {
    const x = cx * clusterSize;
    for (let cy = 0; cy < rows; cy++) {
      const y0 = cy * clusterSize;
      const y1 = Math.min(height, y0 + clusterSize);
      const midpoints = runsOn(y1 - y0, (offset) => {
        const y = y0 + offset;
        return isOpen(x - 1, y) && isOpen(x, y);
      });
      for (const offset of midpoints) {
        // Register both sides so each cluster owns its boundary portal.
        push(x - 1, y0 + offset);
        push(x, y0 + offset);
      }
    }
  }
  // Horizontal boundaries between vertically adjacent clusters.
  for (let cy = 1; cy < rows; cy++) {
    const y = cy * clusterSize;
    for (let cx = 0; cx < cols; cx++) {
      const x0 = cx * clusterSize;
      const x1 = Math.min(width, x0 + clusterSize);
      const midpoints = runsOn(x1 - x0, (offset) => {
        const x = x0 + offset;
        return isOpen(x, y - 1) && isOpen(x, y);
      });
      for (const offset of midpoints) {
        push(x0 + offset, y - 1);
        push(x0 + offset, y);
      }
    }
  }

  const portals: Portal[] = portalCells.map((cell, index) => ({
    index,
    cell,
    cluster: clusterOf(cell[0], cell[1]),
  }));

  const byCluster = new Map<number, number[]>();
  let droppedPortals = 0;
  const truncatedClusters = new Set<number>();
  for (const portal of portals) {
    const list = byCluster.get(portal.cluster) ?? [];
    if (list.length >= MAX_PORTALS_PER_CLUSTER) {
      // Silently dropping a portal removes a route. A cluster with more openings
      // than the cap is exactly the dense map where the graph matters most, so the
      // caller has to know its answer came from an incomplete graph.
      droppedPortals += 1;
      truncatedClusters.add(portal.cluster);
      continue;
    }
    list.push(portal.index);
    byCluster.set(portal.cluster, list);
  }

  // Intra-cluster edges: line of sight is O(length) and exact for uniform
  // terrain, so most pairs need no local A*. Blocked pairs fall back to a
  // cluster-local A*. The concrete path is cached on the edge so queries only
  // concatenate precomputed steps instead of re-planning.
  const edges = new Map<number, AbstractEdge[]>();
  const addEdge = (from: number, to: number, cost: number, steps: readonly Pos[]): void => {
    const list = edges.get(from) ?? [];
    list.push({ to, cost, steps });
    edges.set(from, list);
  };

  const lineClear = (a: Pos, b: Pos): boolean => {
    const dx = Math.abs(b[0] - a[0]);
    const dy = Math.abs(b[1] - a[1]);
    const sx = a[0] < b[0] ? 1 : -1;
    const sy = a[1] < b[1] ? 1 : -1;
    let x = a[0];
    let y = a[1];
    let err = dx - dy;
    for (let guard = 0; guard <= dx + dy + 2; guard++) {
      if (!isOpen(x, y)) return false;
      if (x === b[0] && y === b[1]) return true;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        x += sx;
      }
      if (e2 < dx) {
        err += dx;
        y += sy;
      }
    }
    return false;
  };

  const raster = (a: Pos, b: Pos): Pos[] => {
    const path: Pos[] = [a];
    let x = a[0];
    let y = a[1];
    const dx = Math.abs(b[0] - x);
    const sx = x < b[0] ? 1 : -1;
    const dy = -Math.abs(b[1] - y);
    const sy = y < b[1] ? 1 : -1;
    let err = dx + dy;
    for (let guard = 0; guard <= dx - dy + 2; guard++) {
      if (x === b[0] && y === b[1]) return path;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y += sy;
      }
      path.push([x, y]);
    }
    return path;
  };

  /** A Bresenham line where every step, including both orthogonals, is walkable. */
  const lineClearCutting = (a: Pos, b: Pos): boolean => {
    if (!lineClear(a, b)) return false;
    if (cornerCutting) return true;
    // With corner cutting off, a diagonal step needs both shared orthogonals open,
    // or the move passes through the corner of a wall.
    const path = raster(a, b);
    for (let i = 1; i < path.length; i++) {
      const previous = path[i - 1]!;
      const current = path[i]!;
      if (previous[0] === current[0] || previous[1] === current[1]) continue;
      if (!isOpen(previous[0], current[1]) || !isOpen(current[0], previous[1])) return false;
    }
    return true;
  };

  const localPlan = (
    cluster: number,
    a: Pos,
    b: Pos,
  ): { cost: number; steps: Pos[] } | null => {
    // Same distinction as `hopPlan`: a four-way map has no diagonal step, so the
    // line-of-sight shortcut must be replaced by an L-shaped route. This is where
    // the diagonal edges on a grid4 query actually came from — the abstract graph
    // built its own straight-line edges with Bresenham regardless of movement.
    if (movement === 'grid4') {
      const plan = manhattanPlan(a, b, isOpen);
      if (plan !== null) return plan;
    } else if (lineClearCutting(a, b)) {
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      return { cost: Math.hypot(dx, dy), steps: raster(a, b) };
    }
    const cx = cluster % cols;
    const cy = Math.floor(cluster / cols);
    const x0 = cx * clusterSize;
    const y0 = cy * clusterSize;
    const w = Math.min(width, x0 + clusterSize) - x0;
    const h = Math.min(height, y0 + clusterSize) - y0;
    const local = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        local[y * w + x] = isOpen(x0 + x, y0 + y) ? 1 : 0;
      }
    }
    const result = astar({
      walkable: local,
      width: w,
      height: h,
      start: [a[0] - x0, a[1] - y0],
      goal: [b[0] - x0, b[1] - y0],
      movement,
      cornerCutting,
    });
    if (!result.found) return null;
    return {
      cost: result.cost,
      steps: result.path.map((point): Pos => [point[0] + x0, point[1] + y0]),
    };
  };

  for (const [cluster, list] of byCluster) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = portals[list[i]!]!;
        const b = portals[list[j]!]!;
        const plan = localPlan(cluster, a.cell, b.cell);
        if (plan === null) continue;
        addEdge(a.index, b.index, plan.cost, plan.steps);
        addEdge(b.index, a.index, plan.cost, [...plan.steps].reverse());
      }
    }
  }

  // Cross-boundary edges: adjacent portal cells in different clusters.
  const byCell = new Map<string, number>();
  for (const portal of portals) byCell.set(`${portal.cell[0]},${portal.cell[1]}`, portal.index);
  for (const portal of portals) {
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as ReadonlyArray<Pos>) {
      const other = byCell.get(`${portal.cell[0] + dx},${portal.cell[1] + dy}`);
      if (other === undefined) continue;
      const target = portals[other]!;
      addEdge(portal.index, other, 1, [portal.cell, target.cell]);
      addEdge(other, portal.index, 1, [target.cell, portal.cell]);
    }
  }

  // Diagonal bridges through corner openings. A four-way map has no diagonal
  // moves, so building these edges would let the abstract layer propose steps the
  // concrete planner cannot take.
  if (movement === 'grid8') {
    for (const portal of portals) {
      for (const [dx, dy] of [
        [1, 1],
        [1, -1],
        [-1, 1],
        [-1, -1],
      ] as ReadonlyArray<Pos>) {
        const other = byCell.get(`${portal.cell[0] + dx},${portal.cell[1] + dy}`);
        if (other === undefined) continue;
        const target = portals[other]!;
        // Corner cutting off means a diagonal needs both shared orthogonals open,
        // or the bridge crosses a wall corner the character cannot pass.
        if (!cornerCutting) {
          const horizontal = byCell.has(`${portal.cell[0] + dx},${portal.cell[1]}`);
          const vertical = byCell.has(`${portal.cell[0]},${portal.cell[1] + dy}`);
          const horizontalOpen = isOpen(portal.cell[0] + dx, portal.cell[1]);
          const verticalOpen = isOpen(portal.cell[0], portal.cell[1] + dy);
          if (!(horizontal && vertical) && !(horizontalOpen && verticalOpen)) continue;
        }
        addEdge(portal.index, other, Math.SQRT2, [portal.cell, target.cell]);
        addEdge(other, portal.index, Math.SQRT2, [target.cell, portal.cell]);
      }
    }
  }

  return {
    width,
    height,
    clusterSize,
    cols,
    portals,
    byCluster,
    edges,
    droppedPortals,
    truncatedClusters: truncatedClusters.size,
  };
}

/**
 * Hierarchical A* over cached cluster portals.
 *
 * 1. Segment portals on cluster boundaries (one per open run).
 * 2. Intra-cluster edges via line-of-sight (exact for open terrain) with a
 *    bounded local A* fallback.
 * 3. Abstract A* from the start cluster to the goal cluster.
 * 4. Stitch the abstract portal chain and refine each hop locally.
 *
 * The abstract graph is cached by dimensions + cluster size + content hash, so
 * repeated queries on the same map skip the build entirely.
 */
export function astarHpa(
  walkable: Uint8Array,
  width: number,
  height: number,
  start: Pos,
  goal: Pos,
  options: HpaOptions = {},
): HpaResult {
  const movement = options.movement ?? 'grid8';
  const area = width * height;
  const minArea = options.minArea ?? 128 * 128;
  const fallback = (reason?: string): HpaResult => ({
    ...astar({
      walkable,
      width,
      height,
      start,
      goal,
      movement,
      cornerCutting: options.cornerCutting === true,
      ...(options.blocked === undefined ? {} : { blocked: options.blocked }),
    }),
    algorithm: 'astar',
    // Say why the fast path was abandoned. A silent fallback hides the fact that
    // HPA produced nothing usable, which is exactly what a bench needs to count.
    ...(reason === undefined ? {} : { fallbackReason: reason }),
  });

  if (!Number.isFinite(area) || area < minArea) return fallback();
  if (!Number.isInteger(start[0]) || !Number.isInteger(start[1])) return fallback();
  if (!Number.isInteger(goal[0]) || !Number.isInteger(goal[1])) return fallback();
  if (
    start[0] < 0 ||
    start[1] < 0 ||
    start[0] >= width ||
    start[1] >= height ||
    goal[0] < 0 ||
    goal[1] < 0 ||
    goal[0] >= width ||
    goal[1] >= height
  ) {
    return fallback();
  }

  const clusterSize = Math.max(4, Math.trunc(options.clusterSize ?? 32));
  const useCache = options.cache !== false;
  // The key must name every input that changes the graph. `movement` and
  // `cornerCutting` decide which edges exist, so a graph built for grid8 with
  // corner cutting must never answer a grid4 query — it did, and produced diagonal
  // steps in a four-way map.
  const key = [
    `${width}x${height}`,
    `c${clusterSize}`,
    movement,
    options.cornerCutting === true ? 'cut' : 'nocut',
    walkableSignature(walkable, options.blocked),
  ].join(':');
  let graph = useCache ? graphCache.get(key) : undefined;
  let graphCached = graph !== undefined;
  if (graph === undefined) {
    graph = buildAbstractGraph(walkable, width, height, clusterSize, options.blocked, movement, options.cornerCutting === true);
    if (useCache) {
      // Bound the cache: keep the most recent handful of maps.
      if (graphCache.size >= 8) {
        const oldest = graphCache.keys().next().value;
        if (oldest !== undefined) graphCache.delete(oldest);
      }
      graphCache.set(key, graph);
    }
    graphCached = false;
  } else {
    // A hit must refresh recency, or the cache evicts the entries actually in use.
    graphCache.delete(key);
    graphCache.set(key, graph);
  }

  const isOpen = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const index = y * width + x;
    if (walkable[index] !== 1) return false;
    return options.blocked === undefined || options.blocked[index] !== 1;
  };
  // An incomplete graph cannot answer the question it was built for. Falling back is
  // slower but correct, and the reason is reported so a bench can count it instead
  // of silently getting A* answers labelled as HPA.
  if (graph.droppedPortals > 0) {
    return fallback('portals-truncated');
  }
  if (!isOpen(start[0], start[1]) || !isOpen(goal[0], goal[1])) return fallback();

  const cols = graph.cols;
  const clusterOf = (p: Pos): number =>
    Math.floor(p[1] / clusterSize) * cols + Math.floor(p[0] / clusterSize);
  const startCluster = clusterOf(start);
  const goalCluster = clusterOf(goal);

  if (startCluster === goalCluster) {
    // Same cluster: a bounded local A* beats any abstraction.
    const cx = startCluster % cols;
    const cy = Math.floor(startCluster / cols);
    const x0 = cx * clusterSize;
    const y0 = cy * clusterSize;
    const w = Math.min(width, x0 + clusterSize) - x0;
    const h = Math.min(height, y0 + clusterSize) - y0;
    const local = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) local[y * w + x] = isOpen(x0 + x, y0 + y) ? 1 : 0;
    }
    const result = astar({
      walkable: local,
      width: w,
      height: h,
      start: [start[0] - x0, start[1] - y0],
      goal: [goal[0] - x0, goal[1] - y0],
      movement,
      cornerCutting: options.cornerCutting === true,
    });
    if (!result.found) return fallback();
    return {
      found: true,
      path: result.path.map((point): Pos => [point[0] + x0, point[1] + y0]),
      cost: result.cost,
      expanded: result.expanded,
      algorithm: 'hpa',
      hpa: {
        clusters: graph.portals.length === 0 ? 0 : cols * Math.ceil(height / clusterSize),
        portals: graph.portals.length,
        abstractExpanded: 0,
        refined: 1,
        graphCached,
        portalsKept: graph.portals.length - graph.droppedPortals,
        droppedPortals: graph.droppedPortals,
        truncatedClusters: graph.truncatedClusters,
      },
    };
  }

  // Exact shortcut: on open terrain the straight line is optimal and needs no
  // abstraction at all. This is the common case for large open maps and keeps
  // HPA within 5% of A* without a corridor search.
  //
  // On grid4 "straight" means an L-shaped Manhattan route: `rasterLine` is Bresenham
  // and would answer with diagonals the character cannot take.
  if (movement === 'grid4') {
    const manhattan = manhattanPlan(start, goal, isOpen);
    if (manhattan !== null) {
      return {
        found: true,
        path: manhattan.steps,
        cost: manhattan.cost,
        expanded: 0,
        algorithm: 'hpa',
        hpa: {
          clusters: Math.ceil(width / clusterSize) * Math.ceil(height / clusterSize),
          portals: 0,
          abstractExpanded: 0,
          refined: 0,
          graphCached: false,
          // The shortcut answered without the abstract graph, so there is nothing
          // truncated to report — and no graph to be incomplete.
          portalsKept: 0,
          droppedPortals: 0,
          truncatedClusters: 0,
        },
      };
    }
  } else if (lineClear(start, goal, isOpen)) {
    const direct = rasterLine(start, goal, isOpen, options.cornerCutting === true);
    if (direct !== null) {
      let cost = 0;
      for (let i = 1; i < direct.length; i++) {
        const dx = Math.abs(direct[i]![0] - direct[i - 1]![0]);
        const dy = Math.abs(direct[i]![1] - direct[i - 1]![1]);
        cost += dx !== 0 && dy !== 0 ? Math.SQRT2 : dx + dy;
      }
      return {
        found: true,
        path: direct,
        cost,
        expanded: 0,
        algorithm: 'hpa',
        hpa: {
          clusters: cols * Math.ceil(height / clusterSize),
          portals: graph.portals.length,
          abstractExpanded: 0,
          refined: 1,
          graphCached,
          portalsKept: graph.portals.length - graph.droppedPortals,
          droppedPortals: graph.droppedPortals,
          truncatedClusters: graph.truncatedClusters,
        },
      };
    }
  }

  // Connect start/goal to their cluster's portals, caching the concrete hop.
  const connect = (
    point: Pos,
    cluster: number,
  ): Array<{ portal: number; cost: number; steps: Pos[] }> => {
    const list = graph!.byCluster.get(cluster) ?? [];
    const out: Array<{ portal: number; cost: number; steps: Pos[] }> = [];
    for (const index of list) {
      const portal = graph!.portals[index]!;
      const plan = hopPlan(
        point,
        portal.cell,
        cluster,
        width,
        height,
        clusterSize,
        isOpen,
        movement,
        options.cornerCutting === true,
      );
      if (plan !== null) out.push({ portal: index, cost: plan.cost, steps: plan.steps });
    }
    return out;
  };

  const startLinks = connect(start, startCluster);
  const goalLinks = connect(goal, goalCluster);
  if (startLinks.length === 0 || goalLinks.length === 0) return fallback();
  const startByPortal = new Map(startLinks.map((link) => [link.portal, link]));
  const goalByPortal = new Map(goalLinks.map((link) => [link.portal, link]));
  const heuristic = (index: number): number => {
    const cell = graph!.portals[index]!.cell;
    const dx = Math.abs(cell[0] - goal[0]);
    const dy = Math.abs(cell[1] - goal[1]);
    return movement === 'grid4' ? dx + dy : Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  };

  const gScore = new Map<number, number>();
  const cameFrom = new Map<number, number>();
  const open: Array<{ index: number; key: number }> = [];
  const push = (index: number, key: number): void => {
    open.push({ index, key });
    let i = open.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (open[p]!.key <= open[i]!.key) break;
      const tmp = open[p]!;
      open[p] = open[i]!;
      open[i] = tmp;
      i = p;
    }
  };
  const pop = (): { index: number; key: number } | undefined => {
    if (open.length === 0) return undefined;
    const top = open[0]!;
    const last = open.pop()!;
    if (open.length > 0) {
      open[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < open.length && open[l]!.key < open[m]!.key) m = l;
        if (r < open.length && open[r]!.key < open[m]!.key) m = r;
        if (m === i) break;
        const tmp = open[m]!;
        open[m] = open[i]!;
        open[i] = tmp;
        i = m;
      }
    }
    return top;
  };

  for (const link of startLinks) {
    gScore.set(link.portal, link.cost);
    push(link.portal, link.cost + heuristic(link.portal));
  }

  const closed = new Set<number>();
  let bestGoal: number | undefined;
  let bestGoalCost = INF;
  let abstractExpanded = 0;

  while (open.length > 0) {
    const node = pop()!;
    if (closed.has(node.index)) continue;
    closed.add(node.index);
    abstractExpanded += 1;
    if (abstractExpanded > 200_000) break;

    const goalLink = goalByPortal.get(node.index);
    if (goalLink !== undefined) {
      const total = (gScore.get(node.index) ?? INF) + goalLink.cost;
      if (total < bestGoalCost) {
        bestGoalCost = total;
        bestGoal = node.index;
      }
    }
    // A* termination: once the best goal cost is below the smallest open key.
    const next = open[0];
    if (
      bestGoal !== undefined &&
      (next === undefined || next.key >= bestGoalCost)
    ) {
      break;
    }

    for (const edge of graph.edges.get(node.index) ?? []) {
      if (closed.has(edge.to)) continue;
      const candidate = (gScore.get(node.index) ?? INF) + edge.cost;
      if (candidate >= (gScore.get(edge.to) ?? INF)) continue;
      gScore.set(edge.to, candidate);
      cameFrom.set(edge.to, node.index);
      push(edge.to, candidate + heuristic(edge.to));
    }
  }

  if (bestGoal === undefined) return fallback();

  const chain: number[] = [];
  let cursor: number | undefined = bestGoal;
  while (cursor !== undefined) {
    chain.push(cursor);
    cursor = cameFrom.get(cursor);
  }
  chain.reverse();

  // Stitch precomputed hops instead of re-planning each segment.
  const path: Pos[] = [...(startByPortal.get(chain[0]!)?.steps ?? [start])];
  let previous = chain[0]!;
  for (let i = 1; i < chain.length; i++) {
    const current = chain[i]!;
    const edge =
      (graph.edges.get(previous) ?? []).find((candidate) => candidate.to === current) ??
      (graph.edges.get(current) ?? []).find((candidate) => candidate.to === previous);
    if (edge === undefined) return fallback();
    const steps =
      edge.to === current ? edge.steps : [...edge.steps].reverse();
    path.push(...steps.slice(1));
    previous = current;
  }
  const tailLink = goalByPortal.get(chain[chain.length - 1]!);
  if (tailLink === undefined) return fallback();
  // The tail is stored from the goal's side, so it has to be reversed to continue
  // forward from the last portal. Without this the path jumps back to the tail's
  // first cell and ends somewhere other than the goal — it parsed as a valid path
  // and passed the cost check, which is why it survived.
  path.push(...[...tailLink.steps].reverse().slice(1));

  // A path that does not reach the goal is not a route. Checking here turns a
  // silently wrong answer into a fallback, which is slower but correct.
  const last = path[path.length - 1];
  if (last === undefined || last[0] !== goal[0] || last[1] !== goal[1]) {
    return fallback('wrong-endpoint');
  }
  for (let i = 1; i < path.length; i++) {
    const previous = path[i - 1]!;
    const current = path[i]!;
    const dx = Math.abs(current[0] - previous[0]);
    const dy = Math.abs(current[1] - previous[1]);
    if (dx > 1 || dy > 1 || (dx === 0 && dy === 0)) {
      return fallback('discontinuous-path');
    }
    if (dx !== 0 && dy !== 0 && movement === 'grid4') {
      return fallback('diagonal-in-grid4');
    }
    if (!isOpen(current[0], current[1])) return fallback('path-through-wall');
  }

  let cost = 0;
  for (let i = 1; i < path.length; i++) {
    const dx = Math.abs(path[i]![0] - path[i - 1]![0]);
    const dy = Math.abs(path[i]![1] - path[i - 1]![1]);
    cost += dx !== 0 && dy !== 0 ? Math.SQRT2 : dx + dy;
  }

  return {
    found: true,
    path,
    cost,
    expanded: abstractExpanded,
    algorithm: 'hpa',
    hpa: {
      clusters: cols * Math.ceil(height / clusterSize),
      portals: graph.portals.length,
      abstractExpanded,
      refined: chain.length + 1,
      graphCached,
      portalsKept: graph.portals.length - graph.droppedPortals,
      droppedPortals: graph.droppedPortals,
      truncatedClusters: graph.truncatedClusters,
    },
  };
}

/** Plan a hop and return both cost and concrete cells. */
function hopPlan(
  from: Pos,
  to: Pos,
  cluster: number,
  width: number,
  height: number,
  clusterSize: number,
  isOpen: (x: number, y: number) => boolean,
  movement: Movement,
  cornerCutting: boolean,
): { cost: number; steps: Pos[] } | null {
  if (from[0] === to[0] && from[1] === to[1]) return { cost: 0, steps: [from] };
  // The straight-line shortcut assumes a diagonal is a single step. On grid4 it is
  // not: the move has to be expressed as two orthogonal steps, and the line itself
  // is only usable when the L-shaped route is clear. Without this, a four-way query
  // received Bresenham diagonals from here rather than from any cluster edge.
  if (movement === 'grid4') {
    const plan = manhattanPlan(from, to, isOpen);
    if (plan !== null) return plan;
  } else if (lineClearCuttingRef(from, to, isOpen, cornerCutting)) {
    const path = rasterStraight(from, to);
    return { cost: Math.hypot(to[0] - from[0], to[1] - from[1]), steps: path };
  }
  const cols = Math.ceil(width / clusterSize);
  const cx = cluster % cols;
  const cy = Math.floor(cluster / cols);
  const x0 = cx * clusterSize;
  const y0 = cy * clusterSize;
  const w = Math.min(width, x0 + clusterSize) - x0;
  const h = Math.min(height, y0 + clusterSize) - y0;
  const local = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) local[y * w + x] = isOpen(x0 + x, y0 + y) ? 1 : 0;
  }
  const result = astar({
    walkable: local,
    width: w,
    height: h,
    start: [from[0] - x0, from[1] - y0],
    goal: [to[0] - x0, to[1] - y0],
    movement,
    cornerCutting,
  });
  if (!result.found) return null;
  return {
    cost: result.cost,
    steps: result.path.map((point): Pos => [point[0] + x0, point[1] + y0]),
  };
}

/**
 * An L-shaped route between two points, one axis at a time.
 *
 * This is the four-way equivalent of a straight line: no diagonal step exists, so a
 * hop is either "along x then along y" or the reverse. Both orders are tried, because
 * one may be blocked by a wall that the other avoids.
 *
 * @param from - start cell.
 * @param to - goal cell.
 * @param isOpen - whether the character can stand on a cell.
 * @returns the cheaper clear route, or `null` when neither order is clear.
 */
function manhattanPlan(
  from: Pos,
  to: Pos,
  isOpen: (x: number, y: number) => boolean,
): { cost: number; steps: Pos[] } | null {
  const attempts: Pos[][] = [];
  for (const xFirst of [true, false]) {
    const steps: Pos[] = [from];
    let x = from[0];
    let y = from[1];
    const walkX = (): boolean => {
      while (x !== to[0]) {
        x += x < to[0] ? 1 : -1;
        if (!isOpen(x, y)) return false;
        steps.push([x, y]);
      }
      return true;
    };
    const walkY = (): boolean => {
      while (y !== to[1]) {
        y += y < to[1] ? 1 : -1;
        if (!isOpen(x, y)) return false;
        steps.push([x, y]);
      }
      return true;
    };
    const ok = xFirst ? walkX() && walkY() : walkY() && walkX();
    if (ok) attempts.push(steps);
  }
  if (attempts.length === 0) return null;
  const best = attempts.reduce((a, b) => (a.length <= b.length ? a : b));
  return { cost: best.length - 1, steps: best };
}

/**
 * Whether a Bresenham line is usable for a given corner-cutting rule.
 *
 * `lineClear` only checks the cells on the line. A diagonal step also needs both
 * shared orthogonals open when corner cutting is off, or the path slips through the
 * corner of a wall.
 *
 * @param from - start cell.
 * @param to - goal cell.
 * @param isOpen - walkability.
 * @param cornerCutting - whether a diagonal may pass a blocked corner.
 * @returns true when the line can be walked under that rule.
 */
function lineClearCuttingRef(
  from: Pos,
  to: Pos,
  isOpen: (x: number, y: number) => boolean,
  cornerCutting: boolean,
): boolean {
  if (!lineClear(from, to, isOpen)) return false;
  if (cornerCutting) return true;
  const path = rasterStraight(from, to);
  for (let i = 1; i < path.length; i++) {
    const previous = path[i - 1]!;
    const current = path[i]!;
    if (previous[0] === current[0] || previous[1] === current[1]) continue;
    if (!isOpen(previous[0], current[1]) || !isOpen(current[0], previous[1])) return false;
  }
  return true;
}

function rasterStraight(from: Pos, to: Pos): Pos[] {
  const path: Pos[] = [from];
  let x = from[0];
  let y = from[1];
  const dx = Math.abs(to[0] - x);
  const sx = x < to[0] ? 1 : -1;
  const dy = -Math.abs(to[1] - y);
  const sy = y < to[1] ? 1 : -1;
  let err = dx + dy;
  for (let guard = 0; guard <= dx - dy + 2; guard++) {
    if (x === to[0] && y === to[1]) return path;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
    path.push([x, y]);
  }
  return path;
}

/**
 * Refine a hop between two points.
 *
 * Kept for callers that need a one-off path; the main query path now stitches
 * cached abstract-edge steps instead.
 */
function refine(
  from: Pos,
  to: Pos,
  width: number,
  height: number,
  clusterSize: number,
  isOpen: (x: number, y: number) => boolean,
  movement: Movement,
  cornerCutting: boolean,
): Pos[] | null {
  if (from[0] === to[0] && from[1] === to[1]) return [from];
  const span = Math.max(Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1]));
  if (span <= clusterSize * 2 && lineClear(from, to, isOpen)) {
    return rasterLine(from, to, isOpen, cornerCutting);
  }
  const margin = clusterSize;
  const x0 = Math.max(0, Math.min(from[0], to[0]) - margin);
  const y0 = Math.max(0, Math.min(from[1], to[1]) - margin);
  const x1 = Math.min(width, Math.max(from[0], to[0]) + margin + 1);
  const y1 = Math.min(height, Math.max(from[1], to[1]) + margin + 1);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return null;
  const local = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) local[y * w + x] = isOpen(x0 + x, y0 + y) ? 1 : 0;
  }
  const result = astar({
    walkable: local,
    width: w,
    height: h,
    start: [from[0] - x0, from[1] - y0],
    goal: [to[0] - x0, to[1] - y0],
    movement,
    cornerCutting,
  });
  if (!result.found) return null;
  return result.path.map((point): Pos => [point[0] + x0, point[1] + y0]);
}

function localCostBetween(
  from: Pos,
  to: Pos,
  cluster: number,
  width: number,
  height: number,
  clusterSize: number,
  isOpen: (x: number, y: number) => boolean,
  movement: Movement,
  cornerCutting: boolean,
): number | null {
  if (movement === 'grid4') {
    const plan = manhattanPlan(from, to, isOpen);
    if (plan !== null) return plan.cost;
  } else if (lineClear(from, to, isOpen)) {
    return Math.hypot(to[0] - from[0], to[1] - from[1]);
  }
  const cols = Math.ceil(width / clusterSize);
  const cx = cluster % cols;
  const cy = Math.floor(cluster / cols);
  const x0 = cx * clusterSize;
  const y0 = cy * clusterSize;
  const w = Math.min(width, x0 + clusterSize) - x0;
  const h = Math.min(height, y0 + clusterSize) - y0;
  const local = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) local[y * w + x] = isOpen(x0 + x, y0 + y) ? 1 : 0;
  }
  const result = astar({
    walkable: local,
    width: w,
    height: h,
    start: [from[0] - x0, from[1] - y0],
    goal: [to[0] - x0, to[1] - y0],
    movement,
    cornerCutting,
  });
  return result.found ? result.cost : null;
}

function lineClear(from: Pos, to: Pos, isOpen: (x: number, y: number) => boolean): boolean {
  const dx = Math.abs(to[0] - from[0]);
  const dy = Math.abs(to[1] - from[1]);
  const sx = from[0] < to[0] ? 1 : -1;
  const sy = from[1] < to[1] ? 1 : -1;
  let x = from[0];
  let y = from[1];
  let err = dx - dy;
  for (let guard = 0; guard <= dx + dy + 2; guard++) {
    if (!isOpen(x, y)) return false;
    if (x === to[0] && y === to[1]) return true;
    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      x += sx;
    }
    if (e2 < dx) {
      err += dx;
      y += sy;
    }
  }
  return false;
}

function rasterLine(
  from: Pos,
  to: Pos,
  isOpen: (x: number, y: number) => boolean,
  cornerCutting: boolean,
): Pos[] | null {
  const path: Pos[] = [from];
  let x = from[0];
  let y = from[1];
  const dx = Math.abs(to[0] - x);
  const sx = x < to[0] ? 1 : -1;
  const dy = -Math.abs(to[1] - y);
  const sy = y < to[1] ? 1 : -1;
  let err = dx + dy;
  for (let guard = 0; guard <= Math.abs(to[0] - from[0]) + Math.abs(to[1] - from[1]) + 2; guard++) {
    if (x === to[0] && y === to[1]) return path;
    const previousX = x;
    const previousY = y;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
    if (!isOpen(x, y)) return null;
    if (x !== previousX && y !== previousY && !cornerCutting) {
      if (!isOpen(x, previousY) || !isOpen(previousX, y)) return null;
    }
    path.push([x, y]);
  }
  return null;
}

/** Clear the abstract graph cache (tests, or after a map mutation). */
export function clearHpaCache(): void {
  graphCache.clear();
  // A WeakMap cannot be cleared; replacing it is the equivalent. Callers that mutate a walkable in place must
  // call this for the signature to be recomputed.
  signatureCache = new WeakMap();
}
