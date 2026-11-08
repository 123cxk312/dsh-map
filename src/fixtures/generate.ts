import { attachBinaryLayers, createBase } from '../import/common.ts';
import type { ImportResult } from '../import/common.ts';
import { ensureEntityAudit } from '../map/audit.ts';
import type { Pos } from '../map/types.ts';

export type FixtureKind = 'empty' | 'maze' | 'rooms' | 'choke';

export interface FixtureOptions {
  width?: number;
  height?: number;
  seed?: number;
  id?: string;
  name?: string;
  game?: string;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function carveRooms(width: number, height: number, rng: () => number): Uint8Array {
  const grid = new Uint8Array(width * height);
  const initialSize = Math.min(6, width - 3, height - 3);
  const rooms: Array<{ x: number; y: number; w: number; h: number }> = [
    { x: 1, y: 1, w: initialSize, h: initialSize },
    { x: width - 1 - initialSize, y: height - 1 - initialSize, w: initialSize, h: initialSize },
  ];
  const attempts = 64;
  const target = Math.max(3, Math.floor((width * height) / 400));
  for (let attempt = 0; attempt < attempts && rooms.length < target; attempt++) {
    const roomWidth = 4 + Math.floor(rng() * Math.max(1, Math.min(10, width - 6)));
    const roomHeight = 4 + Math.floor(rng() * Math.max(1, Math.min(10, height - 6)));
    if (roomWidth + 2 >= width || roomHeight + 2 >= height) continue;
    const x = 1 + Math.floor(rng() * (width - roomWidth - 2));
    const y = 1 + Math.floor(rng() * (height - roomHeight - 2));
    const overlaps = rooms.some(
      (room) =>
        x < room.x + room.w + 1 &&
        x + roomWidth + 1 > room.x &&
        y < room.y + room.h + 1 &&
        y + roomHeight + 1 > room.y,
    );
    if (overlaps) continue;
    rooms.push({ x, y, w: roomWidth, h: roomHeight });
  }
  for (const room of rooms) {
    for (let yy = room.y; yy < room.y + room.h; yy++) {
      for (let xx = room.x; xx < room.x + room.w; xx++) grid[yy * width + xx] = 1;
    }
  }

  const center = (room: { x: number; y: number; w: number; h: number }): Pos => [
    room.x + Math.floor(room.w / 2),
    room.y + Math.floor(room.h / 2),
  ];
  for (let i = 1; i < rooms.length; i++) {
    const [x1, y1] = center(rooms[i - 1]!);
    const [x2, y2] = center(rooms[i]!);
    for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) grid[y1 * width + x] = 1;
    for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) grid[y * width + x2] = 1;
  }
  return grid;
}

function carveMaze(width: number, height: number, rng: () => number): Uint8Array {
  const grid = new Uint8Array(width * height);
  const stack: Pos[] = [[1, 1]];
  grid[1 * width + 1] = 1;
  while (stack.length > 0) {
    const [x, y] = stack[stack.length - 1]!;
    const dirs = shuffled(
      [
        [2, 0],
        [-2, 0],
        [0, 2],
        [0, -2],
      ] as Pos[],
      rng,
    );
    let moved = false;
    for (const [dx, dy] of dirs) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx <= 0 || ny <= 0 || nx >= width - 1 || ny >= height - 1) continue;
      if (grid[ny * width + nx]) continue;
      grid[(y + dy / 2) * width + (x + dx / 2)] = 1;
      grid[ny * width + nx] = 1;
      stack.push([nx, ny]);
      moved = true;
      break;
    }
    if (!moved) stack.pop();
  }
  return grid;
}

function carveChoke(width: number, height: number): Uint8Array {
  const grid = new Uint8Array(width * height).fill(1);
  const wallX = Math.floor(width / 2);
  const doorway = Math.floor(height / 2);
  for (let y = 0; y < height; y++) {
    if (Math.abs(y - doorway) <= 0) continue;
    grid[y * width + wallX] = 0;
  }
  return grid;
}

function nearestWalkable(walkable: Uint8Array, width: number, height: number, from: Pos): Pos {
  if (walkable[from[1] * width + from[0]] === 1) return from;
  for (let radius = 1; radius < Math.max(width, height); radius++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (Math.abs(dx) !== radius && Math.abs(dy) !== radius) continue;
        const x = from[0] + dx;
        const y = from[1] + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        if (walkable[y * width + x] === 1) return [x, y];
      }
    }
  }
  return [0, 0];
}

export function generateFixture(kind: FixtureKind, options: FixtureOptions = {}): ImportResult {
  let width = options.width ?? 32;
  let height = options.height ?? 24;
  const seed = options.seed ?? 1;
  const id = options.id ?? `fixture_${kind}`;
  const name = options.name ?? `Fixture ${kind}`;
  const game = options.game ?? 'synthetic';

  if (kind === 'maze' && (width < 8 || height < 8)) {
    throw new Error('maze fixture requires width and height >= 8');
  }
  if (kind === 'rooms' && (width < 16 || height < 12)) {
    throw new Error('rooms fixture requires width >= 16 and height >= 12');
  }
  if (kind === 'maze') {
    if (width % 2 === 0) width += 1;
    if (height % 2 === 0) height += 1;
  }
  if (kind === 'choke' && (width < 9 || height < 5)) {
    throw new Error('choke fixture requires width >= 9 and height >= 5');
  }

  const rng = mulberry32(seed);
  let walkable: Uint8Array;
  if (kind === 'empty') walkable = new Uint8Array(width * height).fill(1);
  else if (kind === 'maze') walkable = carveMaze(width, height, rng);
  else if (kind === 'rooms') walkable = carveRooms(width, height, rng);
  else walkable = carveChoke(width, height);

  const base = createBase(width, height, { id, name, game, source: 'manual', confidence: 1 });
  attachBinaryLayers(base, { walkable });

  const spawnPos = nearestWalkable(walkable, width, height, [1, 1]);
  const poiPos = nearestWalkable(walkable, width, height, [width - 2, height - 2]);
  const objectivePos = nearestWalkable(walkable, width, height, [width - 2, 1]);
  base.entities.spawns = [{ id: 'S1', pos: spawnPos }];
  base.entities.pois = [{ id: 'P1', pos: poiPos, kind: 'goal', name: 'Goal' }];
  base.entities.objectives = [{ id: 'G1', pos: objectivePos, kind: 'core', hp: 100 }];

  if (kind === 'choke') {
    const doorway: Pos = [Math.floor(width / 2), Math.floor(height / 2)];
    base.derived = { chokes: [{ id: 'K1', pos: doorway, width: 1 }] };
  }
  ensureEntityAudit(base, { source: 'manual', confidence: 1, version: 1, evidence: 'fixture' });

  return { base, walkable, warnings: [] };
}
