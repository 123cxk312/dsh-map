import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodePng } from '../src/image/io.ts';
import { encodeVisualBinary } from '../src/image/visual-format.ts';
import type {
  RawVisualBinary,
  StaticCharacterRecord,
  VisualManifest,
} from '../src/image/types.ts';
import { affineCalibration } from '../src/map/coord.ts';
import { migratePlayerToDyn } from '../src/map/dyn-migrate.ts';
import { loadDynState, verifyDyn } from '../src/map/dyn-store.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

const TILE = 16;
const SIZE = 8;

function playerRecord(): StaticCharacterRecord {
  return {
    id: 'C1',
    kind: 'npc',
    pos: [1, 1],
    atlasIndex: 1,
    rect: [TILE, 0, TILE, TILE],
    draw: [TILE, TILE],
    source: { kind: 'seed', coords: 'screen', pixel: [16, 16], tile: [1, 1] },
    confidence: 0.9,
  };
}

async function legacyFiles(): Promise<{
  manifest: VisualManifest;
  binary: Buffer;
  png: Buffer;
}> {
  const width = TILE * 2;
  const height = TILE;
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 40;
      data[offset + 1] = 120;
      data[offset + 2] = 40;
      data[offset + 3] = 255;
      const player = ((y * width) + TILE + x) * 4;
      data[player] = 230;
      data[player + 1] = 40;
      data[player + 2] = 50;
      data[player + 3] = 255;
    }
  }
  const record = playerRecord();
  const manifest = {
    schema: 'dsh-map/visual/2',
    canvas: [TILE * SIZE, TILE * SIZE],
    tileSize: TILE,
    origin: [0, 0],
    grid: [SIZE, SIZE],
    screen: [TILE * SIZE, TILE * SIZE],
    calibration: { type: 'affine2d', matrix: [TILE, 0, 0, 0, TILE, 0], rmse: 0, method: 'grid' },
    atlas: {
      file: 'visual.png',
      width,
      height,
      terrainCount: 1,
      entries: [
        { index: 0, kind: 'terrain', rect: [0, 0, TILE, TILE], hash: 'a'.repeat(64) },
        { index: 1, kind: 'character', rect: [TILE, 0, TILE, TILE], hash: 'b'.repeat(64) },
      ],
    },
    binary: {
      file: 'visual.bin',
      terrainOffset: 64,
      characterOffset: 64 + SIZE * SIZE * 2,
      characterCount: 1,
      terrainCount: 1,
    },
    characters: [{ ...record, kind: 'player' }],
    renders: { withCharacters: 'map.characters.png' },
    source: { kind: 'stitched', images: ['sample.png'] },
    timings: {},
    warnings: [],
  } as unknown as VisualManifest;
  const binary = encodeVisualBinary({
    grid: { tileSize: TILE, origin: [0, 0], cols: SIZE, rows: SIZE, canvas: [TILE * SIZE, TILE * SIZE] },
    terrain: new Uint16Array(SIZE * SIZE).fill(0xffff),
    terrainCount: 1,
    characters: [record],
  });
  binary.writeUInt16LE(1, manifest.binary.characterOffset + 6);
  const png = await encodePng(data, width, height, 4);
  return { manifest, binary, png };
}

test('dyn migrate moves a legacy player out of base/visual into dyn', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: SIZE, height: SIZE, id: 'legacy_player' });
    result.base.ext = {
      visual: {
        manifest: 'visual.json',
        binary: 'visual.bin',
        atlas: 'visual.png',
        renders: { withCharacters: 'map.characters.png' },
      },
    };
    result.base.coord.screen = [TILE * SIZE, TILE * SIZE];
    result.base.coord.calibration = affineCalibration(TILE, TILE, [0, 0]);
    await store.save(result.base, result);

    const mapDir = join(dir, 'legacy_player');
    const legacy = await legacyFiles();
    await writeFile(join(mapDir, 'visual.json'), `${JSON.stringify(legacy.manifest, null, 2)}\n`);
    await writeFile(join(mapDir, 'visual.bin'), legacy.binary);
    await writeFile(join(mapDir, 'visual.png'), legacy.png);
    const basePath = join(mapDir, 'base.json');
    const base = JSON.parse(await readFile(basePath, 'utf8'));
    base.entities.pois = [{ id: 'C1', pos: [1, 1], kind: 'player' }];
    await writeFile(basePath, `${JSON.stringify(base, null, 2)}\n`);

    const migrated = await migratePlayerToDyn(store, 'legacy_player');
    assert.equal(migrated.migrated, true);
    const loaded = await store.load('legacy_player');
    assert.equal(
      (loaded.base.entities.pois ?? []).some((poi) => poi.kind === 'player'),
      false,
    );
    assert.equal(loaded.visual?.manifest.schema, 'dsh-map/visual/3');
    assert.equal(
      (loaded.visual?.manifest.characters ?? []).some((record) => record.kind === 'player'),
      false,
    );
    const dyn = await loadDynState(store, 'legacy_player');
    assert.ok(dyn);
    assert.equal(dyn.state.actors[0]!.kind, 'player');
    assert.equal(dyn.state.actors[0]!.id, 'C1');
    assert.deepEqual(dyn.state.actors[0]!.pos, [1, 1]);
    const report = await verifyDyn(store, 'legacy_player');
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.equal(report.base_hash_match, true);
    const validation = JSON.parse(await readFile(join(mapDir, 'validation.json'), 'utf8'));
    assert.equal(validation.checks.find((item: { id: string }) => item.id === 'B-23').status, 'pass');
  } finally {
    await cleanup(dir);
  }
});
