import type { Movement, Pos } from '../map/types.ts';
import type { PathResult } from './astar.ts';

export interface ThetaOptions {
  readonly walkable: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly start: Pos;
  readonly goal: Pos;
  /** Theta* is only defined for 8-connected grids. grid4 falls back. */
  readonly movement?: Movement;
  readonly cornerCutting?: boolean;
  readonly blocked?: Uint8Array;
  /** Cost layers make the Euclidean shortcut check invalid; fall back to A*. */
  readonly cost?: ArrayLike<number>;
}

export interface ThetaResult extends PathResult {
  readonly algorithm: 'theta' | 'astar';
  readonly reason?: 'UNSUPPORTED_MOVEMENT' | 'COST_LAYER';
}

const EPSILON = 1e-9;
const INF = Number.POSITIVE_INFINITY;

const NOT_FOUND: PathResult = {
  found: false,
  path: [],
  cost: INF,
  expanded: 0,
};

const DIRS: ReadonlyArray<Pos> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

interface HeapEntry {
  readonly key: number;
  readonly value: number;
}

class MinHeap {
  private readonly entries: HeapEntry[] = [];

  get size(): number {
    return this.entries.length;
  }

  push(key: number, value: number): void {
    this.entries.push({ key, value });
    let i = this.entries.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.entries[parent]!.key <= this.entries[i]!.key) break;
      this.swap(parent, i);
      i = parent;
    }
  }

  pop(): HeapEntry | undefined {
    const count = this.entries.length;
    if (count === 0) return undefined;
    const top = this.entries[0]!;
    const last = this.entries.pop()!;
    if (count > 1) {
      this.entries[0] = last;
      let i = 0;
      while (true) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.entries.length && this.entries[left]!.key < this.entries[smallest]!.key) {
          smallest = left;
        }
        if (right < this.entries.length && this.entries[right]!.key < this.entries[smallest]!.key) {
          smallest = right;
        }
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    const value = this.entries[a]!;
    this.entries[a] = this.entries[b]!;
    this.entries[b] = value;
  }
}

/**
 * Theta*: any-angle path planning on an 8-connected grid.
 *
 * Unlike A* and JPS, the path is not constrained to the eight grid directions.
 * When a successor is in direct line of sight of the current node's parent, the
 * parent is rewired to it and the edge cost is the Euclidean distance. The
 * result is a shorter, smoother path at the cost of more line-of-sight checks.
 *
 * Paths are rasterised back to integer cells so every consumer still receives
 * a dense, walkable path; all rasterised cells passed the same line-of-sight
 * check that accepted the edge.
 */
export function astarTheta(options: ThetaOptions): ThetaResult {
  const movement = options.movement ?? 'grid8';
  if (movement !== 'grid8') {
    return { ...NOT_FOUND, algorithm: 'astar', reason: 'UNSUPPORTED_MOVEMENT' };
  }
  if (options.cost !== undefined) {
    return { ...NOT_FOUND, algorithm: 'astar', reason: 'COST_LAYER' };
  }

  const { walkable, width, height, start, goal } = options;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('width and height must be positive integers');
  }
  if (walkable.length !== width * height) {
    throw new Error(`walkable length ${walkable.length} does not match ${width}x${height}`);
  }
  const blocked = options.blocked;
  if (blocked !== undefined && blocked.length !== width * height) {
    throw new Error(`blocked length ${blocked.length} does not match ${width}x${height}`);
  }
  if (!Number.isInteger(start[0]) || !Number.isInteger(start[1])) {
    return { ...NOT_FOUND, algorithm: 'theta' };
  }
  if (!Number.isInteger(goal[0]) || !Number.isInteger(goal[1])) {
    return { ...NOT_FOUND, algorithm: 'theta' };
  }

  const open = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const index = y * width + x;
    if (walkable[index] === 0) return false;
    return blocked === undefined || blocked[index] === 0;
  };
  const cornerCutting = options.cornerCutting === true;

  const startIndex = start[1] * width + start[0];
  const goalIndex = goal[1] * width + goal[0];
  if (!open(start[0], start[1]) || !open(goal[0], goal[1])) {
    return { ...NOT_FOUND, algorithm: 'theta' };
  }
  if (startIndex === goalIndex) {
    return { found: true, path: [start], cost: 0, expanded: 0, algorithm: 'theta' };
  }

  /**
   * Walk the Bresenham line between two integer cells. The callback sees every
   * rasterised cell; diagonal transitions can additionally require both
   * orthogonal cells to be open (no corner cutting).
   */
  const walkLine = (
    from: Pos,
    to: Pos,
    visit: (x: number, y: number) => boolean,
  ): boolean => {
    let x = from[0];
    let y = from[1];
    const dx = Math.abs(to[0] - x);
    const sx = x < to[0] ? 1 : -1;
    const dy = -Math.abs(to[1] - y);
    const sy = y < to[1] ? 1 : -1;
    let err = dx + dy;
    const limit = width * height + 8;
    for (let step = 0; step < limit; step++) {
      if (!visit(x, y)) return false;
      if (x === to[0] && y === to[1]) return true;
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
      if (x !== previousX && y !== previousY && !cornerCutting) {
        // Diagonal squeeze: both orthogonal cells must be open.
        if (!open(x, previousY) || !open(previousX, y)) return false;
      }
    }
    return false;
  };

  const lineOfSight = (from: Pos, to: Pos): boolean =>
    walkLine(from, to, (x, y) => open(x, y));

  const distance = (a: Pos, b: Pos): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const heuristic = (p: Pos): number => distance(p, goal);

  const total = width * height;
  const g = new Float64Array(total).fill(INF);
  const parent = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const heap = new MinHeap();
  let expanded = 0;

  g[startIndex] = 0;
  parent[startIndex] = startIndex;
  heap.push(heuristic(start), startIndex);

  while (heap.size > 0) {
    const node = heap.pop()!;
    const current = node.value;
    if (closed[current] === 1) continue;
    closed[current] = 1;
    expanded += 1;
    if (current === goalIndex) break;

    const cx = current % width;
    const cy = (current / width) | 0;
    const currentPoint: Pos = [cx, cy];
    const parentIndex = parent[current]!;
    const parentPoint: Pos =
      parentIndex < 0
        ? currentPoint
        : [parentIndex % width, (parentIndex / width) | 0];

    for (const [dx, dy] of DIRS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (!open(nx, ny)) continue;
      if (dx !== 0 && dy !== 0 && !cornerCutting) {
        if (!open(cx + dx, cy) || !open(cx, cy + dy)) continue;
      }
      const nextIndex = ny * width + nx;
      if (closed[nextIndex] === 1) continue;
      const nextPoint: Pos = [nx, ny];

      // Theta* rewiring: if the parent can see the successor, connect directly.
      const visible = parentIndex !== current && lineOfSight(parentPoint, nextPoint);
      const candidate = visible
        ? g[parentIndex]! + distance(parentPoint, nextPoint)
        : g[current]! + distance(currentPoint, nextPoint);
      if (candidate + EPSILON >= g[nextIndex]!) continue;
      g[nextIndex] = candidate;
      parent[nextIndex] = visible ? parentIndex : current;
      heap.push(candidate + heuristic(nextPoint), nextIndex);
    }
  }

  if (!Number.isFinite(g[goalIndex]!)) {
    return { found: false, path: [], cost: INF, expanded, algorithm: 'theta' };
  }

  // Reconstruct the parent chain, then rasterise each segment to integer cells.
  const points: Pos[] = [];
  let cursor = goalIndex;
  const guard = total + 8;
  for (let step = 0; step < guard; step++) {
    points.push([cursor % width, (cursor / width) | 0]);
    if (cursor === startIndex) break;
    const previous = parent[cursor]!;
    if (previous < 0) return { found: false, path: [], cost: INF, expanded, algorithm: 'theta' };
    cursor = previous;
  }
  points.reverse();
  if (points.length === 0 || points[0]![0] !== start[0] || points[0]![1] !== start[1]) {
    return { found: false, path: [], cost: INF, expanded, algorithm: 'theta' };
  }

  const path: Pos[] = [];
  for (let i = 0; i < points.length; i++) {
    if (i === 0) {
      path.push(points[0]!);
      continue;
    }
    const from = points[i - 1]!;
    const to = points[i]!;
    let first = true;
    walkLine(from, to, (x, y) => {
      if (first) {
        first = false;
        return true;
      }
      path.push([x, y]);
      return true;
    });
  }

  return {
    found: true,
    path,
    cost: g[goalIndex]!,
    expanded,
    algorithm: 'theta',
  };
}
