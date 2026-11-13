import type { Pos } from '../map/types.ts';

export interface FlowFieldOptions {
  readonly width: number;
  readonly height: number;
  readonly walkable: Uint8Array;
  readonly movement?: 'grid4' | 'grid8';
  readonly blocked?: Uint8Array;
  /** Optional terrain multiplier; 1 = normal. */
  readonly cost?: ArrayLike<number>;
}

export type FlowDirection = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW' | 'stop' | 'blocked';

export interface FlowField {
  readonly width: number;
  readonly height: number;
  readonly movement: 'grid4' | 'grid8';
  /** Distance-to-goal for every reachable cell; Infinity when unreachable. */
  readonly distances: Float64Array;
  /** One direction per cell; `stop` on the goal, `blocked` on walls/open space. */
  readonly directions: FlowDirection[];
  readonly goals: readonly Pos[];
}

export interface FlowQuery {
  readonly at: Pos;
  /** Maximum number of steps to walk. Defaults to width*height. */
  readonly maxSteps?: number;
}

const DIRS4: ReadonlyArray<Pos> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const DIRS8: ReadonlyArray<Pos> = [...DIRS4, [1, 1], [1, -1], [-1, 1], [-1, -1]];

const DIRECTION_NAMES: Record<string, FlowDirection> = {
  '1,0': 'E',
  '-1,0': 'W',
  '0,1': 'S',
  '0,-1': 'N',
  '1,1': 'SE',
  '1,-1': 'NE',
  '-1,1': 'SW',
  '-1,-1': 'NW',
};

class BinaryHeap {
  private readonly priority: number[] = [];
  private readonly value: number[] = [];

  get size(): number {
    return this.priority.length;
  }

  push(p: number, v: number): void {
    this.priority.push(p);
    this.value.push(v);
    let i = this.priority.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.priority[parent]! <= this.priority[i]!) break;
      this.swap(parent, i);
      i = parent;
    }
  }

  pop(): { priority: number; value: number } | undefined {
    if (this.priority.length === 0) return undefined;
    const p = this.priority[0]!;
    const v = this.value[0]!;
    const lastP = this.priority.pop()!;
    const lastV = this.value.pop()!;
    if (this.priority.length > 0) {
      this.priority[0] = lastP;
      this.value[0] = lastV;
      let i = 0;
      while (true) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.priority.length && this.priority[left]! < this.priority[smallest]!) {
          smallest = left;
        }
        if (right < this.priority.length && this.priority[right]! < this.priority[smallest]!) {
          smallest = right;
        }
        if (smallest === i) break;
        this.swap(i, smallest);
        i = smallest;
      }
    }
    return { priority: p, value: v };
  }

  private swap(a: number, b: number): void {
    const p = this.priority[a]!;
    this.priority[a] = this.priority[b]!;
    this.priority[b] = p;
    const v = this.value[a]!;
    this.value[a] = this.value[b]!;
    this.value[b] = v;
  }
}

/**
 * Build a Dijkstra distance field from one or more goals, then derive a
 * per-cell direction. Every cell in the field points downhill, so a large
 * number of units can share the same target without re-planning.
 */
export function buildFlowField(options: FlowFieldOptions, goals: readonly Pos[]): FlowField {
  const { width, height, walkable } = options;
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
  const movement = options.movement ?? 'grid8';
  const dirs = movement === 'grid4' ? DIRS4 : DIRS8;
  const diagonal = Math.SQRT2;

  const isOpen = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const index = y * width + x;
    if (walkable[index] === 0) return false;
    return blocked === undefined || blocked[index] === 0;
  };
  const weight = (x: number, y: number): number => {
    const value = options.cost?.[y * width + x] ?? 1;
    return Number.isFinite(value) && value > 0 ? value : 1;
  };

  const total = width * height;
  const distances = new Float64Array(total).fill(Number.POSITIVE_INFINITY);
  const heap = new BinaryHeap();
  const settled = new Uint8Array(total);

  const validGoals: Pos[] = [];
  for (const [x, y] of goals) {
    if (!Number.isInteger(x) || !Number.isInteger(y)) continue;
    if (!isOpen(x, y)) continue;
    validGoals.push([x, y]);
    const index = y * width + x;
    if (distances[index]! > 0) {
      distances[index] = 0;
      heap.push(0, index);
    }
  }

  while (heap.size > 0) {
    const node = heap.pop()!;
    if (settled[node.value] === 1) continue;
    settled[node.value] = 1;
    const x = node.value % width;
    const y = (node.value / width) | 0;
    for (const [dx, dy] of dirs) {
      const nx = x + dx;
      const ny = y + dy;
      if (!isOpen(nx, ny)) continue;
      if (movement === 'grid8' && dx !== 0 && dy !== 0) {
        // Corner cutting would let units squeeze through walls.
        if (!isOpen(x + dx, y) || !isOpen(x, y + dy)) continue;
      }
      const next = ny * width + nx;
      if (settled[next] === 1) continue;
      const step = (dx !== 0 && dy !== 0 ? diagonal : 1) * weight(nx, ny);
      const candidate = node.priority + step;
      if (candidate + 1e-12 >= distances[next]!) continue;
      distances[next] = candidate;
      heap.push(candidate, next);
    }
  }

  const directions: FlowDirection[] = new Array(total).fill('blocked');
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (!isOpen(x, y)) {
        directions[index] = 'blocked';
        continue;
      }
      const distance = distances[index]!;
      if (!Number.isFinite(distance)) {
        directions[index] = 'blocked';
        continue;
      }
      if (distance === 0) {
        directions[index] = 'stop';
        continue;
      }
      let best: FlowDirection = 'blocked';
      let bestDistance = distance;
      for (const [dx, dy] of dirs) {
        const nx = x + dx;
        const ny = y + dy;
        if (!isOpen(nx, ny)) continue;
        if (movement === 'grid8' && dx !== 0 && dy !== 0) {
          if (!isOpen(x + dx, y) || !isOpen(x, y + dy)) continue;
        }
        const nextDistance = distances[ny * width + nx]!;
        if (nextDistance + 1e-12 < bestDistance) {
          bestDistance = nextDistance;
          best = DIRECTION_NAMES[`${dx},${dy}`] ?? 'blocked';
        }
      }
      directions[index] = best;
    }
  }

  return { width, height, movement, distances, directions, goals: validGoals };
}

const MOVES: ReadonlyArray<[FlowDirection, Pos]> = [
  ['E', [1, 0]],
  ['W', [-1, 0]],
  ['S', [0, 1]],
  ['N', [0, -1]],
  ['SE', [1, 1]],
  ['SW', [-1, 1]],
  ['NE', [1, -1]],
  ['NW', [-1, -1]],
];

export interface FlowWalkResult {
  readonly path: Pos[];
  readonly reached: boolean;
  readonly steps: number;
}

/** Follow the field from `at`; stops on the goal, a wall, or the step budget. */
export function walkFlow(field: FlowField, query: FlowQuery): FlowWalkResult {
  const { at } = query;
  const maxSteps = query.maxSteps ?? field.width * field.height;
  if (!Number.isInteger(at[0]) || !Number.isInteger(at[1])) {
    return { path: [], reached: false, steps: 0 };
  }
  if (at[0] < 0 || at[1] < 0 || at[0] >= field.width || at[1] >= field.height) {
    return { path: [], reached: false, steps: 0 };
  }
  const path: Pos[] = [at];
  let x = at[0];
  let y = at[1];
  for (let step = 0; step < maxSteps; step++) {
    const direction = field.directions[y * field.width + x];
    if (direction === 'stop') return { path, reached: true, steps: step };
    if (direction === 'blocked') return { path, reached: false, steps: step };
    const move = MOVES.find(([name]) => name === direction);
    if (move === undefined) return { path, reached: false, steps: step };
    x += move[1][0];
    y += move[1][1];
    if (x < 0 || y < 0 || x >= field.width || y >= field.height) {
      return { path, reached: false, steps: step + 1 };
    }
    path.push([x, y]);
  }
  return { path, reached: false, steps: maxSteps };
}

/** True when the cell can reach a goal by following the field. */
export function flowReachable(field: FlowField, at: Pos): boolean {
  return walkFlow(field, { at }).reached;
}
