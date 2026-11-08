import { encodePng } from './io.ts';
import type { AtlasEntry, RgbaImage, VisualManifest } from './types.ts';

export interface RenderCharacter {
  x: number;
  y: number;
  atlasIndex: number;
  flags: number;
}

export interface RenderMapInput {
  manifest: VisualManifest;
  atlas: RgbaImage;
  terrain: Uint16Array;
  characters: RenderCharacter[];
}

export interface RenderMapOptions {
  characters: boolean;
  background?: [number, number, number];
}

const EMPTY_TILE = 0xffff;

export async function renderMapImage(
  input: RenderMapInput,
  options: RenderMapOptions,
): Promise<Buffer> {
  const { manifest, atlas, terrain, characters } = input;
  const [width, height] = manifest.canvas;
  if (width <= 0 || height <= 0) {
    throw new Error(`invalid canvas size ${width}x${height}`);
  }
  if (atlas.data.length < atlas.width * atlas.height * 4) {
    throw new Error(`atlas data is shorter than ${atlas.width}x${atlas.height} RGBA`);
  }
  const [cols, rows] = manifest.grid;
  if (terrain.length < cols * rows) {
    throw new Error(`terrain layer has ${terrain.length} tiles, expected ${cols * rows}`);
  }

  const background = options.background ?? [0, 0, 0];
  const canvas = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0; i < canvas.length; i += 3) {
    canvas[i] = background[0];
    canvas[i + 1] = background[1];
    canvas[i + 2] = background[2];
  }

  const terrainEntries = new Map<number, AtlasEntry>();
  const characterEntries = new Map<number, AtlasEntry>();
  for (const entry of manifest.atlas.entries) {
    if (entry.kind === 'terrain') terrainEntries.set(entry.index, entry);
    else characterEntries.set(entry.index, entry);
  }

  const [originX, originY] = manifest.origin;
  const tileSize = manifest.tileSize;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const index = terrain[y * cols + x]!;
      if (index === EMPTY_TILE) continue;
      const entry = terrainEntries.get(index);
      if (!entry) continue;
      blit(canvas, width, height, atlas, entry.rect, originX + x * tileSize, originY + y * tileSize);
    }
  }

  if (options.characters) {
    for (const record of characters) {
      const entry = characterEntries.get(record.atlasIndex);
      if (!entry) continue;
      blit(
        canvas,
        width,
        height,
        atlas,
        entry.rect,
        originX + record.x * tileSize,
        originY + record.y * tileSize,
      );
    }
  }

  return encodePng(canvas, width, height, 3);
}

function blit(
  canvas: Buffer,
  canvasWidth: number,
  canvasHeight: number,
  atlas: RgbaImage,
  rect: [number, number, number, number],
  destX: number,
  destY: number,
): void {
  const [sourceX, sourceY, sourceWidth, sourceHeight] = rect;
  if (sourceWidth <= 0 || sourceHeight <= 0) return;

  const startX = Math.max(destX, 0);
  const endX = Math.min(destX + sourceWidth, canvasWidth);
  const startY = Math.max(destY, 0);
  const endY = Math.min(destY + sourceHeight, canvasHeight);
  if (startX >= endX || startY >= endY) return;

  for (let y = startY; y < endY; y++) {
    const atlasY = sourceY + (y - destY);
    if (atlasY < 0 || atlasY >= atlas.height) continue;
    for (let x = startX; x < endX; x++) {
      const atlasX = sourceX + (x - destX);
      if (atlasX < 0 || atlasX >= atlas.width) continue;
      const source = (atlasY * atlas.width + atlasX) * 4;
      const alpha = atlas.data[source + 3]!;
      if (alpha === 0) continue;
      const dest = (y * canvasWidth + x) * 3;
      if (alpha === 255) {
        canvas[dest] = atlas.data[source]!;
        canvas[dest + 1] = atlas.data[source + 1]!;
        canvas[dest + 2] = atlas.data[source + 2]!;
        continue;
      }
      const inverse = 255 - alpha;
      canvas[dest] =
        ((atlas.data[source]! * alpha + canvas[dest]! * inverse + 127) / 255) | 0;
      canvas[dest + 1] =
        ((atlas.data[source + 1]! * alpha + canvas[dest + 1]! * inverse + 127) / 255) | 0;
      canvas[dest + 2] =
        ((atlas.data[source + 2]! * alpha + canvas[dest + 2]! * inverse + 127) / 255) | 0;
    }
  }
}
