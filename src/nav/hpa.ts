import type { Movement, Pos } from '../map/types.ts';
import { astar, type PathResult } from './astar.ts';

export interface HpaOptions {
  /** Cluster edge length in tiles. Default 16. */
  readonly clusterSize?: number;
  /** Below this area (tiles), plain A* is faster. Default 128*128. */
  readonly minArea?: number;
  readonly movement?: Movement;
  readonly cornerCutting?: boolean;
  readonly blocked?: Uint8Array;
}

export interface HpaStats {
  readonly clusters: number;
  readonly portals: number;
  readonly corridor: number;
  readonly refined: number;
}

export interface HpaResult extends PathResult {
  readonly algorithm: 'hpa' | 'astar';
  readonly hpa?: HpaStats;
}

const DIRS8: ReadonlyArray<Pos> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

interface Portals {
  readonly cols: number;
  readonly rows: number;
  readonly clusterSize: number;
  /** Cluster index -> boundary cells that are walkable. */
  readonly byCluster: Map<number, Pos[]>;
}

/**
 * Hierarchical A* with corridor refinement.
 *
 * 1. Partition the grid into clusters and collect walkable boundary portals.
 * 2. Search the cluster adjacency graph (BFS) from start cluster to goal cluster.
 * 3. Run a normal A* restricted to the union bounding box of the cluster chain.
 *
 * The refined search runs on real tiles, so it cannot cross walls and stays
 * optimal inside the corridor. If the corridor cannot connect the endpoints the
 * caller falls back to full A*.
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
  const fallback = (): HpaResult => ({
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
  });
  if (!Number.isFinite(area) || area < minArea) return fallback();

  const clusterSize = Math.max(4, Math.trunc(options.clusterSize ?? 16));
  const cols = Math.ceil(width / clusterSize);
  const rows = Math.ceil(height / clusterSize);
  const clusters = cols * rows;
  if (clusters <= 1) return fallback();

  const passable = (p: Pos): boolean => {
    if (p[0] < 0 || p[1] < 0 || p[0] >= width || p[1] >= height) return false;
    const index = p[1] * width + p[0];
    if (walkable[index] !== 1) return false;
    return options.blocked === undefined || options.blocked[index] !== 1;
  };
  if (!passable(start) || !passable(goal)) {
    return {
      found: false,
      path: [],
      cost: Number.POSITIVE_INFINITY,
      expanded: 0,
      algorithm: 'hpa',
      hpa: { clusters, portals: 0, corridor: 0, refined: 0 },
    };
  }

  const clusterOf = (p: Pos): number =>
    Math.floor(p[1] / clusterSize) * cols + Math.floor(p[0] / clusterSize);

  const portals = collectPortals(walkable, width, height, cols, rows, clusterSize, passable);
  const chain = findClusterChain(portals, start, goal, clusterOf);
  if (chain === null) return fallback();

  const corridor = corridorBounds(chain, cols, clusterSize, width, height);
  const localWidth = corridor.x1 - corridor.x0;
  const localHeight = corridor.y1 - corridor.y0;
  const local = new Uint8Array(localWidth * localHeight);
  for (let y = 0; y < localHeight; y++) {
    for (let x = 0; x < localWidth; x++) {
      const global: Pos = [corridor.x0 + x, corridor.y0 + y];
      local[y * localWidth + x] = passable(global) ? 1 : 0;
    }
  }

  const refined = astar({
    walkable: local,
    width: localWidth,
    height: localHeight,
    start: [start[0] - corridor.x0, start[1] - corridor.y0],
    goal: [goal[0] - corridor.x0, goal[1] - corridor.y0],
    movement,
    cornerCutting: options.cornerCutting === true,
  });
  if (!refined.found) return fallback();

  const portalCount = [...portals.byCluster.values()].reduce((sum, list) => sum + list.length, 0);
  return {
    found: true,
    path: refined.path.map((point): Pos => [point[0] + corridor.x0, point[1] + corridor.y0]),
    cost: refined.cost,
    expanded: refined.expanded,
    algorithm: 'hpa',
    hpa: {
      clusters,
      portals: portalCount,
      corridor: localWidth * localHeight,
      refined: chain.length,
    },
  };
}

function collectPortals(
  walkable: Uint8Array,
  width: number,
  height: number,
  cols: number,
  rows: number,
  clusterSize: number,
  passable: (p: Pos) => boolean,
): Portals {
  const byCluster = new Map<number, Pos[]>();
  const clusterOf = (p: Pos): number =>
    Math.floor(p[1] / clusterSize) * cols + Math.floor(p[0] / clusterSize);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cell: Pos = [x, y];
      if (!passable(cell)) continue;
      const cluster = clusterOf(cell);
      let boundary = false;
      for (const [dx, dy] of DIRS8) {
        const next: Pos = [x + dx, y + dy];
        if (!passable(next)) continue;
        if (clusterOf(next) !== cluster) {
          boundary = true;
          break;
        }
      }
      if (!boundary) continue;
      const list = byCluster.get(cluster) ?? [];
      list.push(cell);
      byCluster.set(cluster, list);
    }
  }
  // Quiet unused parameter warnings in strict builds.
  void walkable;
  void rows;
  return { cols, rows, clusterSize, byCluster };
}

/** BFS over clusters that share a walkable boundary; returns the cluster chain. */
function findClusterChain(
  portals: Portals,
  start: Pos,
  goal: Pos,
  clusterOf: (p: Pos) => number,
): number[] | null {
  const startCluster = clusterOf(start);
  const goalCluster = clusterOf(goal);
  const adjacency = new Map<number, Set<number>>();
  const neighboursOf = (cluster: number): Set<number> => {
    const cached = adjacency.get(cluster);
    if (cached !== undefined) return cached;
    const cells = portals.byCluster.get(cluster) ?? [];
    const next = new Set<number>();
    for (const [x, y] of cells) {
      for (const [dx, dy] of DIRS8) {
        const neighbour: Pos = [x + dx, y + dy];
        const other = clusterOf(neighbour);
        if (other === cluster) continue;
        // The neighbour must be a portal too, otherwise there is no opening.
        const otherCells = portals.byCluster.get(other);
        if (otherCells === undefined) continue;
        if (!otherCells.some((cell) => cell[0] === neighbour[0] && cell[1] === neighbour[1])) {
          continue;
        }
        next.add(other);
      }
    }
    adjacency.set(cluster, next);
    return next;
  };

  const parent = new Map<number, number>();
  const visited = new Set<number>([startCluster]);
  const queue: number[] = [startCluster];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === goalCluster) {
      const chain: number[] = [];
      let cursor: number | undefined = current;
      while (cursor !== undefined) {
        chain.push(cursor);
        cursor = parent.get(cursor);
      }
      return chain.reverse();
    }
    for (const next of neighboursOf(current)) {
      if (visited.has(next)) continue;
      visited.add(next);
      parent.set(next, current);
      queue.push(next);
    }
  }
  return startCluster === goalCluster ? [startCluster] : null;
}

function corridorBounds(
  chain: readonly number[],
  cols: number,
  clusterSize: number,
  width: number,
  height: number,
): { x0: number; y0: number; x1: number; y1: number } {
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (const cluster of chain) {
    const cx = cluster % cols;
    const cy = Math.floor(cluster / cols);
    x0 = Math.min(x0, cx * clusterSize);
    y0 = Math.min(y0, cy * clusterSize);
    x1 = Math.max(x1, Math.min(width, (cx + 1) * clusterSize));
    y1 = Math.max(y1, Math.min(height, (cy + 1) * clusterSize));
  }
  // One-tile margin lets the refined search route around portal corners.
  return {
    x0: Math.max(0, x0 - 1),
    y0: Math.max(0, y0 - 1),
    x1: Math.min(width, x1 + 1),
    y1: Math.min(height, y1 + 1),
  };
}
