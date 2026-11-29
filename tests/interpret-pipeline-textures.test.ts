import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { interpretFrames, type InterpretOutcome } from '../src/image/interpret/pipeline.ts';
import { loadFrames } from '../src/image/interpret/frames.ts';
import { emitBase } from '../src/image/interpret/emit-base.ts';
import { MapStore } from '../src/map/store.ts';
import { LABEL_CODE } from '../src/image/interpret/types.ts';
import type { FusedCell, FusedTextures } from '../src/image/interpret/emit.ts';
import { cleanupParent } from './helpers.ts';

/**
 * P3: the texture layer fused inside `interpretFrames`.
 *
 * The point of the change is that `--write-base` should decode the capture once. Before it, the CLI ran
 * `interpretFrames`, then called `loadFrames` again and passed the frames to `emitBase`, which fused them.
 * Now the pipeline fuses while its own frames are alive and the CLI consumes the result.
 *
 * The gates that matter here are the ones a layout hash cannot see: `base.hash` excludes `visual_hash` and
 * `ext`, so it is identical whether or not the texture layer is right. `hashes.visual` and the bytes of
 * `visual.bin` / `visual.json` are what actually change when fusion goes wrong.
 */

const DIR = `${process.env.TEMP ?? ''}\\mapwork\\seq`;
const AVAILABLE = existsSync(DIR);

/** emit-time oracle from the F11 run, before this change; the fusion must reproduce them byte for byte. */
const ORACLE = {
  baseHash: 'sha256:9bed90f137efe49c86abf8a215d0958d2ded3d30c95fff0fa41e191deb1eac56',
  visualHash: 'sha256:852924b436e74191de99d3c0067a702cd0da4a64911f6d483d2f58c5bb0c8638',
  visualBin: 'sha256:c2e68bf23fd08d43da0c3d0cea02bd83e8a5a2ba6f082b1c22e19aa4023a502b',
  visualPng: 'sha256:dc12242e9839fd4ce4f9e2970e2d964b04f03df9e522cb2321fc748437653cdd',
  visualJson: 'sha256:e3f6228de756e191730722208630206fa18aef019f21eb0e2edf5f892276bac6',
  interpretJson: 'sha256:c6b2ba7b6459c943fd3837ea60fae97e6ddbb7b6e093093efae9675597a54455',
  provenance: 'sha256:284759bda80b3bf6dcd3a4b207d69fa56dd75b3fdf7e4c2333ee3e0e35f593a1',
} as const;

let cached: Promise<InterpretOutcome> | undefined;

/** One textured interpretation of the real capture; every test here reads it. */
function texturedRun(): Promise<InterpretOutcome> {
  cached ??= interpretFrames({
    inputDir: DIR,
    tile: 32,
    dedupe: true,
    repairBudget: 0.02,
    textures: true,
    safeFs: createDefaultSafeFs(DIR),
  });
  return cached;
}

function sha256(data: Buffer | string): string {
  return 'sha256:' + createHash('sha256').update(data).digest('hex');
}

/** A distinct temp store per caller, so two emits cannot see each other's files. */
async function tempStore(): Promise<{ root: string; store: MapStore }> {
  // One level down, mirroring `maps/` under a parent: `mapSetSpecPath` resolves against `dirname(root)`.
  const parent = await mkdtemp(join(tmpdir(), 'p3-fusion-'));
  const root = join(parent, 'maps');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(root, { recursive: true });
  return { root, store: new MapStore(root, { safeFs: createDefaultSafeFs(root) }) };
}

/**
 * The visual hash of an emitted map, read from `meta.json`.
 *
 * `EmitBaseResult.visualHash` reads `base.meta.visual_hash`, which `save()` clears — that field is only set
 * by `freeze`. The emit-time value a reader actually cares about is `meta.hashes.visual`, written by
 * `writeVisualArtifacts` → `refreshManifestHashes`.
 */
async function writtenVisualHash(root: string, id: string): Promise<string | null> {
  const meta = JSON.parse(await readFile(join(root, id, 'meta.json'), 'utf8')) as {
    hashes?: { visual?: string | null };
  };
  return meta.hashes?.visual ?? null;
}

test('1: the fused layer covers the grid and agrees with the layout', { skip: !AVAILABLE }, async () => {
  const run = await texturedRun();
  const textures: FusedTextures = run.textures!;
  assert.ok(textures !== undefined, 'textures:true must produce a texture layer');

  const cells = run.grid.width * run.grid.height;
  assert.equal(cells, 4015);
  assert.equal(textures.cells.length, cells);
  assert.equal(textures.sharpness.length, cells);
  // The measured atlas: 1153 distinct patches laid out 34x34.
  assert.equal(textures.entries.length, 1153);
  assert.equal(textures.atlas.width, 1088);
  assert.equal(textures.atlas.height, 1088);
  assert.equal(textures.atlas.data.length, 1088 * 1088 * 4);

  let textured = 0;
  for (let i = 0; i < cells; i++) {
    const cell: FusedCell = textures.cells[i]!;
    if (cell.sourceFrame === undefined) continue;
    textured += 1;
    // Every named frame must be one the layout actually placed.
    assert.ok(run.poses.has(cell.sourceFrame), `cell ${String(i)} names unplaced frame ${String(cell.sourceFrame)}`);
    if (cell.secondFrame !== undefined) {
      assert.ok(run.poses.has(cell.secondFrame), `cell ${String(i)} names unplaced frame ${String(cell.secondFrame)}`);
    }
    // The classifier's label and the texture's kind must agree. This is what catches fusing against the
    // pre-repair grid: eight repaired cells would come out as wall textures on floor cells.
    const label = run.grid.labels[i]!;
    const expected = label === LABEL_CODE.wall ? 'wall' : label === LABEL_CODE.floor ? 'floor' : undefined;
    assert.equal(cell.terrainKind, expected, `cell ${String(i)} terrainKind`);
  }
  assert.equal(textured, 2427, 'observed cells with a patch');
});

test('2: fusion does not disturb the layout or the artifacts', { skip: !AVAILABLE }, async () => {
  const run = await texturedRun();
  assert.equal(run.grid.width, 73);
  assert.equal(run.grid.height, 55);
  assert.equal(run.poses.size, 42);
  assert.equal(run.duplicates.length, 26);
  assert.equal(run.rejected.length, 2);
  assert.equal(run.repairs.length, 8);

  const counts = { floor: 0, wall: 0, unknown: 0, void: 0 };
  for (const code of run.grid.labels) {
    if (code === LABEL_CODE.floor) counts.floor += 1;
    else if (code === LABEL_CODE.wall) counts.wall += 1;
    else if (code === LABEL_CODE.unknown) counts.unknown += 1;
    else counts.void += 1;
  }
  assert.deepEqual(counts, { floor: 848, wall: 1573, unknown: 1594, void: 0 });

  // Same report and provenance bytes as a run without textures: fusion is a side channel.
  assert.equal(sha256(run.artifacts.json), ORACLE.interpretJson);
  assert.equal(sha256(run.artifacts.provenance), ORACLE.provenance);
});

test('3: the frames path and the textures path emit identical visual bytes', { skip: !AVAILABLE }, async () => {
  const run = await texturedRun();
  const frames = await loadFrames(DIR, { safeFs: createDefaultSafeFs(DIR) });
  const placed = frames.filter((frame) => run.poses.has(frame.index));

  const a = await tempStore();
  const b = await tempStore();
  try {
    const viaFrames = await emitBase(a.store, run, { id: '_interpret_p4', tile: 32, frames: placed });
    const viaTextures = await emitBase(b.store, run, { id: '_interpret_p4', tile: 32, textures: run.textures });

    for (const name of ['visual.bin', 'visual.png', 'visual.json']) {
      const left = await readFile(join(a.root, '_interpret_p4', name));
      const right = await readFile(join(b.root, '_interpret_p4', name));
      assert.deepEqual(right, left, `${name} must be byte-identical`);
    }
    const bin = await readFile(join(b.root, '_interpret_p4', 'visual.bin'));
    const png = await readFile(join(b.root, '_interpret_p4', 'visual.png'));
    const json = await readFile(join(b.root, '_interpret_p4', 'visual.json'));
    assert.equal(sha256(bin), ORACLE.visualBin);
    assert.equal(sha256(png), ORACLE.visualPng);
    assert.equal(sha256(json), ORACLE.visualJson);

    assert.equal(viaFrames.base.hash, ORACLE.baseHash);
    assert.equal(viaTextures.base.hash, ORACLE.baseHash);
    assert.equal(viaTextures.base.hash, viaFrames.base.hash);
    // The emit-time visual hash lives in `meta.json`; the result field is only populated by freeze.
    assert.equal(await writtenVisualHash(a.root, '_interpret_p4'), ORACLE.visualHash);
    assert.equal(await writtenVisualHash(b.root, '_interpret_p4'), ORACLE.visualHash);
  } finally {
    await cleanupParent(join(a.root, '..'));
    await cleanupParent(join(b.root, '..'));
  }
});

test('4: the textures path needs no frames at all', { skip: !AVAILABLE }, async () => {
  // Test 3 already emits without `frames`; this states the contract and proves the visual layer exists.
  const run = await texturedRun();
  const box = await tempStore();
  try {
    const emitted = await emitBase(box.store, run, {
      id: '_interpret_no_frames',
      tile: 32,
      textures: run.textures,
    });
    assert.equal(existsSync(join(box.root, '_interpret_no_frames', 'visual.bin')), true);
    assert.equal(await writtenVisualHash(box.root, '_interpret_no_frames'), ORACLE.visualHash);
    // The result field is null by contract: `save()` clears `meta.visual_hash`; only freeze sets it.
    assert.equal(emitted.visualHash, null);
  } finally {
    await cleanupParent(join(box.root, '..'));
  }
});

test('5: a tile mismatch is refused before anything is written', { skip: !AVAILABLE }, async () => {
  // Textures fused at 32 px used as 16 px would silently halve every tile. The check must run before
  // `store.save`, so a refused emit leaves no directory to clean up.
  const run = await texturedRun();
  const box = await tempStore();
  try {
    await assert.rejects(
      () => emitBase(box.store, run, { id: '_interpret_tile', tile: 16, textures: run.textures }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'EMIT_BASE_TEXTURE_TILE_MISMATCH');
        return true;
      },
    );
    assert.equal(existsSync(join(box.root, '_interpret_tile')), false);
  } finally {
    await cleanupParent(join(box.root, '..'));
  }
});
