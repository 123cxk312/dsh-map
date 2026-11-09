import { performance } from 'node:perf_hooks';
import type { AccessContext, SafeFs } from '../security/index.ts';
import { ImageError } from './errors.ts';
import { loadRgb, toGray } from './io.ts';
import type { GridSpec, Placement, StitchFrame, StitchResult } from './types.ts';

export interface ImageReadOptions {
  safeFs?: SafeFs;
  context?: AccessContext;
  maxPixels?: number;
  allowUnsafeFallback?: boolean;
}

export interface StitchOptions extends ImageReadOptions {
  maxShift?: number;
  sample?: number;
  signal?: AbortSignal;
}

interface Link {
  i: number;
  j: number;
  dx: number;
  dy: number;
  score: number;
}

interface Alignment {
  dx: number;
  dy: number;
  score: number;
}

interface Phase {
  phase: number;
  energy: number;
}

const DEFAULT_MAX_SHIFT = 960;
const COARSE_STEP = 64;
const LINK_THRESHOLD = 100;
const REFINE_THRESHOLD = 14;
const REFINE_SAMPLE = 4;
const CROP = 5;
const BLACK_SKIP = 8;
const DARK = 12;

export class StitchError extends ImageError {
  constructor(message: string) {
    super('IMAGE_STITCH_FAILED', message);
    this.name = 'StitchError';
  }
}

function ensureNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('stitch aborted');
  }
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function loadFrame(path: string, options: ImageReadOptions = {}): Promise<StitchFrame> {
  const rgb = await loadRgb(path, options);
  return {
    path,
    width: rgb.width,
    height: rgb.height,
    rgb: rgb.data,
    gray: toGray(rgb),
  };
}

function score2d(a: StitchFrame, b: StitchFrame, dx: number, dy: number, sample: number): number {
  const x0 = Math.max(0, -dx);
  const x1 = Math.min(b.width, a.width - dx);
  const y0 = Math.max(0, -dy);
  const y1 = Math.min(b.height, a.height - dy);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 300 || h < 300) return Number.POSITIVE_INFINITY;

  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y += sample) {
    const rowA = (y + dy) * a.width + dx;
    const rowB = y * b.width;
    for (let x = x0; x < x1; x += sample) {
      const ga = a.gray[rowA + x]!;
      const gb = b.gray[rowB + x]!;
      if (ga < DARK && gb < DARK) continue;
      sum += Math.abs(ga - gb);
      n++;
    }
  }
  if (n < 1500) return Number.POSITIVE_INFINITY;

  const overlap = (w * h) / (Math.min(a.width, b.width) * Math.min(a.height, b.height));
  return sum / n + (1 - overlap) * 6;
}

function alignPair(
  a: StitchFrame,
  b: StitchFrame,
  maxShift: number,
  sample: number,
  signal: AbortSignal | undefined,
): Alignment | null {
  let best: Alignment = { dx: 0, dy: 0, score: Number.POSITIVE_INFINITY };
  for (let dy = -maxShift; dy <= maxShift; dy += COARSE_STEP) {
    ensureNotAborted(signal);
    for (let dx = -maxShift; dx <= maxShift; dx += COARSE_STEP) {
      const score = score2d(a, b, dx, dy, sample);
      if (score < best.score) best = { dx, dy, score };
    }
  }
  if (best.score >= LINK_THRESHOLD) return null;

  for (const step of [16, 4, 1]) {
    const centerX = best.dx;
    const centerY = best.dy;
    for (let dy = centerY - 2 * step; dy <= centerY + 2 * step; dy += step) {
      ensureNotAborted(signal);
      for (let dx = centerX - 2 * step; dx <= centerX + 2 * step; dx += step) {
        const score = score2d(a, b, dx, dy, REFINE_SAMPLE);
        if (score < best.score) best = { dx, dy, score };
      }
    }
  }
  return best.score < REFINE_THRESHOLD ? best : null;
}

export interface PixelBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ContentBoundsOptions {
  threshold?: number;
  minPixels?: number;
}

export function contentBounds(
  stitch: StitchResult,
  options: ContentBoundsOptions = {},
): PixelBounds | null {
  const threshold = options.threshold ?? 24;
  const minPixels = Math.max(1, Math.floor(options.minPixels ?? 2));
  const useFilled = stitch.filled.length === stitch.width * stitch.height;
  const colCounts = new Uint32Array(stitch.width);
  const rowCounts = new Uint32Array(stitch.height);
  for (let y = 0; y < stitch.height; y++) {
    for (let x = 0; x < stitch.width; x++) {
      const pixel = y * stitch.width + x;
      if (useFilled && stitch.filled[pixel] === 0) continue;
      const offset = pixel * 3;
      const max = Math.max(
        stitch.rgb[offset]!,
        stitch.rgb[offset + 1]!,
        stitch.rgb[offset + 2]!,
      );
      if (max <= threshold) continue;
      colCounts[x] = colCounts[x]! + 1;
      rowCounts[y] = rowCounts[y]! + 1;
    }
  }
  let x0 = -1;
  let x1 = -1;
  let y0 = -1;
  let y1 = -1;
  for (let x = 0; x < stitch.width; x++) {
    if (colCounts[x]! >= minPixels) {
      if (x0 < 0) x0 = x;
      x1 = x;
    }
  }
  for (let y = 0; y < stitch.height; y++) {
    if (rowCounts[y]! >= minPixels) {
      if (y0 < 0) y0 = y;
      y1 = y;
    }
  }
  if (x0 < 0 || y0 < 0) return null;
  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

export function cropStitch(stitch: StitchResult, bounds: PixelBounds): StitchResult {
  const { x, y, width, height } = bounds;
  if (width <= 0 || height <= 0) throw new Error(`invalid crop ${width}x${height}`);
  const rgb = Buffer.alloc(width * height * 3);
  const filled = new Uint8Array(width * height);
  let filledPixels = 0;
  const useFilled = stitch.filled.length === stitch.width * stitch.height;
  for (let row = 0; row < height; row++) {
    const sourceY = y + row;
    if (sourceY < 0 || sourceY >= stitch.height) continue;
    for (let col = 0; col < width; col++) {
      const sourceX = x + col;
      if (sourceX < 0 || sourceX >= stitch.width) continue;
      const sourcePixel = sourceY * stitch.width + sourceX;
      const targetPixel = row * width + col;
      if (useFilled && stitch.filled[sourcePixel] === 0) continue;
      const source = sourcePixel * 3;
      const target = targetPixel * 3;
      rgb[target] = stitch.rgb[source]!;
      rgb[target + 1] = stitch.rgb[source + 1]!;
      rgb[target + 2] = stitch.rgb[source + 2]!;
      filled[targetPixel] = 1;
      filledPixels++;
    }
  }
  return {
    ...stitch,
    width,
    height,
    rgb,
    filled,
    placements: stitch.placements.map((placement) => ({
      ...placement,
      x: placement.x - x,
      y: placement.y - y,
    })),
    coverage: filledPixels / (width * height),
  };
}

export async function stitchScreenshots(
  paths: string[],
  options: StitchOptions = {},
): Promise<StitchResult> {
  if (paths.length === 0) throw new StitchError('no screenshots to stitch');

  const signal = options.signal;
  ensureNotAborted(signal);
  const maxShift = Math.max(0, Math.floor(options.maxShift ?? DEFAULT_MAX_SHIFT));
  const sample = Math.max(1, Math.floor(options.sample ?? 12));
  const timings: Record<string, number> = {};
  const totalStart = performance.now();

  const loadStart = performance.now();
  const frames: StitchFrame[] = [];
  for (const path of paths) {
    ensureNotAborted(signal);
    frames.push(
      await loadFrame(path, {
        ...(options.safeFs === undefined ? {} : { safeFs: options.safeFs }),
        ...(options.context === undefined ? {} : { context: options.context }),
        ...(options.maxPixels === undefined ? {} : { maxPixels: options.maxPixels }),
        ...(options.allowUnsafeFallback === undefined
          ? {}
          : { allowUnsafeFallback: options.allowUnsafeFallback }),
      }),
    );
  }
  timings.load = roundMs(performance.now() - loadStart);

  const alignStart = performance.now();
  const links: Link[] = [];
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) {
      ensureNotAborted(signal);
      const match = alignPair(frames[i]!, frames[j]!, maxShift, sample, signal);
      if (match !== null) links.push({ i, j, ...match });
    }
  }
  links.sort((a, b) => a.score - b.score);

  const placements: Array<Placement | null> = new Array(frames.length).fill(null);
  placements[0] = { index: 0, x: 0, y: 0 };
  const adjacency = frames.map(() => [] as Array<{ to: number; dx: number; dy: number }>);
  for (const link of links) {
    adjacency[link.i]!.push({ to: link.j, dx: link.dx, dy: link.dy });
    adjacency[link.j]!.push({ to: link.i, dx: -link.dx, dy: -link.dy });
  }
  const queue: number[] = [0];
  for (let head = 0; head < queue.length; head++) {
    const from = placements[queue[head]!]!;
    for (const edge of adjacency[queue[head]!]!) {
      if (placements[edge.to] !== null) continue;
      placements[edge.to] = { index: edge.to, x: from.x + edge.dx, y: from.y + edge.dy };
      queue.push(edge.to);
    }
  }
  timings.align = roundMs(performance.now() - alignStart);

  const missing = placements.flatMap((placement, index) => (placement === null ? [index] : []));
  if (missing.length > 0) {
    throw new StitchError(
      `${missing.length} of ${frames.length} screenshots could not be placed ` +
        `(frames ${missing.join(', ')}); no pair reached a refined score below ${REFINE_THRESHOLD}`,
    );
  }
  const placed = placements as Placement[];

  const compositeStart = performance.now();
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const placement of placed) {
    const frame = frames[placement.index]!;
    minX = Math.min(minX, placement.x);
    minY = Math.min(minY, placement.y);
    maxX = Math.max(maxX, placement.x + frame.width);
    maxY = Math.max(maxY, placement.y + frame.height);
  }
  const width = maxX - minX;
  const height = maxY - minY;

  const rgb = Buffer.alloc(width * height * 3);
  const filled = new Uint8Array(width * height);
  let filledPixels = 0;
  for (const placement of placed) {
    const frame = frames[placement.index]!;
    const offsetX = placement.x - minX;
    const offsetY = placement.y - minY;
    for (let y = CROP; y < frame.height - CROP; y++) {
      for (let x = CROP; x < frame.width - CROP; x++) {
        const index = (y + offsetY) * width + (x + offsetX);
        const gray = frame.gray[y * frame.width + x]!;
        if (filled[index] === 1 && gray < BLACK_SKIP) continue;
        const source = (y * frame.width + x) * 3;
        const target = index * 3;
        rgb[target] = frame.rgb[source]!;
        rgb[target + 1] = frame.rgb[source + 1]!;
        rgb[target + 2] = frame.rgb[source + 2]!;
        if (filled[index] === 0) {
          filled[index] = 1;
          filledPixels++;
        }
      }
    }
  }
  const coverage = filledPixels / (width * height);
  timings.composite = roundMs(performance.now() - compositeStart);
  timings.total = roundMs(performance.now() - totalStart);

  return { width, height, rgb, filled, frames, placements: placed, coverage, timings };
}

function bestPhase(edge: Float64Array, tileSize: number): Phase {
  let phase = 0;
  let energy = -1;
  for (let candidate = 0; candidate < tileSize; candidate++) {
    let sum = 0;
    for (let index = candidate; index < edge.length; index += tileSize) sum += edge[index]!;
    if (sum > energy) {
      energy = sum;
      phase = candidate;
    }
  }
  return { phase, energy: Math.max(0, energy) };
}

export function detectGrid(
  image: { width: number; height: number; gray: Uint8Array },
  tileSize: number | 'auto' = 'auto',
): GridSpec {
  const { width, height, gray } = image;
  if (width <= 0 || height <= 0) throw new Error('detectGrid requires a non-empty image');
  if (gray.length < width * height) throw new Error('detectGrid gray buffer is smaller than the image');

  const colEdge = new Float64Array(width);
  const rowEdge = new Float64Array(height);
  for (let y = 1; y < height; y++) {
    for (let x = 1; x < width; x++) {
      const index = y * width + x;
      colEdge[x] = colEdge[x]! + Math.abs(gray[index]! - gray[index - 1]!);
      rowEdge[y] = rowEdge[y]! + Math.abs(gray[index]! - gray[index - width]!);
    }
  }

  const candidates =
    tileSize === 'auto' ? [64, 48, 32] : [Math.max(1, Math.floor(tileSize))];
  let chosen: { tileSize: number; x: Phase; y: Phase; score: number } | null = null;
  for (const candidate of candidates) {
    const x = bestPhase(colEdge, candidate);
    const y = bestPhase(rowEdge, candidate);
    const xLines = Math.max(1, Math.ceil(colEdge.length / candidate));
    const yLines = Math.max(1, Math.ceil(rowEdge.length / candidate));
    const score = x.energy / xLines + y.energy / yLines;
    if (chosen === null || score > chosen.score + 1e-6) {
      chosen = { tileSize: candidate, x, y, score };
    }
  }
  const grid = chosen!;
  const origin: [number, number] = [grid.x.phase, grid.y.phase];
  return {
    tileSize: grid.tileSize,
    origin,
    cols: Math.max(0, Math.floor((width - origin[0]) / grid.tileSize)),
    rows: Math.max(0, Math.floor((height - origin[1]) / grid.tileSize)),
    canvas: [width, height],
  };
}

export async function stitchFromImage(
  path: string,
  options: ImageReadOptions = {},
): Promise<StitchResult> {
  const started = performance.now();
  const rgb = await loadRgb(path, options);
  const loaded = roundMs(performance.now() - started);
  return {
    width: rgb.width,
    height: rgb.height,
    rgb: rgb.data,
    filled: new Uint8Array(rgb.width * rgb.height).fill(1),
    frames: [],
    placements: [],
    coverage: 1,
    timings: { load: loaded },
  };
}
