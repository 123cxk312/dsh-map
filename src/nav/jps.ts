import type { Movement, Pos } from '../map/types.ts';
import type { PathResult } from './astar.ts';

export interface JpsOptions {
  readonly walkable: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly start: Pos;
  readonly goal: Pos;
  /** JPS is only defined for grid8 uniform-cost grids. grid4 falls back. */
  readonly movement?: Movement;
  readonly cornerCutting?: boolean;
  readonly blocked?: Uint8Array;
  /** Cost layers break symmetry pruning; callers should fall back to A*. */
  readonly cost?: ArrayLike<number>;
}

export interface JpsResult extends PathResult {
  readonly algorithm: 'jps' | 'astar';
  readonly reason?: 'UNSUPPORTED_MOVEMENT' | 'CORNER_CUTTING' | 'COST_LAYER';
}

const DIAGONAL = Math.SQRT2;

const NOT_FOUND: PathResult = {
  found: false,
  path: [],
  cost: Number.POSITIVE_INFINITY,
  expanded: 0,
};

const DELTAS: ReadonlyArray<Pos> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

class MinHeap {
  private readonly keys: number[] = [];
  private readonly values: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, value: number): void {
    this.keys.push(key);
    this.values.push(value);
    let i = this.keys.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p]! <= this.keys[i]!) break;
      this.swap(p, i);
      i = p;
    }
  }

  pop(): { key: number; value: number } | undefined {
    const n = this.keys.length;
    if (n === 0) return undefined;
    const key = this.keys[0]!;
    const value = this.values[0]!;
    const lastKey = this.keys.pop()!;
    const lastValue = this.values.pop()!;
    if (n > 1) {
      this.keys[0] = lastKey;
      this.values[0] = lastValue;
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < this.keys.length && this.keys[l]! < this.keys[m]!) m = l;
        if (r < this.keys.length && this.keys[r]! < this.keys[m]!) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return { key, value };
  }

  private swap(a: number, b: number): void {
    const k = this.keys[a]!;
    this.keys[a] = this.keys[b]!;
    this.keys[b] = k;
    const v = this.values[a]!;
    this.values[a] = this.values[b]!;
    this.values[b] = v;
  }
}

/**
 * Jump Point Search over 8-connected uniform-cost grids.
 *
 * This implementation uses the conservative variant: from every expanded jump
 * point it probes all eight directions and only records jump points, so the
 * open set stays small while the pruning remains safe for any obstacle layout.
 * Diagonal moves ignore the two orthogonal cells (corner cutting is implicitly
 * allowed), which is why ineligible configurations return
 * `algorithm: 'astar'` and let the caller fall back.
 */
export function astarJps(options: JpsOptions): JpsResult {
  const movement = options.movement ?? 'grid8';
  if (movement !== 'grid8') {
    return { ...NOT_FOUND, algorithm: 'astar', reason: 'UNSUPPORTED_MOVEMENT' };
  }
  if (options.cost !== undefined) {
    return { ...NOT_FOUND, algorithm: 'astar', reason: 'COST_LAYER' };
  }
  if (options.cornerCutting === false) {
    // Standard JPS assumes diagonals may pass a corner; without that, A* owns
    // the answer and no pruning assumption leaks into callers.
    return { ...NOT_FOUND, algorithm: 'astar', reason: 'CORNER_CUTTING' };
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
    return { ...NOT_FOUND, algorithm: 'jps' };
  }
  if (!Number.isInteger(goal[0]) || !Number.isInteger(goal[1])) {
    return { ...NOT_FOUND, algorithm: 'jps' };
  }

  const open = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const i = y * width + x;
    if (walkable[i] === 0) return false;
    return blocked === undefined || blocked[i] === 0;
  };

  const startIndex = start[1] * width + start[0];
  const goalIndex = goal[1] * width + goal[0];
  if (!open(start[0], start[1]) || !open(goal[0], goal[1])) {
    return { ...NOT_FOUND, algorithm: 'jps' };
  }
  if (startIndex === goalIndex) {
    return { found: true, path: [start], cost: 0, expanded: 0, algorithm: 'jps' };
  }

  const heuristic = (x: number, y: number): number => {
    const dx = Math.abs(goal[0] - x);
    const dy = Math.abs(goal[1] - y);
    return Math.max(dx, dy) + (DIAGONAL - 1) * Math.min(dx, dy);
  };

  /**
   * Walk from (x,y) in (dx,dy) until a jump point. A cell is a jump point when:
   * - it is the goal, or has a blocked orthogonal neighbour (turn site), or
   * - the probe is diagonal and either of its straight sub-probes finds a jump.
   *
   * The straight part iterates instead of recursing, which keeps open-terrain
   * probes at memory speed (the previous recursive form was ~8s on 1024^2).
   */
  const jump = (x: number, y: number, dx: number, dy: number, depth: number): Pos | null => {
    if (depth > width * height + 8) return null;
    let cx = x;
    let cy = y;
    const limit = width * height + 8;
    for (let step = 0; step < limit; step++) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (!open(nx, ny)) return null;
      if (nx === goal[0] && ny === goal[1]) return [nx, ny];
      const turnSite =
        !open(nx + 1, ny) || !open(nx - 1, ny) || !open(nx, ny + 1) || !open(nx, ny - 1);
      if (turnSite) return [nx, ny];
      if (dx !== 0 && dy !== 0) {
        if (jump(nx, ny, dx, 0, depth + 1) !== null) return [nx, ny];
        if (jump(nx, ny, 0, dy, depth + 1) !== null) return [nx, ny];
      }
      cx = nx;
      cy = ny;
    }
    return null;
  };

  const gScore = new Map<number, number>();
  const cameFrom = new Map<number, number>();
  const pointOf = new Map<number, Pos>();
  const heap = new MinHeap();
  const closed = new Set<number>();
  let expanded = 0;

  gScore.set(startIndex, 0);
  pointOf.set(startIndex, start);
  heap.push(heuristic(start[0], start[1]), startIndex);

  while (heap.size > 0) {
    const node = heap.pop()!;
    const current = node.value;
    if (closed.has(current)) continue;
    closed.add(current);
    expanded += 1;
    const x = current % width;
    const y = (current / width) | 0;

    if (current === goalIndex) {
      const points: Pos[] = [];
      let cursor: number | undefined = current;
      while (cursor !== undefined) {
        points.push(pointOf.get(cursor)!);
        cursor = cameFrom.get(cursor);
      }
      points.reverse();
      const path: Pos[] = [points[0]!];
      for (let i = 1; i < points.length; i++) {
        const from = points[i - 1]!;
        const to = points[i]!;
        const stepX = Math.sign(to[0] - from[0]);
        const stepY = Math.sign(to[1] - from[1]);
        const steps = Math.max(Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1]));
        for (let s = 1; s <= steps; s++) {
          path.push([from[0] + stepX * s, from[1] + stepY * s]);
        }
      }
      return { found: true, path, cost: gScore.get(current)!, expanded, algorithm: 'jps' };
    }

    for (const [dx, dy] of DELTAS) {
      const target = jump(x, y, dx, dy, 0);
      if (target === null) continue;
      const targetIndex = target[1] * width + target[0];
      if (closed.has(targetIndex)) continue;
      const absX = Math.abs(target[0] - x);
      const absY = Math.abs(target[1] - y);
      const diagonalSteps = Math.min(absX, absY);
      const stepCost = diagonalSteps * DIAGONAL + (Math.max(absX, absY) - diagonalSteps);
      const tentative = gScore.get(current)! + stepCost;
      if (tentative >= (gScore.get(targetIndex) ?? Number.POSITIVE_INFINITY)) continue;
      gScore.set(targetIndex, tentative);
      cameFrom.set(targetIndex, current);
      pointOf.set(targetIndex, target);
      heap.push(tentative + heuristic(target[0], target[1]), targetIndex);
    }
  }

  return { ...NOT_FOUND, expanded, algorithm: 'jps' };
}
