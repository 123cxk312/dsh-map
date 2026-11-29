import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MapAdminActions } from '../src/host/admin-actions.ts';
import { encodeVisualBinary } from '../src/image/visual-format.ts';
import type { StaticCharacterRecord, VisualManifest } from '../src/image/types.ts';
import { affineCalibration } from '../src/map/coord.ts';
import { writeDynState } from '../src/map/dyn-store.ts';
import { contentHash, freezeHash, sha256 } from '../src/map/hash.ts';
import { MapStore } from '../src/map/store.ts';
import { visualHashFromBuffers } from '../src/map/visual-hash.ts';
import { cleanup, cleanupParent, fixture, tempDir, writePassingValidation } from './helpers.ts';

/**
 * A store in its own parent directory, mirroring the real `maps/` + `config/` layout.
 *
 * `refreshMapSetAfterFreeze` resolves the spec at `dirname(root)/config/mapset.json`, so a store created
 * directly in `%TEMP%` would share one config tree with every other test.
 */
async function isolatedStore(): Promise<string> {
  const parent = await tempDir('f10-freeze-hash-');
  const dir = join(parent, 'maps');
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * The settings page must report the freeze hash the store actually wrote.
 *
 * `freeze_hash` is `content + visual` by definition. The action used to rebuild
 * it from `content + dyn_hash`, which matched neither the stored value nor the
 * documented recipe — so a page that showed "freeze hash" and a file that held
 * one disagreed, and comparing them looked like tampering.
 */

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

/** A map with visual artifacts, so its freeze hash differs from its content hash. */
async function visualMap(dir: string): Promise<{ store: MapStore; visual: string }> {
  const store = new MapStore(dir);
  const result = fixture('rooms', { width: 21, height: 15, id: 'freeze_visual' });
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
  const mapDir = join(dir, 'freeze_visual');
  await writeFile(join(mapDir, 'visual.json'), manifestText);
  await writeFile(join(mapDir, 'visual.bin'), files.binary);
  await store.updateManifest('freeze_visual', {
    files: {
      'visual.json': sha256(manifestText),
      'visual.bin': sha256(files.binary),
    },
  });
  return { store, visual: visualHashFromBuffers(files.manifest, files.binary) };
}

test('a map without visual data freezes to its content hash', async () => {
  const dir = await isolatedStore();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'freeze_plain' });
    const saved = await store.save(result.base, result);
    await writePassingValidation(store, 'freeze_plain');

    const actions = new MapAdminActions(store);
    const frozen = await actions.freeze('freeze_plain');

    const loaded = await store.load('freeze_plain');
    assert.equal(frozen.freeze_hash, loaded.base.meta.freeze_hash);
    assert.equal(frozen.freeze_hash, saved.hash, 'without visual data freeze == content');
    assert.equal(frozen.hash, loaded.base.hash);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('a visual map reports the stored freeze hash, not a dyn-derived one', async () => {
  const dir = await isolatedStore();
  try {
    const { store, visual } = await visualMap(dir);
    await writePassingValidation(store, 'freeze_visual');
    const actions = new MapAdminActions(store);
    const frozen = await actions.freeze('freeze_visual');

    const loaded = await store.load('freeze_visual');
    assert.equal(frozen.freeze_hash, loaded.base.meta.freeze_hash);
    assert.equal(frozen.freeze_hash, freezeHash(loaded.base.hash, visual));
    assert.notEqual(frozen.freeze_hash, loaded.base.hash, 'visual data must change the freeze hash');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('moving a DYN actor does not change the reported freeze hash', async () => {
  // DYN is intentionally outside the freeze: actors move without the map
  // changing, so a freeze hash that followed them would falsify every map after
  // the first step. The old implementation fed `dyn_hash` into it.
  const dir = await isolatedStore();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'freeze_dyn' });
    const saved = await store.save(result.base, result);
    const now = Date.now() / 1000;
    await writeDynState(
      store,
      'freeze_dyn',
      {
        schema: 'dsh-map/dyn/2',
        map_id: 'freeze_dyn',
        base_hash: saved.hash as `sha256:${string}`,
        rev: 1,
        actors: [
          {
            id: 'C1',
            kind: 'player',
            pos: [1, 1],
            state: 'current',
            conf: 1,
            version: 1,
            last_seen: now,
            ttl: 3600,
            source: 'manual',
            blocking: true,
          },
        ],
        changes: [],
      },
      {},
    );

    const actions = new MapAdminActions(store);
    await writePassingValidation(store, 'freeze_dyn');
    const frozen = await actions.freeze('freeze_dyn');

    // Move the player; the map itself is unchanged.
    await writeDynState(
      store,
      'freeze_dyn',
      {
        schema: 'dsh-map/dyn/2',
        map_id: 'freeze_dyn',
        base_hash: saved.hash as `sha256:${string}`,
        rev: 2,
        actors: [
          {
            id: 'C1',
            kind: 'player',
            pos: [6, 6],
            state: 'current',
            conf: 1,
            version: 2,
            last_seen: now,
            ttl: 3600,
            source: 'manual',
            blocking: true,
          },
        ],
        changes: [],
      },
      {},
      { expectedRev: 1 },
    );

    const loaded = await store.load('freeze_dyn');
    assert.equal(loaded.base.meta.freeze_hash, frozen.freeze_hash);
    assert.equal(
      frozen.freeze_hash,
      contentHash(loaded.base, {
        ...(loaded.walkable === undefined ? {} : { walkable: loaded.walkable }),
        ...(loaded.solid === undefined ? {} : { solid: loaded.solid }),
        ...(loaded.terrain === undefined ? {} : { terrain: loaded.terrain }),
        ...(loaded.ladders === undefined ? {} : { ladders: loaded.ladders }),
      }),
      'without visual data the freeze hash is the content hash, whatever DYN says',
    );
  } finally {
    await cleanupParent(dirname(dir));
  }
});
