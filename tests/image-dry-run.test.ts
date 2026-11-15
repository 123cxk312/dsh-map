import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import sharp from 'sharp';
import { buildImageMap } from '../src/image/build.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

/**
 * A screenshot "plan" must not write.
 *
 * `planImport` promises the user a preview before anything changes, then
 * `commitImport` performs the write. The screenshot path used to call
 * `buildImageMap`, which saved the map, wrote visual artifacts, ran `finalize`
 * and updated the manifest — thirteen files, under a `probe_<id>` directory. A
 * plan that was never confirmed therefore left a half-built map behind, and a
 * later commit rewrote it. `dryRun` builds the same result in memory and writes
 * nothing.
 */

async function syntheticStitched(path: string): Promise<void> {
  const tile = 64;
  const cols = 4;
  const rows = 4;
  const width = cols * tile;
  const height = rows * tile;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cx = Math.floor(x / tile);
      const cy = Math.floor(y / tile);
      const wall = cx === 3 || cy === 0;
      const offset = (y * width + x) * 3;
      data[offset] = wall ? 45 : 178;
      data[offset + 1] = wall ? 78 : 154;
      data[offset + 2] = wall ? 120 : 112;
    }
  }
  await sharp(data, { raw: { width, height, channels: 3 } }).png().toFile(path);
}

/** Every file under `root`, with size and mtime, so any write is visible. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      const info = await stat(path);
      if (info.isDirectory()) {
        await walk(path);
        continue;
      }
      entries.set(relative(root, path), `${info.size}:${info.mtimeMs}`);
    }
  }
  await walk(root);
  return entries;
}

test('a dry-run build writes nothing and reports persisted: false', async () => {
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'stitched.png');
    await syntheticStitched(stitched);
    // A plan is made against an existing library; the snapshot covers the whole
    // root, not just the candidate map directory.
    const existing = fixture('empty', { width: 4, height: 4, id: 'existing' });
    const store = new MapStore(dir);
    await store.save(existing.base, existing);
    const before = await snapshot(dir);

    const result = await buildImageMap({
      id: 'probe_shot',
      stitchedPath: stitched,
      tileSize: 64,
      spawn: [1, 1],
      characters: false,
      outDir: dir,
      dryRun: true,
    });

    assert.equal(result.persisted, false);
    // The hash covers a *fresh* map; a re-import of an existing id would create a
    // new version whose hash depends only on content. Saying which is what keeps
    // the plan text honest.
    assert.equal(result.hash_scope, 'fresh-map-only');
    // The candidate result is still complete: the plan needs the real grid,
    // calibration, and hashes to describe what will happen.
    assert.deepEqual(result.base.coord.size, [4, 4]);
    assert.deepEqual(result.manifest.screen, [256, 256]);
    assert.match(result.base.hash, /^sha256:/);
    assert.ok(result.visualBin.length > 0);
    assert.ok(result.visualPng.length > 0);
    assert.equal(result.dyn, undefined, 'no player was seeded, so there is no dyn state');

    const after = await snapshot(dir);
    assert.deepEqual([...after.entries()].sort(), [...before.entries()].sort(), 'dry run wrote files');
    await assert.rejects(() => stat(join(dir, 'probe_shot')), 'no probe directory may appear');
  } finally {
    await cleanup(dir);
  }
});

test('a real build still writes and reports persisted: true', async () => {
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'stitched.png');
    await syntheticStitched(stitched);
    const result = await buildImageMap({
      id: 'real_shot',
      stitchedPath: stitched,
      tileSize: 64,
      spawn: [1, 1],
      characters: false,
      outDir: dir,
    });

    assert.equal(result.persisted, true);
    assert.equal(result.hash_scope, 'fresh-map-only');
    await stat(join(dir, 'real_shot', 'base.json'));
    await stat(join(dir, 'real_shot', 'preview.png'));
    assert.ok(result.visualBin.length > 0);
  } finally {
    await cleanup(dir);
  }
});

test('a dry-run build matches what a real build would produce', async () => {
  // If the in-memory candidate differed from the written map, the plan would
  // describe something other than what the commit produces.
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'stitched.png');
    await syntheticStitched(stitched);
    const dryDir = join(dir, 'dry');
    const realDir = join(dir, 'real');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dryDir, { recursive: true });
    await mkdir(realDir, { recursive: true });
    const common = {
      id: 'candidate',
      tileSize: 64 as const,
      spawn: [1, 1] as [number, number],
      characters: false as const,
    };
    // The stitched image must live inside each root for the SafeFs to approve
    // reading it; copy it rather than widening the policy for a test.
    const dryStitched = join(dryDir, 'stitched.png');
    const realStitched = join(realDir, 'stitched.png');
    await sharp(stitched).toFile(dryStitched);
    await sharp(stitched).toFile(realStitched);

    const dry = await buildImageMap({
      ...common,
      stitchedPath: dryStitched,
      outDir: dryDir,
      dryRun: true,
    });
    const real = await buildImageMap({ ...common, stitchedPath: realStitched, outDir: realDir });

    assert.equal(dry.base.hash, real.base.hash, 'planned hash must equal the written hash');
    assert.deepEqual(dry.base.coord, real.base.coord);
    assert.deepEqual(dry.walkable, real.walkable);
    assert.equal(dry.visualBin.equals(real.visualBin), true, 'visual binary must be identical');

    const written = JSON.parse(await readFile(join(realDir, 'candidate', 'base.json'), 'utf8'));
    assert.equal(written.hash, dry.base.hash);

    // Only the real build produced a map directory.
    await assert.rejects(() => stat(join(dryDir, 'candidate')));
  } finally {
    await cleanup(dir);
  }
});

test('a dry-run build leaves an existing map untouched', async () => {
  // The plan path names its candidate `probe_<id>`; if that directory already
  // exists from an earlier aborted plan, a dry run must not refresh it either.
  const dir = await tempDir();
  try {
    const stitched = join(dir, 'stitched.png');
    await syntheticStitched(stitched);
    await buildImageMap({
      id: 'probe_shot',
      stitchedPath: stitched,
      tileSize: 64,
      spawn: [1, 1],
      characters: false,
      outDir: dir,
    });
    const store = new MapStore(dir);
    const before = await store.load('probe_shot');
    const filesBefore = await snapshot(join(dir, 'probe_shot'));

    await buildImageMap({
      id: 'probe_shot',
      stitchedPath: stitched,
      tileSize: 64,
      spawn: [1, 1],
      characters: false,
      outDir: dir,
      dryRun: true,
    });

    const after = await store.load('probe_shot');
    assert.equal(after.base.version, before.base.version, 'a dry run must not bump the version');
    assert.deepEqual(
      [...(await snapshot(join(dir, 'probe_shot'))).entries()].sort(),
      [...filesBefore.entries()].sort(),
    );
  } finally {
    await cleanup(dir);
  }
});
