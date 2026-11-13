import type { Pos } from '../map/types.ts';
import type { PathResult } from './astar.ts';

export interface DStarLiteOptions {
  readonly width: number;
  readonly height: number;
  /** 1 = walkable, 0 = blocked. Mutate via `updateCell` on the live planner. */
  walkable: Uint8Array;
  readonly start: Pos;
  readonly goal: Pos;
  readonly movement?: 'grid4' | 'grid8';
}

export interface DStarResult extends PathResult {
  readonly algorithm: 'dstar';
  /** Number of cell changes applied since construction. */
  readonly replanned: number;
}

const EPSILON = 1e-9;
const INF = Number.POSITIVE_INFINITY;

const DIRS4: ReadonlyArray<Pos> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const DIRS8: ReadonlyArray<Pos> = [...DIRS4, [1, 1], [1, -1], [-1, 1], [-1, -1]];

type Key = readonly [number, number];

function keyLess(a: Key, b: Key): boolean {
  if (Math.abs(a[0] - b[0]) > EPSILON) return a[0] < b[0];
  return a[1] < b[1];
}

function keyEqual(a: Key, b: Key): boolean {
  return Math.abs(a[0] - b[0]) <= EPSILON && Math.abs(a[1] - b[1]) <= EPSILON;
}

/**
 * D* Lite (Koenig & Likhachev 2002) over a uniform-cost grid.
 *
 * The planner keeps its search tree between queries; `updateCell` records world
 * changes and `replan` repairs only the affected region. The open set is a Map
 * keyed by cell index, which keeps `updateVertex` cheap and consistent at the
 * cost of an O(n) minimum lookup. Intended for dynamic local replanning, not for
 * repeatedly planning 1024x1024 maps (use HPA* there).
 */
export class DStarLite {
  private readonly width: number;
  private readonly height: number;
  private readonly dirs: ReadonlyArray<Pos>;
  private readonly diagonal: number;
  private readonly goal: Pos;
  private start: Pos;
  private lastStart: Pos;
  private kM = 0;
  private version = 0;

  private readonly walkable: Uint8Array;
  private readonly g: Float64Array;
  private readonly rhs: Float64Array;
  /** index -> priority key; membership is the open set. */
  private readonly open = new Map<number, Key>();

  constructor(options: DStarLiteOptions) {
    this.width = options.width;
    this.height = options.height;
    this.walkable = options.walkable;
    const movement = options.movement ?? 'grid8';
    this.dirs = movement === 'grid4' ? DIRS4 : DIRS8;
    this.diagonal = movement === 'grid4' ? 1 : Math.SQRT2;
    this.start = options.start;
    this.lastStart = options.start;
    this.goal = options.goal;
    const total = this.width * this.height;
    this.g = new Float64Array(total).fill(INF);
    this.rhs = new Float64Array(total).fill(INF);

    if (this.isOpen(this.goal)) {
      this.rhs[this.index(this.goal)] = 0;
      this.updateVertex(this.goal);
      this.computeShortestPath();
    }
  }

  private index(p: Pos): number {
    return p[1] * this.width + p[0];
  }

  private position(index: number): Pos {
    return [index % this.width, (index / this.width) | 0];
  }

  private inside(p: Pos): boolean {
    return p[0] >= 0 && p[1] >= 0 && p[0] < this.width && p[1] < this.height;
  }

  private isOpen(p: Pos): boolean {
    if (!this.inside(p)) return false;
    return this.walkable[this.index(p)] === 1;
  }

  private step(a: Pos, b: Pos): number {
    if (!this.isOpen(a) || !this.isOpen(b)) return INF;
    const dx = Math.abs(a[0] - b[0]);
    const dy = Math.abs(a[1] - b[1]);
    if (dx === 0 && dy === 0) return 0;
    if (dx > 1 || dy > 1) return INF;
    return dx !== 0 && dy !== 0 ? this.diagonal : 1;
  }

  private heuristic(a: Pos, b: Pos): number {
    const dx = Math.abs(a[0] - b[0]);
    const dy = Math.abs(a[1] - b[1]);
    if (this.dirs === DIRS4) return dx + dy;
    return Math.max(dx, dy) + (this.diagonal - 1) * Math.min(dx, dy);
  }

  private key(p: Pos): Key {
    const index = this.index(p);
    const min = Math.min(this.g[index]!, this.rhs[index]!);
    if (!Number.isFinite(min)) return [INF, INF];
    return [min + this.heuristic(this.start, p) + this.kM, min];
  }

  /** rhs(u) = min over successors of c(u,s) + g(s); goal keeps rhs 0. */
  private updateVertex(p: Pos): void {
    const index = this.index(p);
    if (!(p[0] === this.goal[0] && p[1] === this.goal[1])) {
      let best = INF;
      for (const [dx, dy] of this.dirs) {
        const next: Pos = [p[0] + dx, p[1] + dy];
        const step = this.step(p, next);
        if (!Number.isFinite(step)) continue;
        const gNext = this.g[this.index(next)]!;
        if (!Number.isFinite(gNext)) continue;
        const candidate = step + gNext;
        if (candidate < best) best = candidate;
      }
      this.rhs[index] = best;
    }
    this.open.delete(index);
    if (Math.abs(this.g[index]! - this.rhs[index]!) > EPSILON) {
      this.open.set(index, this.key(p));
    }
  }

  private minOpen(): Key | undefined {
    let best: Key | undefined;
    for (const key of this.open.values()) {
      if (best === undefined || keyLess(key, best)) best = key;
    }
    return best;
  }

  private computeShortestPath(): number {
    let expanded = 0;
    let guard = 0;
    const maxIterations = this.width * this.height * 16 + 64;
    const startIndex = this.index(this.start);
    while (guard++ < maxIterations) {
      const top = this.minOpen();
      const startKey = this.key(this.start);
      const consistent = Math.abs(this.g[startIndex]! - this.rhs[startIndex]!) <= EPSILON;
      // Termination: no open key can improve the start and it is consistent.
      if (top === undefined || (consistent && !keyLess(top, startKey))) break;

      // Pop the minimum.
      let popIndex = -1;
      let popKey: Key | undefined;
      for (const [index, key] of this.open) {
        if (popKey === undefined || keyLess(key, popKey)) {
          popKey = key;
          popIndex = index;
        }
      }
      if (popIndex < 0 || popKey === undefined) break;
      this.open.delete(popIndex);
      const u = this.position(popIndex);
      const currentKey = this.key(u);

      if (keyLess(popKey, currentKey)) {
        // Stale key: reinsert with the up-to-date priority.
        this.open.set(popIndex, currentKey);
        continue;
      }

      const gValue = this.g[popIndex]!;
      const rhsValue = this.rhs[popIndex]!;
      expanded += 1;
      if (gValue > rhsValue + EPSILON) {
        this.g[popIndex] = rhsValue;
        for (const [dx, dy] of this.dirs) {
          const neighbour: Pos = [u[0] + dx, u[1] + dy];
          if (this.inside(neighbour)) this.updateVertex(neighbour);
        }
      } else if (gValue < rhsValue - EPSILON) {
        this.g[popIndex] = INF;
        this.updateVertex(u);
        for (const [dx, dy] of this.dirs) {
          const neighbour: Pos = [u[0] + dx, u[1] + dy];
          if (this.inside(neighbour)) this.updateVertex(neighbour);
        }
      }
    }
    return expanded;
  }

  /** Change one cell. Returns 1 when the world actually changed. */
  updateCell(cell: Pos, walkable: boolean): number {
    if (!this.inside(cell)) return 0;
    const index = this.index(cell);
    const next = walkable ? 1 : 0;
    if (this.walkable[index] === next) return 0;
    this.walkable[index] = next;
    this.version += 1;
    this.updateVertex(cell);
    for (const [dx, dy] of this.dirs) {
      const neighbour: Pos = [cell[0] + dx, cell[1] + dy];
      if (this.inside(neighbour)) this.updateVertex(neighbour);
    }
    return 1;
  }

  /** Move the robot; kM absorbs the heuristic shift so keys stay monotone. */
  moveStart(next: Pos): void {
    if (!this.inside(next)) return;
    this.kM += this.heuristic(this.lastStart, next);
    this.lastStart = next;
    this.start = next;
  }

  replan(): DStarResult {
    const expanded = this.computeShortestPath();
    const startIndex = this.index(this.start);
    const reachable =
      Number.isFinite(this.g[startIndex]!) || Number.isFinite(this.rhs[startIndex]!);
    if (!reachable) {
      return {
        found: false,
        path: [],
        cost: INF,
        expanded,
        algorithm: 'dstar',
        replanned: this.version,
      };
    }
    const path = this.extractPath();
    if (path === null) {
      return {
        found: false,
        path: [],
        cost: INF,
        expanded,
        algorithm: 'dstar',
        replanned: this.version,
      };
    }
    const cost = Number.isFinite(this.g[startIndex]!)
      ? this.g[startIndex]!
      : this.pathCost(path);
    return { found: true, path, cost, expanded, algorithm: 'dstar', replanned: this.version };
  }

  private pathCost(path: readonly Pos[]): number {
    let total = 0;
    for (let i = 1; i < path.length; i++) {
      const step = this.step(path[i - 1]!, path[i]!);
      if (!Number.isFinite(step)) return INF;
      total += step;
    }
    return total;
  }

  /** Greedy descent on g-values; returns null when the goal is not reachable. */
  private extractPath(): Pos[] | null {
    if (this.start[0] === this.goal[0] && this.start[1] === this.goal[1]) {
      return [this.start];
    }
    const path: Pos[] = [this.start];
    let current = this.start;
    const limit = this.width * this.height + 8;
    for (let step = 0; step < limit; step++) {
      if (current[0] === this.goal[0] && current[1] === this.goal[1]) return path;
      let best: Pos | null = null;
      let bestValue = INF;
      for (const [dx, dy] of this.dirs) {
        const next: Pos = [current[0] + dx, current[1] + dy];
        if (!this.isOpen(next)) continue;
        const gNext = this.g[this.index(next)]!;
        if (!Number.isFinite(gNext)) continue;
        const stepCost = this.step(current, next);
        const candidate = stepCost + gNext;
        if (candidate < bestValue - EPSILON) {
          best = next;
          bestValue = candidate;
        }
      }
      if (best === null) return null;
      path.push(best);
      current = best;
    }
    return null;
  }
}

/** One-shot plan; convenience wrapper for tests and single queries. */
export function dstarLite(options: DStarLiteOptions): DStarResult {
  return new DStarLite(options).replan();
}
