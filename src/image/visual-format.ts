import { createHash } from 'node:crypto';
import type {
  AtlasEntry,
  GridSpec,
  RgbaImage,
  RawVisualBinary,
  StaticCharacterRecord,
  StaticCharacterSprite,
  TerrainModel,
} from './types.ts';

export const VISUAL_MAGIC = 'DSHV';
export const VISUAL_VERSION = 1;
export const VISUAL_HEADER_SIZE = 64;
const ATLAS_COLUMNS = 16;
const EMPTY_TILE = 0xffff;

export interface VisualBinaryInput {
  grid: GridSpec;
  terrain: Uint16Array;
  terrainCount: number;
  characters: readonly StaticCharacterRecord[];
}

function atlasRect(
  index: number,
  columns: number,
  tileWidth: number,
  tileHeight: number,
): [number, number, number, number] {
  const col = index % columns;
  const row = Math.floor(index / columns);
  return [col * tileWidth, row * tileHeight, tileWidth, tileHeight];
}

function copyRect(
  source: RgbaImage,
  sourceRect: [number, number, number, number],
  target: Buffer,
  targetWidth: number,
  targetRect: [number, number, number, number],
  maxWidth: number,
  maxHeight: number,
  forceOpaque: boolean,
): void {
  const [sourceX, sourceY, sourceWidth, sourceHeight] = sourceRect;
  const [targetX, targetY] = targetRect;
  const copyWidth = Math.max(0, Math.min(sourceWidth, maxWidth, source.width - sourceX));
  const copyHeight = Math.max(0, Math.min(sourceHeight, maxHeight, source.height - sourceY));
  for (let y = 0; y < copyHeight; y++) {
    for (let x = 0; x < copyWidth; x++) {
      const sourceOffset = ((sourceY + y) * source.width + (sourceX + x)) * 4;
      const targetOffset = ((targetY + y) * targetWidth + (targetX + x)) * 4;
      target[targetOffset] = source.data[sourceOffset]!;
      target[targetOffset + 1] = source.data[sourceOffset + 1]!;
      target[targetOffset + 2] = source.data[sourceOffset + 2]!;
      target[targetOffset + 3] = forceOpaque ? 255 : source.data[sourceOffset + 3]!;
    }
  }
}

export function buildVisualAtlas(
  terrain: Pick<TerrainModel, 'grid' | 'entries' | 'atlas'>,
  sprites: readonly StaticCharacterSprite[],
): { atlas: RgbaImage; entries: AtlasEntry[]; characters: StaticCharacterRecord[] } {
  const tileWidth = terrain.grid.tileSize;
  const tileHeight = terrain.grid.tileSize;
  if (!Number.isInteger(tileWidth) || tileWidth <= 0) {
    throw new RangeError(`invalid tile size: ${tileWidth}`);
  }
  const terrainCount = terrain.entries.length;
  const byIndex = new Array<AtlasEntry | undefined>(terrainCount);
  for (const entry of terrain.entries) {
    if (!Number.isInteger(entry.index) || entry.index < 0 || entry.index >= terrainCount) {
      throw new RangeError(`terrain atlas entry index out of range: ${entry.index}`);
    }
    if (byIndex[entry.index] !== undefined) {
      throw new Error(`duplicate terrain atlas entry index: ${entry.index}`);
    }
    byIndex[entry.index] = entry;
  }
  for (let index = 0; index < terrainCount; index++) {
    if (!byIndex[index]) throw new Error(`missing terrain atlas entry index: ${index}`);
  }

  const total = terrainCount + sprites.length;
  const columns = total === 0 ? 1 : ATLAS_COLUMNS;
  const rows = Math.max(1, Math.ceil(total / columns));
  const width = columns * tileWidth;
  const height = rows * tileHeight;
  const data = Buffer.alloc(width * height * 4);
  const entries: AtlasEntry[] = [];

  for (let index = 0; index < terrainCount; index++) {
    const entry = byIndex[index]!;
    const rect = atlasRect(index, columns, tileWidth, tileHeight);
    entries.push({ index, kind: 'terrain', rect, hash: entry.hash });
    copyRect(
      terrain.atlas,
      entry.rect,
      data,
      width,
      rect,
      tileWidth,
      tileHeight,
      true,
    );
  }

  const characters: StaticCharacterRecord[] = [];
  for (let index = 0; index < sprites.length; index++) {
    const sprite = sprites[index]!;
    const atlasIndex = terrainCount + index;
    const rect = atlasRect(atlasIndex, columns, tileWidth, tileHeight);
    entries.push({
      index: atlasIndex,
      kind: 'character',
      rect,
      hash: createHash('sha256').update(sprite.rgba.data).digest('hex'),
      characterId: sprite.record.id,
    });
    copyRect(
      sprite.rgba,
      [0, 0, sprite.rgba.width, sprite.rgba.height],
      data,
      width,
      rect,
      tileWidth,
      tileHeight,
      false,
    );
    sprite.record.atlasIndex = atlasIndex;
    sprite.record.rect = rect;
    characters.push(sprite.record);
  }

  return { atlas: { width, height, data }, entries, characters };
}

export function encodeVisualBinary(input: VisualBinaryInput): Buffer {
  const { grid, terrain, terrainCount, characters } = input;
  const { tileSize, cols, rows } = grid;
  if (!Number.isInteger(tileSize) || tileSize <= 0 || tileSize > 0xffff) {
    throw new RangeError(`invalid tile size: ${tileSize}`);
  }
  if (!Number.isInteger(cols) || cols < 0 || cols > 0xffff) {
    throw new RangeError(`invalid column count: ${cols}`);
  }
  if (!Number.isInteger(rows) || rows < 0 || rows > 0xffff) {
    throw new RangeError(`invalid row count: ${rows}`);
  }
  if (!Number.isInteger(terrainCount) || terrainCount < 0 || terrainCount > 0xffffffff) {
    throw new RangeError(`invalid terrain tile count: ${terrainCount}`);
  }
  const cellCount = cols * rows;
  if (terrain.length !== cellCount) {
    throw new RangeError(`terrain length ${terrain.length} does not match ${cols}x${rows}`);
  }
  const [originX, originY] = grid.origin;
  const [canvasWidth, canvasHeight] = grid.canvas;
  for (const value of [originX, originY, canvasWidth, canvasHeight]) {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
      throw new RangeError(`invalid grid coordinate: ${value}`);
    }
  }

  const terrainOffset = VISUAL_HEADER_SIZE;
  const characterOffset = terrainOffset + cellCount * 2;
  const buffer = Buffer.alloc(characterOffset + characters.length * 8);
  buffer.write(VISUAL_MAGIC, 0, 4, 'latin1');
  buffer.writeUInt16LE(VISUAL_VERSION, 4);
  buffer.writeUInt16LE(VISUAL_HEADER_SIZE, 6);
  buffer.writeUInt16LE(tileSize, 8);
  buffer.writeUInt16LE(cols, 10);
  buffer.writeUInt16LE(rows, 12);
  buffer.writeUInt16LE(0, 14);
  buffer.writeInt32LE(originX, 16);
  buffer.writeInt32LE(originY, 20);
  buffer.writeInt32LE(canvasWidth, 24);
  buffer.writeInt32LE(canvasHeight, 28);
  buffer.writeUInt32LE(terrainCount, 32);
  buffer.writeUInt32LE(characters.length, 36);
  buffer.writeUInt32LE(terrainOffset, 40);
  buffer.writeUInt32LE(characterOffset, 44);

  for (let index = 0; index < cellCount; index++) {
    const value = terrain[index]!;
    if (value !== EMPTY_TILE && value >= terrainCount) {
      throw new RangeError(`terrain cell ${index} references atlas tile ${value}`);
    }
    buffer.writeUInt16LE(value, terrainOffset + index * 2);
  }

  for (let index = 0; index < characters.length; index++) {
    const record = characters[index]!;
    const [x, y] = record.pos;
    const atlasIndex = record.atlasIndex;
    if (!Number.isInteger(x) || x < 0 || x > 0xffff) {
      throw new RangeError(`invalid character x coordinate: ${x}`);
    }
    if (!Number.isInteger(y) || y < 0 || y > 0xffff) {
      throw new RangeError(`invalid character y coordinate: ${y}`);
    }
    if (!Number.isInteger(atlasIndex) || atlasIndex < 0 || atlasIndex > 0xffff) {
      throw new RangeError(`invalid character atlas index: ${atlasIndex}`);
    }
    if (record.kind !== 'npc') {
      throw new RangeError(`static visual character ${record.id} must be an npc`);
    }
    let flags = 2;
    const offset = characterOffset + index * 8;
    buffer.writeUInt16LE(x, offset);
    buffer.writeUInt16LE(y, offset + 2);
    buffer.writeUInt16LE(atlasIndex, offset + 4);
    buffer.writeUInt16LE(flags, offset + 6);
  }

  return buffer;
}

export function decodeVisualBinary(buffer: Buffer): RawVisualBinary {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('visual binary must be a Buffer');
  if (buffer.length < VISUAL_HEADER_SIZE) {
    throw new RangeError(`visual binary too short: ${buffer.length} bytes`);
  }
  if (buffer.toString('latin1', 0, 4) !== VISUAL_MAGIC) {
    throw new Error('invalid visual binary magic');
  }
  const version = buffer.readUInt16LE(4);
  if (version !== VISUAL_VERSION) {
    throw new Error(`unsupported visual binary version: ${version}`);
  }
  const headerSize = buffer.readUInt16LE(6);
  if (headerSize < VISUAL_HEADER_SIZE || headerSize > buffer.length) {
    throw new RangeError(`invalid visual binary header size: ${headerSize}`);
  }
  const tileSize = buffer.readUInt16LE(8);
  if (tileSize === 0) throw new RangeError('visual binary tile size must be positive');
  const cols = buffer.readUInt16LE(10);
  const rows = buffer.readUInt16LE(12);
  const origin: [number, number] = [buffer.readInt32LE(16), buffer.readInt32LE(20)];
  const canvas: [number, number] = [buffer.readInt32LE(24), buffer.readInt32LE(28)];
  const terrainCount = buffer.readUInt32LE(32);
  const characterCount = buffer.readUInt32LE(36);
  const terrainOffset = buffer.readUInt32LE(40);
  const characterOffset = buffer.readUInt32LE(44);

  if (terrainOffset < headerSize) {
    throw new RangeError(`visual binary terrain offset ${terrainOffset} overlaps the header`);
  }
  const cellCount = cols * rows;
  const terrainEnd = terrainOffset + cellCount * 2;
  if (terrainEnd > buffer.length) {
    throw new RangeError('visual binary terrain section is truncated');
  }
  if (characterOffset < terrainEnd) {
    throw new RangeError('visual binary character offset overlaps the terrain section');
  }
  const characterEnd = characterOffset + characterCount * 8;
  if (characterEnd > buffer.length) {
    throw new RangeError('visual binary character section is truncated');
  }

  const terrain = new Uint16Array(cellCount);
  for (let index = 0; index < cellCount; index++) {
    const value = buffer.readUInt16LE(terrainOffset + index * 2);
    if (value !== EMPTY_TILE && value >= terrainCount) {
      throw new RangeError(`visual binary cell ${index} references atlas tile ${value}`);
    }
    terrain[index] = value;
  }

  const characters: RawVisualBinary['characters'] = [];
  for (let index = 0; index < characterCount; index++) {
    const offset = characterOffset + index * 8;
    characters.push({
      x: buffer.readUInt16LE(offset),
      y: buffer.readUInt16LE(offset + 2),
      atlasIndex: buffer.readUInt16LE(offset + 4),
      flags: buffer.readUInt16LE(offset + 6),
    });
  }

  return {
    version,
    tileSize,
    cols,
    rows,
    origin,
    canvas,
    terrainCount,
    terrain,
    characters,
  };
}
