import type {
  CharacterRecord,
  CharacterSeed,
  CharacterSprite,
  GridSpec,
  StaticCharacterSprite,
  StitchFrame,
  StitchResult,
} from './types.ts';

const DEFAULT_VARIANCE_THRESHOLD = 12;
const DEFAULT_MIN_FRAMES = 2;
const DEFAULT_ALPHA_THRESHOLD = 24;
const DEFAULT_MAX_CHARACTERS = 8;

export interface DetectCharactersOptions {
  spawn?: [number, number];
  seeds?: CharacterSeed[];
  sourcePath?: string;
  maxCharacters?: number;
  varianceThreshold?: number;
  minFrames?: number;
  alphaThreshold?: number;
  minAlphaPixels?: number;
  sampleStride?: number;
}

interface FrameCellRegion {
  frameIndex: number;
  frame: StitchFrame;
  frameX0: number;
  frameY0: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface ClusterCell {
  index: number;
  x: number;
  y: number;
  score: number;
}

interface Cluster {
  cells: ClusterCell[];
  position: ClusterCell;
  score: number;
}

interface SpriteResult {
  sprite: CharacterSprite | null;
  warning?: string;
}

function cellKey(x: number, y: number): string {
  return `${x},${y}`;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function readCanvasPixel(
  stitch: StitchResult,
  x: number,
  y: number,
  useFilled: boolean,
): [number, number, number] | null {
  if (x < 0 || y < 0 || x >= stitch.width || y >= stitch.height) return null;
  const pixel = y * stitch.width + x;
  if (useFilled && stitch.filled[pixel] === 0) return null;
  const offset = pixel * 3;
  if (offset + 2 >= stitch.rgb.length) return null;
  return [stitch.rgb[offset]!, stitch.rgb[offset + 1]!, stitch.rgb[offset + 2]!];
}

function buildCoverage(
  stitch: StitchResult,
  grid: GridSpec,
  tileSize: number,
  warnings: string[],
): FrameCellRegion[][] {
  const { cols, rows } = grid;
  const originX = grid.origin[0];
  const originY = grid.origin[1];
  const cellCount = cols * rows;
  const coverage: FrameCellRegion[][] = [];
  for (let index = 0; index < cellCount; index++) coverage.push([]);
  const seen = new Set<number>();
  const brokenFrames = new Set<number>();
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  for (const placement of stitch.placements) {
    minX = Math.min(minX, placement.x);
    minY = Math.min(minY, placement.y);
  }
  if (!Number.isFinite(minX)) minX = 0;
  if (!Number.isFinite(minY)) minY = 0;

  for (const placement of stitch.placements) {
    const frame = stitch.frames[placement.index];
    if (!frame) {
      if (!brokenFrames.has(placement.index)) {
        brokenFrames.add(placement.index);
        warnings.push(`placement ${placement.index} has no matching frame`);
      }
      continue;
    }
    if (frame.width <= 0 || frame.height <= 0 || frame.rgb.length < frame.width * frame.height * 3) {
      if (!brokenFrames.has(placement.index)) {
        brokenFrames.add(placement.index);
        warnings.push(`frame ${placement.index} has invalid pixel data`);
      }
      continue;
    }
    const placementX = placement.x - minX;
    const placementY = placement.y - minY;
    const startCx = Math.max(0, Math.floor((placementX - originX) / tileSize));
    const endCx = Math.min(cols - 1, Math.floor((placementX + frame.width - 1 - originX) / tileSize));
    const startCy = Math.max(0, Math.floor((placementY - originY) / tileSize));
    const endCy = Math.min(rows - 1, Math.floor((placementY + frame.height - 1 - originY) / tileSize));
    for (let cy = startCy; cy <= endCy; cy++) {
      const cellY = originY + cy * tileSize;
      const y0 = Math.max(cellY, placementY) - cellY;
      const y1 = Math.min(cellY + tileSize, placementY + frame.height) - cellY;
      if (y1 <= y0) continue;
      for (let cx = startCx; cx <= endCx; cx++) {
        const cellX = originX + cx * tileSize;
        const x0 = Math.max(cellX, placementX) - cellX;
        const x1 = Math.min(cellX + tileSize, placementX + frame.width) - cellX;
        if (x1 <= x0) continue;
        const cellIndex = cy * cols + cx;
        const key = placement.index * cellCount + cellIndex;
        if (seen.has(key)) continue;
        seen.add(key);
        coverage[cellIndex]!.push({
          frameIndex: placement.index,
          frame,
          frameX0: cellX - placementX,
          frameY0: cellY - placementY,
          x0,
          y0,
          x1,
          y1,
        });
      }
    }
  }
  return coverage;
}

function measureCellDynamics(
  regions: FrameCellRegion[],
  tileSize: number,
  stride: number,
): { score: number; frames: number } {
  const frames = regions.length;
  if (frames < 2) return { score: 0, frames };
  let totalVariance = 0;
  let sampledPixels = 0;
  for (let ly = 0; ly < tileSize; ly += stride) {
    for (let lx = 0; lx < tileSize; lx += stride) {
      let count = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumSqR = 0;
      let sumSqG = 0;
      let sumSqB = 0;
      for (const region of regions) {
        if (lx < region.x0 || lx >= region.x1 || ly < region.y0 || ly >= region.y1) continue;
        const frameX = region.frameX0 + lx;
        const frameY = region.frameY0 + ly;
        const offset = (frameY * region.frame.width + frameX) * 3;
        if (offset + 2 >= region.frame.rgb.length) continue;
        const r = region.frame.rgb[offset]!;
        const g = region.frame.rgb[offset + 1]!;
        const b = region.frame.rgb[offset + 2]!;
        count++;
        sumR += r;
        sumG += g;
        sumB += b;
        sumSqR += r * r;
        sumSqG += g * g;
        sumSqB += b * b;
      }
      if (count < 2) continue;
      const meanR = sumR / count;
      const meanG = sumG / count;
      const meanB = sumB / count;
      const varR = Math.max(0, sumSqR / count - meanR * meanR);
      const varG = Math.max(0, sumSqG / count - meanG * meanG);
      const varB = Math.max(0, sumSqB / count - meanB * meanB);
      totalVariance += varR + varG + varB;
      sampledPixels++;
    }
  }
  return { score: sampledPixels > 0 ? totalVariance / sampledPixels : 0, frames };
}

function clusterDynamic(
  dynamic: Uint8Array,
  scores: Float32Array,
  cols: number,
  rows: number,
): Cluster[] {
  const visited = new Uint8Array(dynamic.length);
  const clusters: Cluster[] = [];
  for (let start = 0; start < dynamic.length; start++) {
    if (dynamic[start] === 0 || visited[start] !== 0) continue;
    const stack = [start];
    visited[start] = 1;
    const cells: ClusterCell[] = [];
    let positionIndex = start;
    let positionScore = scores[start]!;
    while (stack.length > 0) {
      const index = stack.pop()!;
      const x = index % cols;
      const y = Math.floor(index / cols);
      const score = scores[index]!;
      cells.push({ index, x, y, score });
      if (score > positionScore || (score === positionScore && index < positionIndex)) {
        positionIndex = index;
        positionScore = score;
      }
      if (x > 0) {
        const neighbor = index - 1;
        if (dynamic[neighbor] !== 0 && visited[neighbor] === 0) {
          visited[neighbor] = 1;
          stack.push(neighbor);
        }
      }
      if (x + 1 < cols) {
        const neighbor = index + 1;
        if (dynamic[neighbor] !== 0 && visited[neighbor] === 0) {
          visited[neighbor] = 1;
          stack.push(neighbor);
        }
      }
      if (y > 0) {
        const neighbor = index - cols;
        if (dynamic[neighbor] !== 0 && visited[neighbor] === 0) {
          visited[neighbor] = 1;
          stack.push(neighbor);
        }
      }
      if (y + 1 < rows) {
        const neighbor = index + cols;
        if (dynamic[neighbor] !== 0 && visited[neighbor] === 0) {
          visited[neighbor] = 1;
          stack.push(neighbor);
        }
      }
    }
    const position = cells.find((cell) => cell.index === positionIndex)!;
    clusters.push({ cells, position, score: position.score });
  }
  return clusters;
}

function compareByScore(a: Cluster, b: Cluster): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.position.y !== b.position.y) return a.position.y - b.position.y;
  return a.position.x - b.position.x;
}

function compareByPosition(a: Cluster, b: Cluster): number {
  if (a.position.y !== b.position.y) return a.position.y - b.position.y;
  return a.position.x - b.position.x;
}

function clusterDistance(cluster: Cluster, spawn: [number, number]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const cell of cluster.cells) {
    const dx = cell.x - spawn[0];
    const dy = cell.y - spawn[1];
    const distance = dx * dx + dy * dy;
    if (distance < best) best = distance;
  }
  return best;
}

function scoreRegion(
  region: FrameCellRegion,
  bgR: Float32Array,
  bgG: Float32Array,
  bgB: Float32Array,
  bgCount: Uint8Array,
  tileSize: number,
): { diff: number; contrast: number } {
  let diff = 0;
  let count = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumSqR = 0;
  let sumSqG = 0;
  let sumSqB = 0;
  for (let ly = region.y0; ly < region.y1; ly++) {
    for (let lx = region.x0; lx < region.x1; lx++) {
      const frameX = region.frameX0 + lx;
      const frameY = region.frameY0 + ly;
      const offset = (frameY * region.frame.width + frameX) * 3;
      if (offset + 2 >= region.frame.rgb.length) continue;
      const r = region.frame.rgb[offset]!;
      const g = region.frame.rgb[offset + 1]!;
      const b = region.frame.rgb[offset + 2]!;
      const index = ly * tileSize + lx;
      if (bgCount[index]! > 0) {
        diff +=
          Math.abs(r - bgR[index]!) + Math.abs(g - bgG[index]!) + Math.abs(b - bgB[index]!);
      }
      count++;
      sumR += r;
      sumG += g;
      sumB += b;
      sumSqR += r * r;
      sumSqG += g * g;
      sumSqB += b * b;
    }
  }
  if (count === 0) return { diff, contrast: 0 };
  const meanR = sumR / count;
  const meanG = sumG / count;
  const meanB = sumB / count;
  const contrast =
    Math.max(0, sumSqR / count - meanR * meanR) +
    Math.max(0, sumSqG / count - meanG * meanG) +
    Math.max(0, sumSqB / count - meanB * meanB);
  return { diff, contrast };
}

function extractSprite(
  cluster: Cluster,
  id: string,
  kind: 'player' | 'npc',
  regions: FrameCellRegion[],
  stitch: StitchResult,
  grid: GridSpec,
  tileSize: number,
  alphaThreshold: number,
  minAlphaPixels: number,
  varianceThreshold: number,
  useFilled: boolean,
): SpriteResult {
  if (regions.length === 0) {
    return { sprite: null, warning: `${id}: no frame pixels cover the character cell` };
  }
  const cx = cluster.position.x;
  const cy = cluster.position.y;
  const cellX = grid.origin[0] + cx * tileSize;
  const cellY = grid.origin[1] + cy * tileSize;
  const pixelCount = tileSize * tileSize;

  const sampleR: number[][] = [];
  const sampleG: number[][] = [];
  const sampleB: number[][] = [];
  for (let index = 0; index < pixelCount; index++) {
    sampleR.push([]);
    sampleG.push([]);
    sampleB.push([]);
  }
  for (const region of regions) {
    for (let ly = region.y0; ly < region.y1; ly++) {
      for (let lx = region.x0; lx < region.x1; lx++) {
        const frameX = region.frameX0 + lx;
        const frameY = region.frameY0 + ly;
        const offset = (frameY * region.frame.width + frameX) * 3;
        if (offset + 2 >= region.frame.rgb.length) continue;
        const index = ly * tileSize + lx;
        sampleR[index]!.push(region.frame.rgb[offset]!);
        sampleG[index]!.push(region.frame.rgb[offset + 1]!);
        sampleB[index]!.push(region.frame.rgb[offset + 2]!);
      }
    }
  }

  const bgR = new Float32Array(pixelCount);
  const bgG = new Float32Array(pixelCount);
  const bgB = new Float32Array(pixelCount);
  const bgCount = new Uint8Array(pixelCount);
  for (let index = 0; index < pixelCount; index++) {
    const reds = sampleR[index]!;
    if (reds.length > 0) {
      bgR[index] = median(reds);
      bgG[index] = median(sampleG[index]!);
      bgB[index] = median(sampleB[index]!);
      bgCount[index] = Math.min(255, reds.length);
    } else {
      const lx = index % tileSize;
      const ly = Math.floor(index / tileSize);
      const fallback = readCanvasPixel(stitch, cellX + lx, cellY + ly, useFilled);
      if (fallback) {
        bgR[index] = fallback[0];
        bgG[index] = fallback[1];
        bgB[index] = fallback[2];
      }
    }
  }

  let bestRegion = regions[0]!;
  let bestDiff = Number.NEGATIVE_INFINITY;
  let bestContrast = Number.NEGATIVE_INFINITY;
  for (const region of regions) {
    const { diff, contrast } = scoreRegion(region, bgR, bgG, bgB, bgCount, tileSize);
    if (
      diff > bestDiff + 1e-6 ||
      (Math.abs(diff - bestDiff) <= 1e-6 && contrast > bestContrast)
    ) {
      bestRegion = region;
      bestDiff = diff;
      bestContrast = contrast;
    }
  }

  const data = Buffer.alloc(pixelCount * 4);
  for (let ly = 0; ly < tileSize; ly++) {
    for (let lx = 0; lx < tileSize; lx++) {
      const index = ly * tileSize + lx;
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = false;
      if (lx >= bestRegion.x0 && lx < bestRegion.x1 && ly >= bestRegion.y0 && ly < bestRegion.y1) {
        const frameX = bestRegion.frameX0 + lx;
        const frameY = bestRegion.frameY0 + ly;
        const offset = (frameY * bestRegion.frame.width + frameX) * 3;
        if (offset + 2 < bestRegion.frame.rgb.length) {
          r = bestRegion.frame.rgb[offset]!;
          g = bestRegion.frame.rgb[offset + 1]!;
          b = bestRegion.frame.rgb[offset + 2]!;
          covered = true;
        }
      }
      if (!covered) {
        const fallback = readCanvasPixel(stitch, cellX + lx, cellY + ly, useFilled);
        if (fallback) {
          r = fallback[0];
          g = fallback[1];
          b = fallback[2];
        }
      }
      const offset = index * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      if (covered && bgCount[index]! > 0) {
        const diff = Math.max(
          Math.abs(r - bgR[index]!),
          Math.abs(g - bgG[index]!),
          Math.abs(b - bgB[index]!),
        );
        if (diff > alphaThreshold) data[offset + 3] = 255;
      }
    }
  }

  const dilated = Buffer.from(data);
  const originalAlpha = new Uint8Array(pixelCount);
  for (let index = 0; index < pixelCount; index++) {
    originalAlpha[index] = data[index * 4 + 3]!;
  }
  for (let ly = 0; ly < tileSize; ly++) {
    for (let lx = 0; lx < tileSize; lx++) {
      const index = ly * tileSize + lx;
      if (originalAlpha[index]! !== 0) continue;
      let source = -1;
      for (let dy = -1; dy <= 1 && source < 0; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = lx + dx;
          const ny = ly + dy;
          if (nx < 0 || ny < 0 || nx >= tileSize || ny >= tileSize) continue;
          const neighbor = ny * tileSize + nx;
          if (originalAlpha[neighbor]! !== 0) {
            source = neighbor;
            break;
          }
        }
      }
      if (source >= 0) {
        const target = index * 4;
        const origin = source * 4;
        dilated[target] = data[origin]!;
        dilated[target + 1] = data[origin + 1]!;
        dilated[target + 2] = data[origin + 2]!;
        dilated[target + 3] = 255;
      }
    }
  }

  let opaque = 0;
  for (let index = 0; index < pixelCount; index++) {
    if (dilated[index * 4 + 3]! > 0) opaque++;
  }
  let warning: string | undefined;
  if (opaque < minAlphaPixels) {
    for (let index = 0; index < pixelCount; index++) dilated[index * 4 + 3] = 255;
    warning = `${id}: sprite alpha too sparse (${opaque} px); using opaque rectangle`;
  }

  const confidence = Math.max(
    0,
    Math.min(1, cluster.score / Math.max(1, varianceThreshold * 8)),
  );
  const record: CharacterRecord = {
    id,
    kind,
    pos: [cx, cy],
    atlasIndex: -1,
    rect: [0, 0, tileSize, tileSize],
    draw: [cellX, cellY],
    source: { kind: 'detected', frame: bestRegion.frameIndex, path: bestRegion.frame.path },
    confidence,
  };
  return {
    sprite: { record, rgba: { width: tileSize, height: tileSize, data: dilated } },
    warning,
  };
}

function readCellRgb(
  stitch: StitchResult,
  grid: GridSpec,
  tileSize: number,
  cx: number,
  cy: number,
  useFilled: boolean,
): Buffer {
  const cell = Buffer.alloc(tileSize * tileSize * 3);
  const startX = grid.origin[0] + cx * tileSize;
  const startY = grid.origin[1] + cy * tileSize;
  for (let y = 0; y < tileSize; y++) {
    const sourceY = startY + y;
    if (sourceY < 0 || sourceY >= stitch.height) continue;
    for (let x = 0; x < tileSize; x++) {
      const sourceX = startX + x;
      if (sourceX < 0 || sourceX >= stitch.width) continue;
      const pixel = sourceY * stitch.width + sourceX;
      if (useFilled && stitch.filled[pixel] === 0) continue;
      const source = pixel * 3;
      const target = (y * tileSize + x) * 3;
      cell[target] = stitch.rgb[source]!;
      cell[target + 1] = stitch.rgb[source + 1]!;
      cell[target + 2] = stitch.rgb[source + 2]!;
    }
  }
  return cell;
}

function averageCellDifference(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let index = 0; index < a.length; index += 3) {
    sum +=
      Math.abs(a[index]! - b[index]!) +
      Math.abs(a[index + 1]! - b[index + 1]!) +
      Math.abs(a[index + 2]! - b[index + 2]!);
  }
  return sum / Math.max(1, a.length / 3);
}

function extractSeedSprite(
  seed: CharacterSeed,
  stitch: StitchResult,
  grid: GridSpec,
  tileSize: number,
  alphaThreshold: number,
  minAlphaPixels: number,
  useFilled: boolean,
  sourcePath: string | undefined,
): SpriteResult {
  const [cx, cy] = seed.pos;
  if (
    !Number.isInteger(cx) ||
    !Number.isInteger(cy) ||
    cx < 0 ||
    cy < 0 ||
    cx >= grid.cols ||
    cy >= grid.rows
  ) {
    return { sprite: null, warning: `${seed.id}: seed position ${cx},${cy} is outside the grid` };
  }
  const cell = readCellRgb(stitch, grid, tileSize, cx, cy, useFilled);
  let reference: Buffer | undefined;
  let referenceScore = Number.POSITIVE_INFINITY;
  for (const [dx, dy] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    const nx = cx + dx;
    const ny = cy + dy;
    if (nx < 0 || ny < 0 || nx >= grid.cols || ny >= grid.rows) continue;
    const candidate = readCellRgb(stitch, grid, tileSize, nx, ny, useFilled);
    const score = averageCellDifference(cell, candidate);
    if (score < referenceScore) {
      referenceScore = score;
      reference = candidate;
    }
  }

  const pixelCount = tileSize * tileSize;
  const data = Buffer.alloc(pixelCount * 4);
  let alphaPixels = 0;
  for (let index = 0; index < pixelCount; index++) {
    const source = index * 3;
    const target = index * 4;
    const r = cell[source]!;
    const g = cell[source + 1]!;
    const b = cell[source + 2]!;
    data[target] = r;
    data[target + 1] = g;
    data[target + 2] = b;
    let alpha = 255;
    if (reference) {
      const difference = Math.max(
        Math.abs(r - reference[source]!),
        Math.abs(g - reference[source + 1]!),
        Math.abs(b - reference[source + 2]!),
      );
      alpha = difference > alphaThreshold ? 255 : 0;
    }
    data[target + 3] = alpha;
    if (alpha !== 0) alphaPixels++;
  }

  let warning: string | undefined;
  if (!reference || alphaPixels < minAlphaPixels) {
    for (let index = 0; index < pixelCount; index++) data[index * 4 + 3] = 255;
    warning = `${seed.id}: sprite alpha too sparse; using opaque rectangle`;
  } else {
    const originalAlpha = new Uint8Array(pixelCount);
    for (let index = 0; index < pixelCount; index++) originalAlpha[index] = data[index * 4 + 3]!;
    for (let ly = 0; ly < tileSize; ly++) {
      for (let lx = 0; lx < tileSize; lx++) {
        const index = ly * tileSize + lx;
        if (originalAlpha[index] !== 0) continue;
        let source = -1;
        for (let dy = -1; dy <= 1 && source < 0; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = lx + dx;
            const ny = ly + dy;
            if (nx < 0 || ny < 0 || nx >= tileSize || ny >= tileSize) continue;
            const neighbor = ny * tileSize + nx;
            if (originalAlpha[neighbor] !== 0) {
              source = neighbor;
              break;
            }
          }
        }
        if (source >= 0) {
          const target = index * 4;
          const origin = source * 4;
          data[target] = data[origin]!;
          data[target + 1] = data[origin + 1]!;
          data[target + 2] = data[origin + 2]!;
          data[target + 3] = 255;
        }
      }
    }
  }

  const record: CharacterRecord = {
    id: seed.id,
    kind: seed.kind,
    pos: [cx, cy],
    atlasIndex: -1,
    rect: [0, 0, tileSize, tileSize],
    draw: [grid.origin[0] + cx * tileSize, grid.origin[1] + cy * tileSize],
    source: {
      kind: 'seed',
      coords: seed.coords ?? 'tile',
      pixel: seed.pixel ?? [grid.origin[0] + cx * tileSize, grid.origin[1] + cy * tileSize],
      tile: [cx, cy],
      ...(sourcePath === undefined ? {} : { path: sourcePath }),
    },
    confidence: 0.9,
  };
  return {
    sprite: { record, rgba: { width: tileSize, height: tileSize, data } },
    ...(warning === undefined ? {} : { warning }),
  };
}

export class CharacterDetectionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CharacterDetectionError';
    this.code = code;
  }
}

export interface DetectCharactersResult {
  /** Static visual characters; NPCs only. */
  sprites: StaticCharacterSprite[];
  /** Player sprite routed to dyn; never part of visual.json/visual.png. */
  player: CharacterSprite | null;
  /** All dynamic cells, including the player, so terrain does not bake them in. */
  maskCells: Set<string>;
  warnings: string[];
}

export async function detectCharacters(
  stitch: StitchResult,
  grid: GridSpec,
  options: DetectCharactersOptions = {},
): Promise<DetectCharactersResult> {
  const tileSize = grid.tileSize;
  if (!Number.isInteger(tileSize) || tileSize <= 0) {
    throw new RangeError(`invalid tile size: ${tileSize}`);
  }
  const varianceThreshold = options.varianceThreshold ?? DEFAULT_VARIANCE_THRESHOLD;
  const minFrames = options.minFrames ?? DEFAULT_MIN_FRAMES;
  const alphaThreshold = options.alphaThreshold ?? DEFAULT_ALPHA_THRESHOLD;
  const maxCharacters = options.maxCharacters ?? DEFAULT_MAX_CHARACTERS;
  if (!Number.isFinite(varianceThreshold) || varianceThreshold < 0) {
    throw new RangeError(`invalid variance threshold: ${varianceThreshold}`);
  }
  if (!Number.isInteger(minFrames) || minFrames < 1) {
    throw new RangeError(`invalid minimum frame count: ${minFrames}`);
  }
  if (!Number.isFinite(alphaThreshold) || alphaThreshold < 0) {
    throw new RangeError(`invalid alpha threshold: ${alphaThreshold}`);
  }
  if (!Number.isInteger(maxCharacters) || maxCharacters < 0) {
    throw new RangeError(`invalid character limit: ${maxCharacters}`);
  }

  const warnings: string[] = [];
  const { cols, rows } = grid;
  const cellCount = cols * rows;
  const useFilled =
    stitch.filled.length === stitch.width * stitch.height &&
    stitch.filled.some((value) => value !== 0);
  const minAlphaPixels =
    options.minAlphaPixels ?? Math.max(8, Math.floor((tileSize * tileSize * 5) / 1000));

  if (options.seeds && options.seeds.length > 0) {
    const maskCells = new Set<string>();
    const sprites: StaticCharacterSprite[] = [];
    let player: CharacterSprite | null = null;
    const seeds = options.seeds.slice(0, maxCharacters);
    if (options.seeds.length > seeds.length) {
      warnings.push(
        `using ${seeds.length} of ${options.seeds.length} character seeds (maxCharacters=${maxCharacters})`,
      );
    }
    for (const seed of seeds) {
      if (seed.kind !== 'player' && seed.kind !== 'npc') {
        warnings.push(`${seed.id}: invalid character kind ${String(seed.kind)}`);
        continue;
      }
      const [cx, cy] = seed.pos;
      if (
        !Number.isInteger(cx) ||
        !Number.isInteger(cy) ||
        cx < 0 ||
        cy < 0 ||
        cx >= cols ||
        cy >= rows
      ) {
        warnings.push(`${seed.id}: seed position ${cx},${cy} is outside the grid`);
        continue;
      }
      maskCells.add(cellKey(cx, cy));
      if (cy > 0) maskCells.add(cellKey(cx, cy - 1));
      const result = extractSeedSprite(
        seed,
        stitch,
        grid,
        tileSize,
        alphaThreshold,
        minAlphaPixels,
        useFilled,
        options.sourcePath,
      );
      if (result.warning) warnings.push(result.warning);
      if (!result.sprite) continue;
      if (seed.kind === 'player') {
        if (player !== null) {
          throw new CharacterDetectionError(
            'ERR_MULTIPLE_PLAYERS',
            `multiple player seeds: ${player.record.id}, ${seed.id}`,
          );
        }
        player = result.sprite;
      } else {
        sprites.push(result.sprite as StaticCharacterSprite);
      }
    }
    return { sprites, player, maskCells, warnings };
  }

  let spawn: [number, number] | undefined;
  if (options.spawn) {
    const [spawnX, spawnY] = options.spawn;
    if (Number.isFinite(spawnX) && Number.isFinite(spawnY)) {
      spawn = [spawnX, spawnY];
    } else {
      warnings.push('invalid spawn coordinate; ignoring spawn');
    }
  }

  if (stitch.frames.length < 2) {
    warnings.push('at least two frames are required to detect characters');
    return { sprites: [], player: null, maskCells: new Set<string>(), warnings };
  }

  const coverage = buildCoverage(stitch, grid, tileSize, warnings);
  const computedStride = Math.max(1, Math.min(4, Math.floor(tileSize / 8)));
  const stride =
    options.sampleStride !== undefined
      ? Math.max(1, Math.floor(options.sampleStride))
      : computedStride;
  const scores = new Float32Array(cellCount);
  const dynamic = new Uint8Array(cellCount);
  for (let index = 0; index < cellCount; index++) {
    const measurement = measureCellDynamics(coverage[index]!, tileSize, stride);
    scores[index] = measurement.score;
    if (measurement.score > varianceThreshold && measurement.frames >= minFrames) {
      dynamic[index] = 1;
    }
  }

  const maskCells = new Set<string>();
  for (let index = 0; index < cellCount; index++) {
    if (dynamic[index] !== 0) maskCells.add(cellKey(index % cols, Math.floor(index / cols)));
  }

  const clusters = clusterDynamic(dynamic, scores, cols, rows);
  if (clusters.length === 0) {
    warnings.push('no dynamic characters detected');
    return { sprites: [], player: null, maskCells, warnings };
  }

  const sorted = [...clusters].sort(compareByScore);
  const kept = sorted.slice(0, maxCharacters);
  if (clusters.length > kept.length) {
    warnings.push(
      `detected ${clusters.length} dynamic regions; keeping ${kept.length} (maxCharacters=${maxCharacters})`,
    );
  }
  if (kept.length === 0) {
    warnings.push('no characters kept because maxCharacters is 0');
    return { sprites: [], player: null, maskCells, warnings };
  }

  let playerCluster: Cluster;
  if (spawn) {
    playerCluster = kept[0]!;
    let bestDistance = clusterDistance(playerCluster, spawn);
    for (let index = 1; index < kept.length; index++) {
      const cluster = kept[index]!;
      const distance = clusterDistance(cluster, spawn);
      if (distance < bestDistance) {
        bestDistance = distance;
        playerCluster = cluster;
      }
    }
  } else {
    playerCluster = [...kept].sort(compareByPosition)[0]!;
  }
  const rest = kept.filter((cluster) => cluster !== playerCluster).sort(compareByPosition);
  const ordered = [playerCluster, ...rest];

  const sprites: StaticCharacterSprite[] = [];
  let player: CharacterSprite | null = null;
  for (let index = 0; index < ordered.length; index++) {
    const cluster = ordered[index]!;
    const id = `C${index + 1}`;
    const kind: 'player' | 'npc' = index === 0 ? 'player' : 'npc';
    const result = extractSprite(
      cluster,
      id,
      kind,
      coverage[cluster.position.index]!,
      stitch,
      grid,
      tileSize,
      alphaThreshold,
      minAlphaPixels,
      varianceThreshold,
      useFilled,
    );
    if (result.warning) warnings.push(result.warning);
    if (!result.sprite) continue;
    if (kind === 'player') player = result.sprite;
    else sprites.push(result.sprite as StaticCharacterSprite);
  }

  return { sprites, player, maskCells, warnings };
}
