import type { JumpLink, Pipe, Platform, Pos } from '../map/types.ts';
import type { TileLabel, TileStat, VisionConfig } from './types.ts';

function parseKey(key: string): Pos {
  const parts = key.split(',');
  return [Number(parts[0] ?? 0), Number(parts[1] ?? 0)];
}

function solidAt(solid: Uint8Array, width: number, height: number, x: number, y: number): boolean {
  return x >= 0 && x < width && y >= 0 && y < height && solid[y * width + x] === 1;
}

function lineClearAt(
  solid: Uint8Array,
  width: number,
  height: number,
  from: Pos,
  to: Pos,
  lift: number,
): boolean {
  const start: Pos = [from[0], from[1] - lift];
  const end: Pos = [to[0], to[1] - lift];
  const steps = Math.max(2, Math.ceil(Math.hypot(end[0] - start[0], end[1] - start[1]) * 3));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(start[0] + (end[0] - start[0]) * t);
    const y = Math.round(start[1] + (end[1] - start[1]) * t);
    if (solidAt(solid, width, height, x, y)) return false;
  }
  return true;
}

function lineClear(
  solid: Uint8Array,
  width: number,
  height: number,
  from: Pos,
  to: Pos,
): boolean {
  return (
    lineClearAt(solid, width, height, from, to, 0) ||
    lineClearAt(solid, width, height, from, to, 1) ||
    lineClearAt(solid, width, height, from, to, 2)
  );
}

function pipeMask(stats: Map<string, TileStat>, width: number, height: number): Uint8Array {
  const pipe = new Uint8Array(width * height);
  const labels = new Map<string, TileLabel>();
  for (const [key, stat] of stats) {
    const [x, y] = parseKey(key);
    if (x < 0 || x >= width || y < 0 || y >= height) continue;
    labels.set(key, stat.label);
    if (stat.label === 'pipe') pipe[y * width + x] = 1;
  }
  const expandHorizontal = (): void => {
    for (let y = 0; y < height; y++) {
      let x = 0;
      while (x < width) {
        if (pipe[y * width + x] !== 1) {
          x++;
          continue;
        }
        const start = x;
        while (x < width && pipe[y * width + x] === 1) x++;
        if (x - start !== 1) continue;
        const left = start > 0 ? labels.get(`${start - 1},${y}`) : undefined;
        const right = start + 1 < width ? labels.get(`${start + 1},${y}`) : undefined;
        const leftGood = left === 'solid' || left === 'hill' || left === 'unknown';
        const rightGood = right === 'solid' || right === 'hill' || right === 'unknown';
        let target: number | undefined;
        if (leftGood && !rightGood) target = start - 1;
        else if (rightGood && !leftGood) target = start + 1;
        else if (leftGood && rightGood) target = start - 1;
        else if (start > 0) target = start - 1;
        else if (start + 1 < width) target = start + 1;
        if (target !== undefined && pipe[y * width + target] === 0) {
          pipe[y * width + target] = 1;
          if (target > start) x++;
        }
      }
    }
  };
  expandHorizontal();
  for (let pass = 0; pass < 2; pass++) {
    for (let y = height - 2; y >= 0; y--) {
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        if (pipe[index] !== 1 || pipe[index + width] === 1) continue;
        const below = labels.get(`${x},${y + 1}`);
        if (below === 'hill' || below === 'unknown') pipe[index + width] = 1;
      }
    }
    expandHorizontal();
  }

  const seen = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const start = y * width + x;
      if (pipe[start] !== 1 || seen[start] === 1) continue;
      const cells: number[] = [start];
      seen[start] = 1;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      for (let head = 0; head < cells.length; head++) {
        const index = cells[head]!;
        const px = index % width;
        const py = (index / width) | 0;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        const neighbors = [
          [px + 1, py],
          [px - 1, py],
          [px, py + 1],
          [px, py - 1],
        ] as const;
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (pipe[next] === 1 && seen[next] === 0) {
            seen[next] = 1;
            cells.push(next);
          }
        }
      }
      const heightSpan = maxY - minY + 1;
      if (heightSpan < 2) {
        for (const index of cells) pipe[index] = 0;
        continue;
      }
      if (maxX - minX + 1 > 2) {
        const counts = new Map<number, number>();
        for (const index of cells) {
          const px = index % width;
          counts.set(px, (counts.get(px) ?? 0) + 1);
        }
        const keep = new Set(
          [...counts.entries()]
            .sort((a, b) => b[1] - a[1] || a[0] - b[0])
            .slice(0, 2)
            .map(([column]) => column),
        );
        for (const index of cells) {
          if (!keep.has(index % width)) pipe[index] = 0;
        }
      }
    }
  }
  return pipe;
}

export function solidFromStats(
  stats: Map<string, TileStat>,
  width: number,
  height: number,
): Uint8Array {
  const solid = new Uint8Array(width * height);
  for (const [key, stat] of stats) {
    const [x, y] = parseKey(key);
    if (x < 0 || x >= width || y < 0 || y >= height) continue;
    if (stat.label === 'solid') solid[y * width + x] = 1;
  }
  const pipe = pipeMask(stats, width, height);
  for (let i = 0; i < solid.length; i++) if (pipe[i] === 1) solid[i] = 1;
  if (height >= 2) {
    for (let x = 0; x < width; x++) {
      if (solid[(height - 2) * width + x] === 1) solid[(height - 1) * width + x] = 1;
    }
  }
  return solid;
}

export function derivePlatforms(solid: Uint8Array, width: number, height: number): Platform[] {
  const platforms: Platform[] = [];
  for (let y = 0; y < height; y++) {
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const standable =
        x < width &&
        solid[y * width + x] === 1 &&
        (y === 0 || solid[(y - 1) * width + x] === 0);
      if (standable && start < 0) start = x;
      if (!standable && start >= 0) {
        platforms.push({
          id: '',
          pos: [start, y],
          size: [x - start, 1],
          kind: y >= height - 2 ? 'ground' : 'platform',
        });
        start = -1;
      }
    }
  }
  platforms.sort((a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1]);
  return platforms.map((platform, index) => ({ ...platform, id: `PLAT_${index + 1}` }));
}

export function derivePipes(stats: Map<string, TileStat>, width: number, height: number): Pipe[] {
  const pipe = pipeMask(stats, width, height);
  const seen = new Uint8Array(width * height);
  const dirs: Pos[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const pipes: Pipe[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const start = y * width + x;
      if (pipe[start] !== 1 || seen[start] === 1) continue;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      const queue: number[] = [start];
      seen[start] = 1;
      for (let head = 0; head < queue.length; head++) {
        const index = queue[head]!;
        const px = index % width;
        const py = (index / width) | 0;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        for (const [dx, dy] of dirs) {
          const nx = px + dx;
          const ny = py + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (pipe[next] !== 1 || seen[next] === 1) continue;
          seen[next] = 1;
          queue.push(next);
        }
      }
      pipes.push({
        id: '',
        pos: [minX, minY],
        size: [maxX - minX + 1, maxY - minY + 1],
        direction: 'up',
      });
    }
  }
  pipes.sort((a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1]);
  return pipes.map((item, index) => ({ ...item, id: `PIPE_${index + 1}` }));
}

export function deriveJumpLinks(
  platforms: Platform[],
  solid: Uint8Array,
  width: number,
  height: number,
  config: VisionConfig,
): JumpLink[] {
  const links: JumpLink[] = [];
  for (const from of platforms) {
    for (const to of platforms) {
      if (from.id === to.id) continue;
      const fromStart = from.pos[0];
      const fromEnd = from.pos[0] + from.size[0] - 1;
      const toStart = to.pos[0];
      const toEnd = to.pos[0] + to.size[0] - 1;
      const toRight = toStart > fromEnd;
      const toLeft = toEnd < fromStart;
      const gap = toRight ? toStart - fromEnd : toLeft ? fromStart - toEnd : 0;
      const dy = from.pos[1] - to.pos[1];
      if (gap > config.jumpDistance) continue;
      if (dy > config.jumpHeight) continue;
      if (dy < -8) continue;
      if (gap === 0 && dy === 0) continue;
      const takeoffX = toRight
        ? fromEnd
        : toLeft
          ? fromStart
          : Math.max(fromStart, Math.min(fromEnd, Math.floor((toStart + toEnd) / 2)));
      const landingX = toRight
        ? toStart
        : toLeft
          ? toEnd
          : Math.max(toStart, Math.min(toEnd, takeoffX));
      const takeoff: Pos = [takeoffX, from.pos[1] - 1];
      const landing: Pos = [landingX, to.pos[1] - 1];
      const type: JumpLink['type'] = dy < 0 ? 'drop' : 'jump';
      if (!lineClear(solid, width, height, takeoff, landing) && !(type === 'drop' && gap <= 1)) continue;
      links.push({
        from: from.id,
        to: to.id,
        type,
        dx: gap,
        dy,
        maxJumpHeight: config.jumpHeight,
        maxJumpDistance: config.jumpDistance,
        duration: type === 'drop' ? 0.3 : 0.6,
        clearance: 1,
        requires: type === 'drop' ? [] : ['jump'],
        one_way: type === 'drop',
        confidence: 0.6,
        source: 'vision_model',
      });
      if (links.length >= 400) return links;
    }
  }
  return links;
}
