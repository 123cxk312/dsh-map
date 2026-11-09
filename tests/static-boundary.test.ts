import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { affineCalibration } from '../src/map/coord.ts';
import { MapStore } from '../src/map/store.ts';
import {
  assertNoPlayerInBase,
  assertNoPlayerInVisual,
  playerBaseIssues,
  playerVisualIssues,
} from '../src/map/static-boundary.ts';
import { visualHashFromBuffers } from '../src/map/visual-hash.ts';
import { encodeVisualBinary } from '../src/image/visual-format.ts';
import type {
  CharacterRecord,
  RawVisualBinary,
  StaticCharacterRecord,
  VisualManifest,
} from '../src/image/types.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

function legacyVisual(): { manifest: VisualManifest; binary: Buffer; record: RawVisualBinary['characters'][number] } {
  const record: CharacterRecord = {
    id: 'C1',
    kind: 'player',
    pos: [1, 1],
    atlasIndex: 1,
    rect: [16, 0, 16, 16],
    draw: [16, 16],
    confidence: 0.9,
  };
  const encodedRecord: StaticCharacterRecord = { ...record, kind: 'npc' };
  const manifest = {
    schema: 'dsh-map/visual/2',
    canvas: [32, 32],
    tileSize: 16,
    origin: [0, 0],
    grid: [2, 2],
    screen: [32, 32],
    calibration: { type: 'affine2d', matrix: [16, 0, 0, 0, 16, 0], rmse: 0, method: 'grid' },
    atlas: {
      file: 'visual.png',
      width: 32,
      height: 16,
      terrainCount: 1,
      entries: [
        { index: 0, kind: 'terrain', rect: [0, 0, 16, 16], hash: 'a'.repeat(64) },
        { index: 1, kind: 'character', rect: [16, 0, 16, 16], hash: 'b'.repeat(64) },
      ],
    },
    binary: {
      file: 'visual.bin',
      terrainOffset: 64,
      characterOffset: 72,
      characterCount: 1,
      terrainCount: 1,
    },
    characters: [record],
    renders: { withCharacters: 'map.characters.png' },
    source: { kind: 'stitched', images: ['sample.png'] },
    timings: {},
    warnings: [],
  } as unknown as VisualManifest;
  const binary = encodeVisualBinary({
    grid: { tileSize: 16, origin: [0, 0], cols: 2, rows: 2, canvas: [32, 32] },
    terrain: new Uint16Array([0, 0xffff, 0, 0]),
    terrainCount: 1,
    characters: [encodedRecord],
  });
  // Flip the legacy player flag in the binary character section.
  binary.writeUInt16LE(1, 72 + 6);
  return { manifest, binary, record: { x: 1, y: 1, atlasIndex: 1, flags: 1 } };
}

test('player POIs are rejected in base with ERR_PLAYER_IN_BASE', () => {
  const result = fixture('empty', { width: 8, height: 8, id: 'boundary_base' });
  result.base.entities.pois = [{ id: 'C1', pos: [1, 1], kind: 'player' }];
  assert.equal(playerBaseIssues(result.base).length, 1);
  assert.throws(
    () => assertNoPlayerInBase(result.base),
    (error: unknown) =>
      error instanceof Error &&
      (error as Error & { code?: string }).code === 'ERR_PLAYER_IN_BASE',
  );
});

test('player characters are rejected in static visual with ERR_PLAYER_IN_VISUAL', () => {
  const { manifest, binary } = legacyVisual();
  assert.throws(
    () => visualHashFromBuffers(manifest, binary),
    (error: unknown) =>
      error instanceof Error &&
      (error as Error & { code?: string }).code === 'ERR_PLAYER_IN_VISUAL',
  );
  assert.equal(
    typeof visualHashFromBuffers(manifest, binary, { allowPlayer: true }),
    'string',
  );
  const decoded = legacyVisual();
  assert.ok(playerVisualIssues(decoded.manifest, {
    version: 1,
    tileSize: 16,
    cols: 2,
    rows: 2,
    origin: [0, 0],
    canvas: [32, 32],
    terrainCount: 1,
    terrain: new Uint16Array([0, 0xffff, 0, 0]),
    characters: [decoded.record],
  }).length > 0);
  assert.throws(
    () =>
      assertNoPlayerInVisual(manifest, {
        version: 1,
        tileSize: 16,
        cols: 2,
        rows: 2,
        origin: [0, 0],
        canvas: [32, 32],
        terrainCount: 1,
        terrain: new Uint16Array([0, 0xffff, 0, 0]),
        characters: [decoded.record],
      }),
    (error: unknown) =>
      error instanceof Error &&
      (error as Error & { code?: string }).code === 'ERR_PLAYER_IN_VISUAL',
  );
});

test('MapStore.load rejects a legacy player POI', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'legacy_base_load' });
    await store.save(result.base, result);
    const basePath = join(dir, 'legacy_base_load', 'base.json');
    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(basePath, 'utf8'));
    raw.entities.pois = [{ id: 'C1', pos: [1, 1], kind: 'player' }];
    await writeFile(basePath, `${JSON.stringify(raw, null, 2)}\n`);
    await assert.rejects(
      () => store.load('legacy_base_load'),
      (error: unknown) =>
        error instanceof Error &&
        (error as Error & { code?: string }).code === 'ERR_PLAYER_IN_BASE',
    );
  } finally {
    await cleanup(dir);
  }
});

test('MapStore.load rejects a legacy player visual', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'legacy_visual_load' });
    result.base.ext = {
      visual: {
        manifest: 'visual.json',
        binary: 'visual.bin',
        atlas: 'visual.png',
        renders: { withCharacters: 'map.characters.png' },
      },
    };
    result.base.coord.screen = [128, 128];
    result.base.coord.calibration = affineCalibration(16, 16, [0, 0]);
    await store.save(result.base, result);
    const { manifest, binary } = legacyVisual();
    const mapDir = join(dir, 'legacy_visual_load');
    await writeFile(join(mapDir, 'visual.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(join(mapDir, 'visual.bin'), binary);
    await assert.rejects(
      () => store.load('legacy_visual_load'),
      (error: unknown) =>
        error instanceof Error &&
        (error as Error & { code?: string }).code === 'ERR_PLAYER_IN_VISUAL',
    );
  } finally {
    await cleanup(dir);
  }
});
