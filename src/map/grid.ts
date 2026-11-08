import type { Movement, Pos } from './types.ts';

const DIRS4: ReadonlyArray<Pos> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const DIRS8: ReadonlyArray<Pos> = [...DIRS4, [1, 1], [1, -1], [-1, 1], [-1, -1]];

export function reachableMask(
  walkable: Uint8Array,
  width: number,
  height: number,
  start: Pos,
  movement: Movement = 'grid8',
  cornerCutting = false,
): Uint8Array {
  if (movement !== 'grid4' && movement !== 'grid8') {
    throw new Error(`reachableMask supports grid4/grid8, got ${movement}`);
  }
  const mask = new Uint8Array(width * height);
  if (!Number.isInteger(start[0]) || !Number.isInteger(start[1])) return mask;
  if (start[0] < 0 || start[1] < 0 || start[0] >= width || start[1] >= height) return mask;
  const startIndex = start[1] * width + start[0];
  if (!walkable[startIndex]) return mask;

  const queue = new Uint32Array(width * height);
  let head = 0;
  let tail = 0;
  queue[tail++] = startIndex;
  mask[startIndex] = 1;
  const dirs = movement === 'grid4' ? DIRS4 : DIRS8;

  while (head < tail) {
    const index = queue[head++]!;
    const x = index % width;
    const y = (index / width) | 0;
    for (const [dx, dy] of dirs) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const next = ny * width + nx;
      if (!walkable[next] || mask[next]) continue;
      if (dx !== 0 && dy !== 0 && !cornerCutting) {
        if (!walkable[y * width + nx] || !walkable[ny * width + x]) continue;
      }
      mask[next] = 1;
      queue[tail++] = next;
    }
  }
  return mask;
}

export function isReachable(
  walkable: Uint8Array,
  width: number,
  height: number,
  from: Pos,
  to: Pos,
  movement: Movement = 'grid8',
  cornerCutting = false,
): boolean {
  if (from[0] === to[0] && from[1] === to[1]) return true;
  const mask = reachableMask(walkable, width, height, from, movement, cornerCutting);
  if (to[0] < 0 || to[1] < 0 || to[0] >= width || to[1] >= height) return false;
  return mask[to[1] * width + to[0]] === 1;
}
