import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeVisualBinary } from '../src/image/visual-format.ts';
import type { StaticCharacterRecord, VisualManifest } from '../src/image/types.ts';
import { visualHashFromBuffers } from '../src/map/visual-hash.ts';

const TERRAIN_HASH = 'a'.repeat(64);
const CHARACTER_HASH = 'b'.repeat(64);
const OTHER_HASH = 'c'.repeat(64);

function character(pos: [number, number] = [1, 1]): StaticCharacterRecord {
  return {
    id: 'C1',
    kind: 'npc',
    pos,
    atlasIndex: 1,
    rect: [16, 0, 16, 16],
    draw: [16, 16],
    confidence: 0.9,
  };
}

function visualFixture(options: {
  terrain?: Uint16Array;
  characters?: StaticCharacterRecord[];
  terrainHash?: string;
  characterHash?: string;
} = {}): { manifest: VisualManifest; binary: Buffer } {
  const terrain = options.terrain ?? new Uint16Array([0, 0xffff, 0, 0]);
  const characters = options.characters ?? [character()];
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
        { index: 0, kind: 'terrain', rect: [0, 0, 16, 16], hash: options.terrainHash ?? TERRAIN_HASH },
        { index: 1, kind: 'character', rect: [16, 0, 16, 16], hash: options.characterHash ?? CHARACTER_HASH },
      ],
    },
    binary: {
      file: 'visual.bin',
      terrainOffset: 64,
      characterOffset: 72,
      characterCount: characters.length,
      terrainCount: 1,
    },
    characters,
    renders: { withCharacters: 'map.characters.png' },
    source: { kind: 'stitched', images: ['sample.png'] },
    timings: { total: 1 },
    warnings: [],
  } as unknown as VisualManifest;
  const binary = encodeVisualBinary({
    grid: { tileSize: 16, origin: [0, 0], cols: 2, rows: 2, canvas: [32, 32] },
    terrain,
    terrainCount: 1,
    characters,
  });
  return { manifest, binary };
}

test('visual hash covers terrain texture identity and character semantics', () => {
  const baseline = visualFixture();
  const baselineHash = visualHashFromBuffers(baseline.manifest, baseline.binary);

  const timingChanged = structuredClone(baseline.manifest);
  timingChanged.timings = { total: 999 };
  timingChanged.warnings = ['ignored'];
  timingChanged.atlas.entries[0]!.rect = [0, 16, 16, 16];
  assert.equal(visualHashFromBuffers(timingChanged, baseline.binary), baselineHash);

  const terrainChanged = visualFixture({ terrainHash: OTHER_HASH });
  assert.notEqual(visualHashFromBuffers(terrainChanged.manifest, terrainChanged.binary), baselineHash);

  const spriteChanged = visualFixture({ characterHash: OTHER_HASH });
  assert.notEqual(visualHashFromBuffers(spriteChanged.manifest, spriteChanged.binary), baselineHash);

  const moved = visualFixture({ characters: [character([1, 0])] });
  assert.notEqual(visualHashFromBuffers(moved.manifest, moved.binary), baselineHash);
});

test('visual hash covers visual.bin terrain structure without atlas indices', () => {
  const baseline = visualFixture();
  const baselineHash = visualHashFromBuffers(baseline.manifest, baseline.binary);
  const emptyCell = visualFixture({ terrain: new Uint16Array([0xffff, 0xffff, 0, 0]) });
  assert.notEqual(visualHashFromBuffers(emptyCell.manifest, emptyCell.binary), baselineHash);
});

test('visual hash rejects manifest/binary semantic mismatches', () => {
  const fixture = visualFixture();
  const manifest = structuredClone(fixture.manifest);
  manifest.characters[0]!.pos = [1, 0];
  assert.throws(
    () => visualHashFromBuffers(manifest, fixture.binary),
    /position mismatch/,
  );
});
