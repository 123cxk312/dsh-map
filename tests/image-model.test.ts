import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTerrainModel } from '../src/image/tile-model.ts';
import { detectCharacters } from '../src/image/characters.ts';
import {
  buildVisualAtlas,
  decodeVisualBinary,
  encodeVisualBinary,
} from '../src/image/visual-format.ts';
import type {
  CharacterRecord,
  GridSpec,
  StitchFrame,
  StitchResult,
} from '../src/image/types.ts';

const TILE = 16;
const EMPTY = 0xffff;
const FLOOR = [120, 150, 40] as const;
const FLOOR_DETAIL = [160, 190, 70] as const;
const WALL = [40, 60, 140] as const;
const WALL_DETAIL = [60, 90, 160] as const;
const RED = [255, 40, 40] as const;

function fillRect(
  buffer: Buffer,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: readonly [number, number, number],
): void {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const offset = (y * width + x) * 3;
      buffer[offset] = color[0];
      buffer[offset + 1] = color[1];
      buffer[offset + 2] = color[2];
    }
  }
}

function fillCellPattern(
  buffer: Buffer,
  width: number,
  cellX: number,
  cellY: number,
  base: readonly [number, number, number],
  detail: readonly [number, number, number],
): void {
  fillRect(buffer, width, cellX, cellY, cellX + TILE, cellY + TILE, base);
  fillRect(buffer, width, cellX, cellY, cellX + 4, cellY + 4, detail);
}

function makeGrid(cols: number, rows: number): GridSpec {
  return {
    tileSize: TILE,
    origin: [0, 0],
    cols,
    rows,
    canvas: [cols * TILE, rows * TILE],
  };
}

function makeFrame(path: string, width: number, height: number, rgb: Buffer): StitchFrame {
  const gray = new Uint8Array(width * height);
  for (let index = 0, offset = 0; index < gray.length; index++, offset += 3) {
    gray[index] = (rgb[offset]! * 77 + rgb[offset + 1]! * 150 + rgb[offset + 2]! * 29) >> 8;
  }
  return { path, width, height, rgb, gray };
}

function makeStitch(
  width: number,
  height: number,
  rgb: Buffer,
  frames: StitchFrame[] = [],
  placements: Array<{ index: number; x: number; y: number }> = [],
): StitchResult {
  return {
    width,
    height,
    rgb,
    filled: new Uint8Array(width * height).fill(1),
    frames,
    placements,
    coverage: 1,
    timings: {},
  };
}

function terrainScene(): { stitch: StitchResult; grid: GridSpec } {
  const cols = 4;
  const rows = 3;
  const grid = makeGrid(cols, rows);
  const width = cols * TILE;
  const height = rows * TILE;
  const rgb = Buffer.alloc(width * height * 3);
  const layout: Array<'A' | 'B' | 'V'> = [
    'A', 'A', 'B', 'B',
    'A', 'A', 'B', 'V',
    'V', 'V', 'V', 'V',
  ];
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const kind = layout[cy * cols + cx]!;
      if (kind === 'A') {
        fillCellPattern(rgb, width, cx * TILE, cy * TILE, FLOOR, FLOOR_DETAIL);
      } else if (kind === 'B') {
        fillCellPattern(rgb, width, cx * TILE, cy * TILE, WALL, WALL_DETAIL);
      }
    }
  }
  return { stitch: makeStitch(width, height, rgb), grid };
}

function characterScene(): { stitch: StitchResult; grid: GridSpec } {
  const cols = 4;
  const rows = 3;
  const grid = makeGrid(cols, rows);
  const width = cols * TILE;
  const height = rows * TILE;
  const background = Buffer.alloc(width * height * 3);
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      fillRect(background, width, cx * TILE, cy * TILE, (cx + 1) * TILE, (cy + 1) * TILE, FLOOR);
    }
  }
  const frame0 = Buffer.from(background);
  const frame1 = Buffer.from(background);
  fillRect(frame0, width, TILE + 4, TILE + 4, TILE + 12, TILE + 12, RED);
  fillRect(frame1, width, 2 * TILE + 4, TILE + 4, 2 * TILE + 12, TILE + 12, RED);
  const frames = [
    makeFrame('frame-0.png', width, height, frame0),
    makeFrame('frame-1.png', width, height, frame1),
  ];
  const placements = [
    { index: 0, x: 0, y: 0 },
    { index: 1, x: 0, y: 0 },
  ];
  return { stitch: makeStitch(width, height, Buffer.from(frame1), frames, placements), grid };
}

test('terrain model deduplicates tiles and marks floor cells walkable', async () => {
  const { stitch, grid } = terrainScene();
  const model = await buildTerrainModel(stitch, grid);

  assert.equal(model.tiles.length, 12);
  const floorTile = model.tiles[0]!;
  const wallTile = model.tiles[2]!;
  assert.notEqual(floorTile, EMPTY);
  assert.notEqual(wallTile, EMPTY);
  assert.notEqual(floorTile, wallTile);
  assert.equal(model.tiles[1], floorTile);
  assert.equal(model.tiles[4], floorTile);
  assert.equal(model.tiles[5], floorTile);
  assert.equal(model.tiles[3], wallTile);
  assert.equal(model.tiles[6], wallTile);
  assert.equal(model.tiles[7], EMPTY);
  assert.equal(model.tiles[8], EMPTY);
  assert.equal(model.tiles[11], EMPTY);

  assert.equal(model.entries.length, 2);
  for (const entry of model.entries) {
    assert.equal(entry.kind, 'terrain');
    assert.equal(entry.hash.length, 64);
    assert.ok(entry.rect[0] >= 0 && entry.rect[1] >= 0);
    assert.ok(entry.rect[0] + entry.rect[2] <= model.atlas.width);
    assert.ok(entry.rect[1] + entry.rect[3] <= model.atlas.height);
  }
  for (const entry of model.entries) {
    for (let y = 0; y < entry.rect[3]; y++) {
      for (let x = 0; x < entry.rect[2]; x++) {
        const offset = ((entry.rect[1] + y) * model.atlas.width + (entry.rect[0] + x)) * 4;
        assert.equal(model.atlas.data[offset + 3], 255);
      }
    }
  }

  assert.deepEqual([...model.walkable], [1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([...model.kinds], [1, 1, 2, 2, 1, 1, 2, 0, 0, 0, 0, 0]);
  assert.ok(model.entries.some((entry) => entry.terrainKind === 'floor'));
  assert.ok(model.entries.some((entry) => entry.terrainKind === 'wall'));
  assert.ok(Math.abs(model.confidence[0]! - 1) < 1e-6);
  assert.equal(model.confidence[2], 0);
  assert.ok(Math.abs(model.contentCoverage - 7 / 12) < 1e-6);
  assert.equal(model.coverage, 1);
});

test('terrain model merges near-duplicate tiles and records semantic kinds', async () => {
  const cols = 2;
  const rows = 1;
  const grid = makeGrid(cols, rows);
  const width = cols * TILE;
  const height = rows * TILE;
  const rgb = Buffer.alloc(width * height * 3);
  fillCellPattern(rgb, width, 0, 0, FLOOR, FLOOR_DETAIL);
  fillCellPattern(rgb, width, TILE, 0, FLOOR, FLOOR_DETAIL);
  for (const [x, y] of [[TILE + 2, 2], [TILE + 5, 7], [TILE + 9, 12]] as const) {
    const offset = (y * width + x) * 3;
    rgb[offset] = Math.min(255, rgb[offset]! + 1);
    rgb[offset + 1] = Math.min(255, rgb[offset + 1]! + 1);
    rgb[offset + 2] = Math.min(255, rgb[offset + 2]! + 1);
  }

  const exact = await buildTerrainModel(makeStitch(width, height, rgb), grid, {
    tileSize: TILE,
    dedup: false,
  });
  assert.equal(exact.entries.length, 2);
  assert.equal(exact.rawTiles, 2);
  assert.equal(exact.uniqueTiles, 2);
  assert.equal(exact.mergedTiles, 0);

  const merged = await buildTerrainModel(makeStitch(width, height, rgb), grid, {
    tileSize: TILE,
    dedup: { ssimThreshold: 0.95 },
  });
  assert.equal(merged.entries.length, 1);
  assert.equal(merged.rawTiles, 2);
  assert.equal(merged.uniqueTiles, 1);
  assert.equal(merged.mergedTiles, 1);
  assert.equal(merged.dedupAuditPairs, 0);
  assert.deepEqual([...merged.kinds], [1, 1]);
  assert.equal(merged.entries[0]!.terrainKind, 'floor');
});

test('character detection finds one moving sprite and masks both dynamic cells', async () => {
  const { stitch, grid } = characterScene();
  const detected = await detectCharacters(stitch, grid, { spawn: [1, 1] });

  assert.equal(detected.sprites.length, 1);
  const sprite = detected.sprites[0]!;
  assert.equal(sprite.record.id, 'C1');
  assert.equal(sprite.record.kind, 'player');
  assert.deepEqual(sprite.record.pos, [1, 1]);
  assert.deepEqual(sprite.record.draw, [TILE, TILE]);
  assert.equal(sprite.record.atlasIndex, -1);
  assert.equal(sprite.record.source?.frame, 0);
  assert.equal(sprite.rgba.width, TILE);
  assert.equal(sprite.rgba.height, TILE);
  assert.ok(sprite.record.confidence > 0);

  assert.deepEqual([...detected.maskCells].sort(), ['1,1', '2,1']);
  const alphaAt = (x: number, y: number): number => sprite.rgba.data[(y * TILE + x) * 4 + 3]!;
  assert.equal(alphaAt(8, 8), 255);
  assert.equal(alphaAt(0, 0), 0);

  const terrain = await buildTerrainModel(stitch, grid, { maskCells: detected.maskCells });
  assert.equal(terrain.entries.length, 1);
  assert.equal(terrain.tiles[1 * grid.cols + 1], 0);
  assert.equal(terrain.tiles[1 * grid.cols + 2], 0);
  assert.ok([...terrain.walkable].every((value) => value === 1));
});

test('visual atlas packs characters after terrain and visual.bin round-trips', async () => {
  const { stitch: terrainStitch, grid: terrainGrid } = terrainScene();
  const terrain = await buildTerrainModel(terrainStitch, terrainGrid);
  const { stitch: characterStitch, grid: characterGrid } = characterScene();
  const detected = await detectCharacters(characterStitch, characterGrid, { spawn: [1, 1] });
  const visual = buildVisualAtlas(terrain, detected.sprites);
  const terrainCount = terrain.entries.length;

  assert.equal(visual.entries.length, terrainCount + 1);
  assert.equal(visual.entries[0]!.kind, 'terrain');
  assert.equal(visual.entries[terrainCount]!.kind, 'character');
  assert.equal(visual.entries[terrainCount]!.characterId, 'C1');
  assert.equal(detected.sprites[0]!.record.atlasIndex, terrainCount);
  assert.deepEqual(detected.sprites[0]!.record.rect, visual.entries[terrainCount]!.rect);
  for (const entry of visual.entries) {
    assert.ok(entry.rect[0] + entry.rect[2] <= visual.atlas.width);
    assert.ok(entry.rect[1] + entry.rect[3] <= visual.atlas.height);
  }

  const npc: CharacterRecord = {
    id: 'C2',
    kind: 'npc',
    pos: [2, 2],
    atlasIndex: terrainCount,
    rect: [0, 0, TILE, TILE],
    draw: [2 * TILE, 2 * TILE],
    confidence: 0.4,
  };
  const characters = [...visual.characters, npc];
  const buffer = encodeVisualBinary({
    grid: terrain.grid,
    terrain: terrain.tiles,
    terrainCount,
    characters,
  });
  const raw = decodeVisualBinary(buffer);

  assert.equal(raw.version, 1);
  assert.equal(raw.tileSize, TILE);
  assert.equal(raw.cols, 4);
  assert.equal(raw.rows, 3);
  assert.deepEqual(raw.origin, [0, 0]);
  assert.deepEqual(raw.canvas, [64, 48]);
  assert.equal(raw.terrainCount, terrainCount);
  assert.deepEqual([...raw.terrain], [...terrain.tiles]);
  assert.equal(raw.characters.length, 2);
  assert.deepEqual(raw.characters[0], { x: 1, y: 1, atlasIndex: terrainCount, flags: 1 });
  assert.deepEqual(raw.characters[1], { x: 2, y: 2, atlasIndex: terrainCount, flags: 2 });

  assert.throws(() => decodeVisualBinary(buffer.subarray(0, 32)));
  const badMagic = Buffer.from(buffer);
  badMagic[0] = 0;
  assert.throws(() => decodeVisualBinary(badMagic));
});
