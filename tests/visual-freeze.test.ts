import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeVisualBinary } from '../src/image/visual-format.ts';
import type { StaticCharacterRecord, VisualManifest } from '../src/image/types.ts';
import { affineCalibration } from '../src/map/coord.ts';
import { contentHash, freezeHash, sha256 } from '../src/map/hash.ts';
import { MapStore } from '../src/map/store.ts';
import { visualHashFromBuffers } from '../src/map/visual-hash.ts';
import { cleanup, fixture, tempDir, writePassingValidation } from './helpers.ts';

function visualFiles(): { manifest: VisualManifest; binary: Buffer } {
  const record: StaticCharacterRecord = {
    id: 'C1',
    kind: 'npc',
    pos: [1, 1],
    atlasIndex: 1,
    rect: [16, 0, 16, 16],
    draw: [16, 16],
    confidence: 0.9,
  };
  const manifest = {
    schema: 'dsh-map/visual/3',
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
    timings: { total: 1 },
    warnings: [],
  } as unknown as VisualManifest;
  const binary = encodeVisualBinary({
    grid: { tileSize: 16, origin: [0, 0], cols: 2, rows: 2, canvas: [32, 32] },
    terrain: new Uint16Array([0, 0xffff, 0, 0]),
    terrainCount: 1,
    characters: [record],
  });
  return { manifest, binary };
}

async function visualMap(dir: string): Promise<{ content: string; visual: string }> {
  const store = new MapStore(dir);
  const result = fixture('rooms', { width: 21, height: 15, id: 'visual_freeze' });
  result.base.ext = {
    visual: {
      manifest: 'visual.json',
      binary: 'visual.bin',
      atlas: 'visual.png',
      renders: { withCharacters: 'map.characters.png' },
    },
  };
  result.base.coord.screen = [32, 32];
  result.base.coord.calibration = affineCalibration(16, 16, [0, 0]);
  await store.save(result.base, result);

  const files = visualFiles();
  const manifestText = `${JSON.stringify(files.manifest, null, 2)}\n`;
  const mapDir = join(dir, 'visual_freeze');
  await writeFile(join(mapDir, 'visual.json'), manifestText);
  await writeFile(join(mapDir, 'visual.bin'), files.binary);
  await store.updateManifest('visual_freeze', {
    files: {
      'visual.json': sha256(manifestText),
      'visual.bin': sha256(files.binary),
    },
  });
  const visual = visualHashFromBuffers(files.manifest, files.binary);
  return {
    content: contentHash(result.base, result, { profile: 'dsh-map/hash/2' }),
    visual,
  };
}

test('visual freeze hash covers visual.bin semantics and rejects semantic tampering', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const expected = await visualMap(dir);
    await writePassingValidation(store, 'visual_freeze');
    const frozen = await store.freeze('visual_freeze', 'tester');
    assert.equal(frozen.meta.visual_hash, expected.visual);
    assert.equal(frozen.meta.freeze_hash, freezeHash(expected.content, expected.visual));
    assert.notEqual(frozen.meta.freeze_hash, frozen.hash);

    await store.load('visual_freeze');

    const binPath = join(dir, 'visual_freeze', 'visual.bin');
    const original = await readFile(binPath);
    const tampered = Buffer.from(original);
    tampered[64] = 0xff;
    tampered[65] = 0xff;
    await writeFile(binPath, tampered);
    await assert.rejects(
      () => store.load('visual_freeze', { verifyFiles: 'none' }),
      (error: unknown) =>
        error instanceof Error && (error as Error & { code?: string }).code === 'FREEZE_HASH_MISMATCH',
    );
  } finally {
    await cleanup(dir);
  }
});

test('visual timings/warnings are file-level metadata, not visual semantics', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const expected = await visualMap(dir);
    const manifestPath = join(dir, 'visual_freeze', 'visual.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.timings = { total: 999 };
    manifest.warnings = ['changed after freeze'];
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeFile(manifestPath, text);

    const report = await store.verify('visual_freeze');
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.path === 'visual.json'));
    assert.equal(report.hashes.visual, expected.visual);
    assert.equal(report.hashes.content, expected.content);
  } finally {
    await cleanup(dir);
  }
});
