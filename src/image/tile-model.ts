import { createHash } from 'node:crypto';
import { clusterTextureCells, type DedupOptions, type TextureKind } from './dedup.ts';
import type { AtlasEntry, GridSpec, RgbaImage, StitchResult, TerrainModel } from './types.ts';

const EMPTY_TILE = 0xffff;
const ATLAS_COLUMNS = 16;

export type CellKind = 'void' | 'wall' | 'floor';

interface CellStats {
  kind: CellKind;
  floorPixels: number;
  totalPixels: number;
}

export interface BuildTerrainOptions {
  maskCells?: Set<string>;
  tileSize?: number;
  dedup?: DedupOptions | false;
}

function cellKey(x: number, y: number): string {
  return `${x},${y}`;
}

export function classifyTileKind(pixels: Buffer, tileSize: number): CellKind {
  return classifyCell(pixels, tileSize).kind;
}

function classifyCell(pixels: Buffer, tileSize: number): CellStats {
  const totalPixels = tileSize * tileSize;
  let voidPixels = 0;
  let wallPixels = 0;
  let floorPixels = 0;
  for (let pixel = 0; pixel < totalPixels; pixel++) {
    const offset = pixel * 3;
    const r = pixels[offset]!;
    const g = pixels[offset + 1]!;
    const b = pixels[offset + 2]!;
    const max = Math.max(r, g, b);
    if (max < 25) voidPixels++;
    else if (b > r + 12 && g > 50) wallPixels++;
    else floorPixels++;
  }
  const kind: CellKind =
    voidPixels >= totalPixels * 0.55 ? 'void' : wallPixels > floorPixels ? 'wall' : 'floor';
  return { kind, floorPixels, totalPixels };
}

function hashCell(cell: Buffer): string {
  return createHash('sha256').update(cell).digest('hex');
}

function extractCell(
  stitch: StitchResult,
  originX: number,
  originY: number,
  tileSize: number,
  cx: number,
  cy: number,
  useFilled: boolean,
): Buffer {
  // Fixed global grid slicing: every cell is exactly tileSize x tileSize.
  // Out-of-bounds pixels are zero-padded; no per-tile bbox or centering.
  const cell = Buffer.alloc(tileSize * tileSize * 3);
  const startX = originX + cx * tileSize;
  const startY = originY + cy * tileSize;
  for (let y = 0; y < tileSize; y++) {
    const sourceY = startY + y;
    if (sourceY < 0 || sourceY >= stitch.height) continue;
    for (let x = 0; x < tileSize; x++) {
      const sourceX = startX + x;
      if (sourceX < 0 || sourceX >= stitch.width) continue;
      const sourcePixel = sourceY * stitch.width + sourceX;
      if (useFilled && stitch.filled[sourcePixel] === 0) continue;
      const source = sourcePixel * 3;
      const target = (y * tileSize + x) * 3;
      cell[target] = stitch.rgb[source]!;
      cell[target + 1] = stitch.rgb[source + 1]!;
      cell[target + 2] = stitch.rgb[source + 2]!;
    }
  }
  return cell;
}

function findNeighborSource(
  stats: CellStats[],
  grid: GridSpec,
  maskCells: Set<string>,
  cx: number,
  cy: number,
  desired: CellKind,
): number {
  const { cols, rows } = grid;
  const maxRadius = Math.max(cols, rows);
  for (let radius = 1; radius <= maxRadius; radius++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (Math.abs(dx) + Math.abs(dy) !== radius) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        if (maskCells.has(cellKey(nx, ny))) continue;
        const index = ny * cols + nx;
        if (stats[index]!.kind === desired) return index;
      }
    }
  }
  return -1;
}

function findModeSource(
  cells: Buffer[],
  stats: CellStats[],
  grid: GridSpec,
  maskCells: Set<string>,
  desired: CellKind,
): number {
  const { cols } = grid;
  const frequencies = new Map<string, { count: number; index: number }>();
  for (let index = 0; index < cells.length; index++) {
    if (stats[index]!.kind !== desired) continue;
    const x = index % cols;
    const y = Math.floor(index / cols);
    if (maskCells.has(cellKey(x, y))) continue;
    const hash = hashCell(cells[index]!);
    const existing = frequencies.get(hash);
    if (existing) existing.count++;
    else frequencies.set(hash, { count: 1, index });
  }
  let bestIndex = -1;
  let bestCount = 0;
  for (const entry of frequencies.values()) {
    if (entry.count > bestCount || (entry.count === bestCount && (bestIndex < 0 || entry.index < bestIndex))) {
      bestCount = entry.count;
      bestIndex = entry.index;
    }
  }
  return bestIndex;
}

function replaceMaskedCells(
  cells: Buffer[],
  stats: CellStats[],
  grid: GridSpec,
  tileSize: number,
  maskCells: Set<string>,
): void {
  const { cols, rows } = grid;
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      if (!maskCells.has(cellKey(cx, cy))) continue;
      const index = cy * cols + cx;
      const desired = stats[index]!.kind;
      let source = findNeighborSource(stats, grid, maskCells, cx, cy, desired);
      if (source < 0) source = findModeSource(cells, stats, grid, maskCells, desired);
      const target = cells[index]!;
      if (source >= 0) target.set(cells[source]!);
      else target.fill(0);
      stats[index] = classifyCell(target, tileSize);
    }
  }
}

function stitchCoverage(stitch: StitchResult): number {
  if (stitch.filled.length > 0) {
    let filled = 0;
    for (const value of stitch.filled) if (value !== 0) filled++;
    if (filled > 0) return Math.min(1, Math.max(0, filled / stitch.filled.length));
  }
  if (Number.isFinite(stitch.coverage) && stitch.coverage > 0) {
    return Math.min(1, Math.max(0, stitch.coverage));
  }
  return 1;
}

function buildAtlas(
  uniqueCells: Buffer[],
  uniqueHashes: string[],
  uniqueKinds: CellKind[],
  tileSize: number,
): { atlas: RgbaImage; entries: AtlasEntry[] } {
  const columns = uniqueCells.length === 0 ? 1 : ATLAS_COLUMNS;
  const rows = Math.max(1, Math.ceil(uniqueCells.length / columns));
  const width = columns * tileSize;
  const height = rows * tileSize;
  const data = Buffer.alloc(width * height * 4);
  const entries: AtlasEntry[] = [];
  for (let index = 0; index < uniqueCells.length; index++) {
    const col = index % columns;
    const row = Math.floor(index / columns);
    const rect: [number, number, number, number] = [
      col * tileSize,
      row * tileSize,
      tileSize,
      tileSize,
    ];
    const cellKind = uniqueKinds[index];
    const terrainKind = cellKind === 'floor' || cellKind === 'wall' ? cellKind : undefined;
    entries.push({
      index,
      kind: 'terrain',
      rect,
      hash: uniqueHashes[index]!,
      ...(terrainKind === undefined ? {} : { terrainKind }),
    });
    const source = uniqueCells[index]!;
    for (let pixel = 0; pixel < tileSize * tileSize; pixel++) {
      const pixelX = pixel % tileSize;
      const pixelY = Math.floor(pixel / tileSize);
      const sourceOffset = pixel * 3;
      const targetOffset = ((row * tileSize + pixelY) * width + (col * tileSize + pixelX)) * 4;
      data[targetOffset] = source[sourceOffset]!;
      data[targetOffset + 1] = source[sourceOffset + 1]!;
      data[targetOffset + 2] = source[sourceOffset + 2]!;
      data[targetOffset + 3] = 255;
    }
  }
  return { atlas: { width, height, data }, entries };
}

export async function buildTerrainModel(
  stitch: StitchResult,
  grid: GridSpec,
  options: BuildTerrainOptions = {},
): Promise<TerrainModel> {
  const tileSize = options.tileSize ?? grid.tileSize;
  if (!Number.isInteger(tileSize) || tileSize <= 0) {
    throw new RangeError(`invalid tile size: ${tileSize}`);
  }
  if (!Number.isInteger(grid.cols) || grid.cols < 0 || !Number.isInteger(grid.rows) || grid.rows < 0) {
    throw new RangeError(`invalid grid size: ${grid.cols}x${grid.rows}`);
  }

  const effectiveGrid: GridSpec = tileSize === grid.tileSize ? grid : { ...grid, tileSize };
  const { cols, rows } = effectiveGrid;
  const originX = effectiveGrid.origin[0];
  const originY = effectiveGrid.origin[1];
  const cellCount = cols * rows;
  const useFilled =
    stitch.filled.length === stitch.width * stitch.height &&
    stitch.filled.some((value) => value !== 0);

  const cells: Buffer[] = new Array(cellCount);
  const stats: CellStats[] = new Array(cellCount);
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const index = cy * cols + cx;
      const cell = extractCell(stitch, originX, originY, tileSize, cx, cy, useFilled);
      cells[index] = cell;
      stats[index] = classifyCell(cell, tileSize);
    }
  }

  const maskCells = options.maskCells ?? new Set<string>();
  if (maskCells.size > 0) {
    replaceMaskedCells(cells, stats, effectiveGrid, tileSize, maskCells);
  }

  const sourceCells: Buffer[] = [];
  const sourceKinds: TextureKind[] = [];
  const sourceIndices: number[] = [];
  for (let index = 0; index < cellCount; index++) {
    const kind = stats[index]!.kind;
    if (kind !== 'floor' && kind !== 'wall') continue;
    sourceCells.push(cells[index]!);
    sourceKinds.push(kind);
    sourceIndices.push(index);
  }
  const clusters = clusterTextureCells(
    sourceCells,
    sourceKinds,
    tileSize,
    options.dedup === false ? { enabled: false } : (options.dedup ?? {}),
  );
  const tiles = new Uint16Array(cellCount);
  tiles.fill(EMPTY_TILE);
  for (let index = 0; index < sourceIndices.length; index++) {
    tiles[sourceIndices[index]!] = clusters.clusters[index]!;
  }
  const uniqueCells = clusters.representativeIndices.map((index) => sourceCells[index]!);
  const uniqueHashes = clusters.representativeHashes;
  const uniqueKinds = clusters.representativeIndices.map((index) => sourceKinds[index]!);
  if (uniqueCells.length >= EMPTY_TILE) throw new RangeError('too many unique terrain tiles');

  const { atlas, entries } = buildAtlas(uniqueCells, uniqueHashes, uniqueKinds, tileSize);
  const nonVoid = sourceCells.length;

  const walkable = new Uint8Array(cellCount);
  const confidence = new Float32Array(cellCount);
  const kinds = new Uint8Array(cellCount);
  for (let index = 0; index < cellCount; index++) {
    const stat = stats[index]!;
    confidence[index] = stat.floorPixels / stat.totalPixels;
    if (stat.kind === 'floor') {
      walkable[index] = 1;
      kinds[index] = 1;
    } else if (stat.kind === 'wall') {
      kinds[index] = 2;
    }
  }

  return {
    grid: effectiveGrid,
    tiles,
    atlas,
    entries,
    coverage: stitchCoverage(stitch),
    contentCoverage: cellCount === 0 ? 0 : nonVoid / cellCount,
    walkable,
    confidence,
    kinds,
    rawTiles: nonVoid,
    uniqueTiles: uniqueCells.length,
    mergedTiles: clusters.merged,
    dedupAuditPairs: clusters.auditPairs,
  };
}
