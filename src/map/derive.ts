import { dirname, join } from 'node:path';
import { createDefaultSafeFs } from '../security/index.ts';
import type { SafeFs } from '../security/index.ts';
import { computePlatformRoute } from '../nav/platform.ts';
import { computeRoute } from '../nav/route.ts';
import { MapIndex } from '../query/index.ts';
import type {
  BaseMap,
  Choke,
  LoadedMap,
  NamedRoute,
  Pos,
  Region,
  RegionAdjacency,
} from './types.ts';

export interface DeriveResult {
  regions: Region[];
  chokes: Choke[];
  routes: NamedRoute[];
  distances: { nodes: string[]; matrix: Array<Array<number | null>> };
  regionAdjacency: RegionAdjacency[];
}

export interface DeriveOptions {
  regionOverrides?: Region[];
  maxRoutes?: number;
}

interface Component {
  cells: number[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function components(mask: Uint8Array, width: number, height: number): Component[] {
  const seen = new Uint8Array(mask.length);
  const out: Component[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (mask[start] === 0 || seen[start] !== 0) continue;
    const stack = [start];
    seen[start] = 1;
    const cells: number[] = [];
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    while (stack.length > 0) {
      const index = stack.pop()!;
      cells.push(index);
      const x = index % width;
      const y = Math.floor(index / width);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const neighbor = ny * width + nx;
        if (mask[neighbor]! !== 0 && seen[neighbor] === 0) {
          seen[neighbor] = 1;
          stack.push(neighbor);
        }
      }
    }
    out.push({ cells, minX, minY, maxX, maxY });
  }
  return out;
}

function erode4(mask: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (mask[index] === 0) continue;
      let interior = true;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height || mask[ny * width + nx] === 0) {
          interior = false;
          break;
        }
      }
      if (interior) out[index] = 1;
    }
  }
  return out;
}

function distanceToWall(mask: Uint8Array, width: number, height: number): Int32Array {
  const paddedWidth = width + 2;
  const padded = new Uint8Array(paddedWidth * (height + 2));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x] !== 0) padded[(y + 1) * paddedWidth + x + 1] = 1;
    }
  }
  const dist = new Int32Array(padded.length).fill(-1);
  const queue: number[] = [];
  for (let index = 0; index < padded.length; index++) {
    if (padded[index] === 0) {
      dist[index] = 0;
      queue.push(index);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const index = queue[head]!;
    const x = index % paddedWidth;
    const y = Math.floor(index / paddedWidth);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= paddedWidth || ny >= height + 2) continue;
      const neighbor = ny * paddedWidth + nx;
      if (padded[neighbor] === 0 || dist[neighbor] !== -1) continue;
      dist[neighbor] = dist[index]! + 1;
      queue.push(neighbor);
    }
  }
  const out = new Int32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      out[y * width + x] = dist[(y + 1) * paddedWidth + x + 1]!;
    }
  }
  return out;
}

function expandRegion(component: Component, width: number, height: number, index: number): Region {
  // Keep the eroded component bounds. Expanding by a full tile makes adjacent
  // rooms in dense maps overlap; the corridor is represented by chokes instead.
  const minX = Math.max(0, component.minX);
  const minY = Math.max(0, component.minY);
  const maxX = Math.min(width - 1, component.maxX);
  const maxY = Math.min(height - 1, component.maxY);
  return {
    id: `R${index + 1}`,
    name: `room_${index + 1}`,
    polygon: [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
    ],
    tags: ['indoor'],
    audit: { source: 'ai', confidence: 0.8, version: 1, evidence: 'erode+component' },
  };
}

export function deriveRegions(
  walkable: Uint8Array | undefined,
  width: number,
  height: number,
  overrides?: Region[],
): Region[] {
  if (overrides !== undefined) {
    return overrides.map((region) => ({
      ...region,
      audit: region.audit ?? {
        source: 'manual',
        confidence: 1,
        version: 1,
        evidence: 'config-override',
      },
    }));
  }
  if (!walkable) return [];
  const eroded = erode4(walkable, width, height);
  const comps = components(eroded, width, height).filter((component) => component.cells.length >= 3);
  if (comps.length === 0) {
    const all = components(walkable, width, height).sort((a, b) => b.cells.length - a.cells.length)[0];
    if (!all) return [];
    return [expandRegion(all, width, height, 0)];
  }
  comps.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
  return mergeOverlappingRegions(
    comps.map((component, index) => expandRegion(component, width, height, index)),
    width,
    height,
  );
}

function regionBox(region: Region): { minX: number; minY: number; maxX: number; maxY: number } {
  return {
    minX: Math.min(...region.polygon.map((point) => point[0])),
    minY: Math.min(...region.polygon.map((point) => point[1])),
    maxX: Math.max(...region.polygon.map((point) => point[0])),
    maxY: Math.max(...region.polygon.map((point) => point[1])),
  };
}

function mergeOverlappingRegions(regions: Region[], width: number, height: number): Region[] {
  let list = [...regions];
  for (let guard = 0; guard < regions.length * 2; guard++) {
    let merged = false;
    for (let i = 0; i < list.length && !merged; i++) {
      const a = regionBox(list[i]!);
      for (let j = i + 1; j < list.length; j++) {
        const b = regionBox(list[j]!);
        const overlapWidth = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX) + 1;
        const overlapHeight = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) + 1;
        if (overlapWidth > 1 && overlapHeight > 1) {
          const minX = Math.max(0, Math.min(a.minX, b.minX));
          const minY = Math.max(0, Math.min(a.minY, b.minY));
          const maxX = Math.min(width - 1, Math.max(a.maxX, b.maxX));
          const maxY = Math.min(height - 1, Math.max(a.maxY, b.maxY));
          list.splice(j, 1);
          list[i] = {
            id: 'R?',
            name: 'room_merged',
            polygon: [
              [minX, minY],
              [maxX, minY],
              [maxX, maxY],
              [minX, maxY],
            ],
            tags: ['indoor'],
            audit: { source: 'ai', confidence: 0.7, version: 1, evidence: 'region-bbox-merge' },
          };
          merged = true;
          break;
        }
      }
    }
    if (!merged) break;
  }
  return list.map((region, index) => ({ ...region, id: `R${index + 1}`, name: `room_${index + 1}` }));
}

function insideRegion(region: Region, x: number, y: number): boolean {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of region.polygon) {
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px);
    maxY = Math.max(maxY, py);
  }
  return x >= minX && x <= maxX && y >= minY && y <= maxY;
}

function regionDistance(region: Region, x: number, y: number): number {
  let best = Infinity;
  for (const [px, py] of region.polygon) best = Math.min(best, Math.abs(px - x) + Math.abs(py - y));
  return best;
}

export function deriveChokes(
  walkable: Uint8Array | undefined,
  width: number,
  height: number,
  regions: Region[],
): { chokes: Choke[]; adjacency: RegionAdjacency[] } {
  if (!walkable) return { chokes: [], adjacency: [] };
  const dist = distanceToWall(walkable, width, height);
  const corridor = new Uint8Array(walkable.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (walkable[index] === 0 || dist[index]! > 1) continue;
      if (regions.some((region) => insideRegion(region, x, y))) continue;
      corridor[index] = 1;
    }
  }
  const comps = components(corridor, width, height).filter((component) => component.cells.length >= 2);
  comps.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
  const chokes: Choke[] = [];
  const adjacency = new Map<string, RegionAdjacency>();
  for (let index = 0; index < comps.length; index++) {
    const component = comps[index]!;
    const count = component.cells.length;
    const sumX = component.cells.reduce((sum, cell) => sum + (cell % width), 0);
    const sumY = component.cells.reduce((sum, cell) => sum + Math.floor(cell / width), 0);
    const x = Math.round(sumX / count);
    const y = Math.round(sumY / count);
    const widthAt = Math.max(1, 2 * Math.max(1, dist[y * width + x] ?? 1) - 1);
    chokes.push({
      id: `K${index + 1}`,
      pos: [x, y],
      width: widthAt,
      audit: { source: 'ai', confidence: 0.8, version: 1, evidence: 'distance-transform' },
    });
    const near = [...regions]
      .map((region) => ({ region, distance: regionDistance(region, x, y) }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 2);
    if (near.length === 2) {
      const key = [near[0]!.region.id, near[1]!.region.id].sort().join('|');
      const existing = adjacency.get(key);
      if (existing) existing.chokes?.push(`K${index + 1}`);
      else {
        adjacency.set(key, {
          a: near[0]!.region.id,
          b: near[1]!.region.id,
          chokes: [`K${index + 1}`],
        });
      }
    }
  }
  return { chokes, adjacency: [...adjacency.values()] };
}

function routePairs(base: BaseMap, maxRoutes: number): Array<{ from: string; to: string }> {
  const ids = [
    ...(base.entities.spawns ?? []).map((entity) => entity.id),
    ...(base.entities.objectives ?? []).map((entity) => entity.id),
    ...(base.entities.pois ?? []).map((entity) => entity.id),
  ];
  const pairs: Array<{ from: string; to: string }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const from = ids[i]!;
      const to = ids[j]!;
      const key = `${from}|${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ from, to });
      if (pairs.length >= maxRoutes) return pairs;
    }
  }
  return pairs;
}

export function deriveRoutes(loaded: LoadedMap, maxRoutes = 12): {
  routes: NamedRoute[];
  distances: { nodes: string[]; matrix: Array<Array<number | null>> };
} {
  const base = loaded.base;
  const index = new MapIndex(loaded);
  const pairs = routePairs(base, maxRoutes);
  const nodes = [...new Set(pairs.flatMap((pair) => [pair.from, pair.to]))];
  const nodeIndex = new Map(nodes.map((id, position) => [id, position]));
  const matrix: Array<Array<number | null>> = nodes.map(() => nodes.map(() => null));
  const routes: NamedRoute[] = [];
  for (const pair of pairs) {
    let cost: number;
    let landmarks: string[];
    if (base.profile.movement === 'platformer') {
      const result = computePlatformRoute(index, pair.from, pair.to);
      if (!result.found || !Number.isFinite(result.cost)) continue;
      cost = result.cost;
      landmarks = result.platforms.slice(0, 5);
    } else {
      const result = computeRoute(index, pair.from, pair.to);
      if (!result.found || !Number.isFinite(result.cost)) continue;
      cost = result.cost;
      landmarks = result.landmarks.slice(0, 5).map((entity) => entity.id);
    }
    routes.push({
      id: `R.${pair.from}_${pair.to}`.replace(/[^A-Za-z0-9_.]/g, '_'),
      from: pair.from,
      to: pair.to,
      ...(landmarks.length > 0 ? { landmarks } : {}),
      time: cost,
      risk: 0.1,
      audit: { source: 'ai', confidence: 0.9, version: 1, evidence: 'route-derive' },
    });
    const fromIndex = nodeIndex.get(pair.from);
    const toIndex = nodeIndex.get(pair.to);
    if (fromIndex !== undefined && toIndex !== undefined) {
      matrix[fromIndex]![toIndex] = cost;
      matrix[toIndex]![fromIndex] = cost;
    }
  }
  return { routes, distances: { nodes, matrix } };
}

export async function loadRegionOverrides(
  path: string,
  safeFs?: SafeFs,
): Promise<Region[] | undefined>;
export async function loadRegionOverrides(
  mapId: string,
  mapsRoot: string,
  safeFs?: SafeFs,
): Promise<Region[] | undefined>;
export async function loadRegionOverrides(
  pathOrId: string,
  safeFsOrRoot?: SafeFs | string,
  safeFs?: SafeFs,
): Promise<Region[] | undefined> {
  const legacy = typeof safeFsOrRoot === 'string';
  const path = legacy
    ? join(dirname(safeFsOrRoot), 'config', `${pathOrId}.regions.json`)
    : pathOrId;
  const fs =
    safeFs ??
    (legacy ? undefined : safeFsOrRoot) ??
    createDefaultSafeFs(dirname(path));
  try {
    const raw = await fs.tryReadFile({ path, mode: 'read', purpose: 'config' });
    if (raw === undefined) return undefined;
    const parsed = JSON.parse(raw.toString('utf8')) as { regions?: Region[] };
    if (Array.isArray(parsed.regions)) return parsed.regions;
  } catch {
    return undefined;
  }
  return undefined;
}

export function deriveMap(loaded: LoadedMap, options: DeriveOptions = {}): DeriveResult {
  const [width, height] = loaded.base.coord.size;
  const regions = deriveRegions(loaded.walkable, width, height, options.regionOverrides);
  const { chokes, adjacency } = deriveChokes(loaded.walkable, width, height, regions);
  const { routes, distances } = deriveRoutes(loaded, options.maxRoutes ?? 12);
  return { regions, chokes, routes, distances, regionAdjacency: adjacency };
}

export function applyDerived(base: BaseMap, result: DeriveResult): void {
  base.layers.regions = result.regions.length > 0 ? result.regions : undefined;
  base.derived = {
    ...(base.derived ?? {}),
    chokes: result.chokes,
    routes: result.routes,
    distances: result.distances,
    region_adjacency: result.regionAdjacency,
  };
}
