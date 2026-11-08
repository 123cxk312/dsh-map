import type { Movement, Pos } from '../map/types.ts';

export interface PathOptions {
  walkable: Uint8Array;
  width: number;
  height: number;
  start: Pos;
  goal: Pos;
  movement?: Movement;
  cornerCutting?: boolean;
  cost?: ArrayLike<number>;
  blocked?: Uint8Array;
}

export interface PathResult {
  found: boolean;
  path: Pos[];
  cost: number;
  expanded: number;
}

interface HeapNode {
  key: number;
  index: number;
}

const DIRS4: ReadonlyArray<Pos> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const DIRS8: ReadonlyArray<Pos> = [...DIRS4, [1, 1], [1, -1], [-1, 1], [-1, -1]];
const EPSILON = 1e-12;

class MinHeap {
  private readonly keys: number[] = [];
  private readonly values: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, index: number): void {
    this.keys.push(key);
    this.values.push(index);
    let current = this.keys.length - 1;
    while (current > 0) {
      const parent = (current - 1) >> 1;
      if (this.keys[parent]! <= this.keys[current]!) break;
      this.swap(parent, current);
      current = parent;
    }
  }

  pop(): HeapNode | undefined {
    const count = this.keys.length;
    if (count === 0) return undefined;
    const key = this.keys[0]!;
    const index = this.values[0]!;
    const lastKey = this.keys.pop()!;
    const lastValue = this.values.pop()!;
    if (count > 1) {
      this.keys[0] = lastKey;
      this.values[0] = lastValue;
      let current = 0;
      while (true) {
        const left = current * 2 + 1;
        const right = left + 1;
        let smallest = current;
        if (left < this.keys.length && this.keys[left]! < this.keys[smallest]!) smallest = left;
        if (right < this.keys.length && this.keys[right]! < this.keys[smallest]!) smallest = right;
        if (smallest === current) break;
        this.swap(current, smallest);
        current = smallest;
      }
    }
    return { key, index };
  }

  private swap(a: number, b: number): void {
    const key = this.keys[a]!;
    this.keys[a] = this.keys[b]!;
    this.keys[b] = key;
    const value = this.values[a]!;
    this.values[a] = this.values[b]!;
    this.values[b] = value;
  }
}

function assertGrid(walkable: Uint8Array, width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('width and height must be positive integers');
  }
  if (walkable.length !== width * height) {
    throw new Error(`walkable length ${walkable.length} does not match ${width}x${height}`);
  }
}

function notFound(expanded: number): PathResult {
  return { found: false, path: [], cost: Number.POSITIVE_INFINITY, expanded };
}

function shortestPath(options: PathOptions, useHeuristic: boolean): PathResult {
  const movement = options.movement ?? 'grid8';
  if (movement !== 'grid4' && movement !== 'grid8') {
    throw new Error(`shortestPath supports grid4/grid8, got ${movement}`);
  }
  const { walkable, width, height, start, goal } = options;
  assertGrid(walkable, width, height);
  if (!Number.isInteger(start[0]) || !Number.isInteger(start[1])) return notFound(0);
  if (!Number.isInteger(goal[0]) || !Number.isInteger(goal[1])) return notFound(0);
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
    return notFound(0);
  }

  const total = width * height;
  const blocked = options.blocked;
  if (blocked && blocked.length !== total) {
    throw new Error(`blocked length ${blocked.length} does not match ${width}x${height}`);
  }
  const costs = options.cost;
  if (costs && costs.length !== total) {
    throw new Error(`cost length ${costs.length} does not match ${width}x${height}`);
  }

  const isOpen = (index: number): boolean =>
    walkable[index] !== 0 && (blocked === undefined || blocked[index] === 0);

  const startIndex = start[1] * width + start[0];
  const goalIndex = goal[1] * width + goal[0];
  if (!isOpen(startIndex) || !isOpen(goalIndex)) return notFound(0);
  if (startIndex === goalIndex) return { found: true, path: [start], cost: 0, expanded: 0 };

  let minCost = 1;
  if (costs) {
    minCost = Number.POSITIVE_INFINITY;
    for (let i = 0; i < total; i++) {
      if (!isOpen(i)) continue;
      const value = costs[i] ?? 1;
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`cost at index ${i} must be a positive finite number`);
      }
      if (value < minCost) minCost = value;
    }
    if (!Number.isFinite(minCost)) minCost = 1;
  }

  const costAt = (index: number): number => costs?.[index] ?? 1;
  const cornerCutting = options.cornerCutting ?? false;
  const dirs = movement === 'grid4' ? DIRS4 : DIRS8;
  const diagonalCost = Math.SQRT2;

  const gScore = new Float64Array(total).fill(Number.POSITIVE_INFINITY);
  const cameFrom = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const heap = new MinHeap();
  let expanded = 0;

  const heuristic = (x: number, y: number): number => {
    if (!useHeuristic) return 0;
    const dx = Math.abs(goal[0] - x);
    const dy = Math.abs(goal[1] - y);
    if (movement === 'grid4') return (dx + dy) * minCost;
    return (Math.max(dx, dy) + (diagonalCost - 1) * Math.min(dx, dy)) * minCost;
  };

  gScore[startIndex] = 0;
  heap.push(heuristic(start[0], start[1]), startIndex);

  while (heap.size > 0) {
    const node = heap.pop()!;
    const current = node.index;
    if (closed[current]) continue;
    closed[current] = 1;
    expanded++;
    if (current === goalIndex) break;

    const x = current % width;
    const y = (current / width) | 0;
    const currentScore = gScore[current]!;

    for (const [dx, dy] of dirs) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const next = ny * width + nx;
      if (closed[next] || !isOpen(next)) continue;
      if (dx !== 0 && dy !== 0 && !cornerCutting) {
        if (!isOpen(y * width + nx) || !isOpen(ny * width + x)) continue;
      }
      const step = dx !== 0 && dy !== 0 ? diagonalCost : 1;
      const tentative = currentScore + step * costAt(next);
      if (tentative + EPSILON >= gScore[next]!) continue;
      gScore[next] = tentative;
      cameFrom[next] = current;
      heap.push(tentative + heuristic(nx, ny), next);
    }
  }

  if (!Number.isFinite(gScore[goalIndex]!)) return notFound(expanded);

  const path: Pos[] = [];
  let current = goalIndex;
  while (current !== -1) {
    path.push([current % width, (current / width) | 0]);
    if (current === startIndex) break;
    current = cameFrom[current]!;
  }
  path.reverse();
  if (path.length === 0 || path[0]![0] !== start[0] || path[0]![1] !== start[1]) {
    return notFound(expanded);
  }
  return { found: true, path, cost: gScore[goalIndex]!, expanded };
}

export function astar(options: PathOptions): PathResult {
  return shortestPath(options, true);
}

export function dijkstra(options: PathOptions): PathResult {
  return shortestPath(options, false);
}
