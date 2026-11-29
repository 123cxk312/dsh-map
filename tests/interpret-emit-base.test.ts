import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { interpretFrames, type InterpretOutcome } from '../src/image/interpret/pipeline.ts';
import { loadFrames } from '../src/image/interpret/frames.ts';
import { emitBase } from '../src/image/interpret/emit-base.ts';
import { MapStore } from '../src/map/store.ts';
import { decodeVisualBinary } from '../src/image/visual-format.ts';
import { LABEL_CODE } from '../src/image/interpret/types.ts';
import type { FrameObs } from '../src/image/interpret/types.ts';

/**
 * P4: the BASE map `emitBase` produces.
 *
 * Three properties are load-bearing, and each is a way a plausible implementation could produce a map
 * that looks finished but is not:
 *
 * - `unknown` must not be walkable. On this capture 1594 cells are unknown, and marking them passable
 *   would claim an area the interpreter never measured.
 * - `provenance.bin` must be listed in `meta.files`, or it can be edited without `verify` noticing.
 * - `frames_covered` must reach `base.ext.interpret`, because that is the only way a downstream reader
 *   learns the independent check covered 26% of the frames.
 *
 * The real-capture tests share one interpretation and one emission, because each takes ~35 s.
 */

const REAL_DIR = `${process.env.TEMP ?? ''}\\mapwork\\seq`;
const REAL_AVAILABLE = existsSync(REAL_DIR);

interface Emitted {
  readonly run: InterpretOutcome;
  readonly root: string;
  readonly id: string;
  readonly summary: {
    cells: number;
    observed: number;
    lowConfidence: number;
    unresolvedComponents: number;
    coverageRatio: number;
    framesCovered: number;
  };
}

let cached: Promise<Emitted> | undefined;

/** The expensive half: interpret the real capture once (~35 s) and keep the frames it placed. */
let cachedRun: Promise<{ run: InterpretOutcome; placed: readonly FrameObs[] }> | undefined;

function realRun(): Promise<{ run: InterpretOutcome; placed: readonly FrameObs[] }> {
  cachedRun ??= (async () => {
    const safeFs = createDefaultSafeFs(REAL_DIR);
    const run = await interpretFrames({
      inputDir: REAL_DIR,
      tile: 32,
      dedupe: true,
      repairBudget: 0.02,
      safeFs,
    });
    const frames = await loadFrames(REAL_DIR, { safeFs: createDefaultSafeFs(REAL_DIR) });
    const placed = frames.filter((frame) => run.poses.has(frame.index));
    return { run, placed };
  })();
  return cachedRun;
}

/** Fuse nothing: interpret, emit, and hand back the temp root. */
function realEmission(): Promise<Emitted> {
  cached ??= (async () => {
    const { run, placed } = await realRun();
    const root = await mkdtemp(join(tmpdir(), 'p4-emit-base-'));
    const id = '_interpret_contract';
    const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
    const result = await emitBase(store, run, { id, tile: 32, frames: placed });
    return { run, root, id, summary: { ...result.summary } };
  })();
  return cached;
}

test.after(async () => {
  if (cached === undefined) return;
  const { root } = await cached.catch(() => ({ root: '' }));
  if (root !== '') await rm(root, { recursive: true, force: true });
});

test('unknown cells are not walkable and carry terrain void', { skip: !REAL_AVAILABLE }, async () => {
  // R3, the safety rule. A cell nobody observed must not be traversable: "no evidence" is not evidence
  // of floor. This is asserted by label, not by a total, so a plausible wrong mapping is caught.
  const { run, root, id } = await realEmission();
  const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
  const loaded = await store.load(id);
  const walkable = loaded.walkable!;
  const terrain = loaded.terrain!;

  let unknownSeen = 0;
  for (let i = 0; i < run.grid.labels.length; i++) {
    if (run.grid.labels[i] !== LABEL_CODE.unknown) continue;
    unknownSeen += 1;
    assert.equal(walkable[i], 0, `unknown cell ${String(i)} must not be walkable`);
    assert.equal(terrain[i], 0, `unknown cell ${String(i)} must be terrain void`);
  }
  assert.ok(unknownSeen > 1000, `expected many unknown cells, saw ${String(unknownSeen)}`);
});

test('floor is walkable and wall blocks with terrain 2', { skip: !REAL_AVAILABLE }, async () => {
  const { run, root, id } = await realEmission();
  const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
  const loaded = await store.load(id);
  const walkable = loaded.walkable!;
  const terrain = loaded.terrain!;

  let floors = 0;
  let walls = 0;
  for (let i = 0; i < run.grid.labels.length; i++) {
    const label = run.grid.labels[i];
    if (label === LABEL_CODE.floor) {
      floors += 1;
      assert.equal(walkable[i], 1, `floor cell ${String(i)} must be walkable`);
      assert.equal(terrain[i], 1, `floor cell ${String(i)} must be terrain 1`);
    } else if (label === LABEL_CODE.wall) {
      walls += 1;
      assert.equal(walkable[i], 0, `wall cell ${String(i)} must not be walkable`);
      assert.equal(terrain[i], 2, `wall cell ${String(i)} must be terrain 2`);
    }
  }
  assert.ok(floors > 0 && walls > 0, `expected floors and walls, saw ${String(floors)}/${String(walls)}`);
  // The measured populations, so a silent relabelling shows up here rather than only in a total.
  assert.equal(floors, 848, `floor count ${String(floors)}`);
  assert.equal(walls, 1573, `wall count ${String(walls)}`);
});

test('provenance.bin is listed in meta.files', { skip: !REAL_AVAILABLE }, async () => {
  // R4. A file the manifest does not mention can be rewritten without `verify` noticing, which would
  // make the per-cell record worthless as evidence.
  const { root, id } = await realEmission();
  const meta = JSON.parse(
    await readFile(join(root, id, 'meta.json'), 'utf8'),
  ) as { files?: Record<string, string>; hashes?: { files?: string } };

  assert.ok(meta.files !== undefined, 'meta.json must carry a files map');
  assert.ok('interpret/provenance.bin' in meta.files!, 'provenance must be in meta.files');
  assert.ok('interpret/interpret.json' in meta.files!, 'the report must be in meta.files too');
  assert.match(meta.files!['interpret/provenance.bin']!, /^(?:sha256:)?[0-9a-f]{64}$/);
  // The digest must be over the file's real bytes, not a placeholder.
  const bytes = await readFile(join(root, id, 'interpret', 'provenance.bin'));
  const { createHash } = await import('node:crypto');
  const expected = createHash('sha256').update(bytes).digest('hex');
  assert.ok(
    meta.files!['interpret/provenance.bin']!.endsWith(expected),
    'the recorded digest must be the hash of the file on disk',
  );
  assert.ok(meta.hashes?.files?.startsWith('sha256:'), 'files digest must be recorded');
});

test('tampering with provenance.bin is detected', { skip: !REAL_AVAILABLE }, async () => {
  // The point of R4: not that the file exists, but that changing it fails verification.
  const { run, root, id } = await realEmission();
  void run;
  const scratch = await mkdtemp(join(tmpdir(), 'p4-tamper-'));
  try {
    // Copy the emitted map so the shared fixture stays pristine.
    const { cp } = await import('node:fs/promises');
    await cp(join(root, id), join(scratch, id), { recursive: true });
    const store = new MapStore(scratch, { safeFs: createDefaultSafeFs(scratch) });

    const before = await store.verify(id);
    assert.equal(before.ok, true, `clean copy must verify: ${JSON.stringify(before.issues)}`);

    const path = join(scratch, id, 'interpret', 'provenance.bin');
    const original = await readFile(path);
    const tampered = Buffer.from(original);
    tampered[0] = tampered[0]! ^ 0xff;
    await writeFile(path, tampered);

    const after = await store.verify(id);
    assert.equal(after.ok, false, 'a modified provenance must fail verification');
    assert.ok(
      after.issues.some((issue) => issue.code === 'FILES_HASH_MISMATCH'),
      `expected FILES_HASH_MISMATCH, saw ${JSON.stringify(after.issues)}`,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('base.ext.interpret carries all six facts and frames_covered', { skip: !REAL_AVAILABLE }, async () => {
  // The contract downstream tools read. `frames_covered` is the one that stops a 26%-verified map from
  // being mistaken for a fully verified one.
  const { root, id } = await realEmission();
  const base = JSON.parse(await readFile(join(root, id, 'base.json'), 'utf8')) as {
    ext?: { interpret?: Record<string, unknown> };
  };
  const interpret = base.ext?.interpret;
  assert.ok(interpret !== undefined, 'base.ext.interpret must exist');

  for (const key of [
    'schema',
    'provenance',
    'report',
    'low_confidence_cells',
    'unresolved_components',
    'coverage_ratio',
    'frames_covered',
    'native_tile',
    'extent',
  ]) {
    assert.ok(key in interpret!, `base.ext.interpret must carry ${key}`);
  }
  assert.equal(interpret!.schema, 'dsh-map/interpret/1');
  assert.equal(interpret!.frames_covered, 0.2619);
  assert.equal(interpret!.native_tile, 32);
  assert.equal(interpret!.extent, 'limited-coverage');
  assert.equal(interpret!.low_confidence_cells, 2532);
});

test('the visual layer round-trips through visual.bin', { skip: !REAL_AVAILABLE }, async () => {
  const { root, id } = await realEmission();
  const bytes = await readFile(join(root, id, 'visual.bin'));
  const decoded = decodeVisualBinary(bytes);
  assert.equal(decoded.terrainCount, 1153);
  assert.equal(decoded.cols, 73);
  assert.equal(decoded.rows, 55);
  assert.equal(decoded.tileSize, 32);
  assert.equal(decoded.terrain.length, 4015);
});

test('the emitted map verifies cleanly', { skip: !REAL_AVAILABLE }, async () => {
  const { root, id } = await realEmission();
  const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
  const report = await store.verify(id);
  assert.equal(report.ok, true, `issues: ${JSON.stringify(report.issues)}`);
  assert.equal(report.issues.length, 0);
});

test('the summary reports the measured counts', { skip: !REAL_AVAILABLE }, async () => {
  const { summary } = await realEmission();
  assert.equal(summary.cells, 4015);
  assert.equal(summary.observed, 2427);
  assert.equal(summary.lowConfidence, 2532);
  assert.equal(summary.framesCovered, 0.2619);
  assert.ok(Math.abs(summary.coverageRatio - 0.6045) < 0.001);
});

// --- L2: the library refuses stores and targets that are not this pipeline's ---

/** A hand-built map saved into `root`, so the store holds something the pipeline did not write. */
async function putHandBuilt(root: string, id: string): Promise<void> {
  const { fixture } = await import('./helpers.ts');
  const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
  const hand = fixture('maze', { id, width: 8, height: 8 });
  await store.save(hand.base, hand);
}

test('case 13: a store holding a hand-built map is refused before anything is written', { skip: !REAL_AVAILABLE }, async () => {
  // L2's whole reason to exist. The repository store is exactly this shape ¡ª 12 maps, none with
  // ext.interpret ¡ª so a CLI path check that gets bypassed still meets a refusal here.
  const { run, placed } = await realRun();
  const root = await mkdtemp(join(tmpdir(), 'f9-foreign-'));
  try {
    await putHandBuilt(root, 'hand_built');
    const handBytes = await readFile(join(root, 'hand_built', 'base.json'));
    const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });

    await assert.rejects(
      () => emitBase(store, run, { id: '_interpret_foreign', tile: 32, frames: placed }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'INTERPRET_STORE_FOREIGN');
        return true;
      },
    );
    // Nothing was created, and the hand-built map is byte-identical.
    assert.equal(existsSync(join(root, '_interpret_foreign')), false);
    assert.deepEqual(await readFile(join(root, 'hand_built', 'base.json')), handBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('case 14: the same id cannot be emitted twice without --replace', { skip: !REAL_AVAILABLE }, async () => {
  const { run, placed } = await realRun();
  const root = await mkdtemp(join(tmpdir(), 'f9-twice-'));
  try {
    const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
    const id = '_interpret_twice';
    await emitBase(store, run, { id, tile: 32, frames: placed });
    const first = await readFile(join(root, id, 'base.json'));

    await assert.rejects(
      () => emitBase(store, run, { id, tile: 32, frames: placed }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'INTERPRET_TARGET_EXISTS');
        return true;
      },
    );
    assert.deepEqual(await readFile(join(root, id, 'base.json')), first);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('case 15: allowReplace rewrites a map this pipeline produced', { skip: !REAL_AVAILABLE }, async () => {
  const { run, placed } = await realRun();
  const root = await mkdtemp(join(tmpdir(), 'f9-replace-'));
  try {
    const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
    const id = '_interpret_replace';
    const first = await emitBase(store, run, { id, tile: 32, frames: placed });
    assert.equal(first.base.version, 1);

    const second = await emitBase(store, run, { id, tile: 32, frames: placed, allowReplace: true });
    assert.equal(second.base.version, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('case 16: --replace does not apply to a map without ext.interpret', { skip: !REAL_AVAILABLE }, async () => {
  // The one branch `allowReplace` must never reach: overwriting somebody's hand-built map is not a
  // trade-off a flag can authorize. Uses the target branch (step 1), not the foreign loop (step 2), so
  // the store holds only the one hand-built map.
  const { run, placed } = await realRun();
  const root = await mkdtemp(join(tmpdir(), 'f9-notinterpret-'));
  try {
    await putHandBuilt(root, '_interpret_squatter');
    const handBytes = await readFile(join(root, '_interpret_squatter', 'base.json'));
    const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });

    await assert.rejects(
      () => emitBase(store, run, { id: '_interpret_squatter', tile: 32, frames: placed, allowReplace: true }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'INTERPRET_TARGET_NOT_INTERPRET');
        return true;
      },
    );
    assert.deepEqual(await readFile(join(root, '_interpret_squatter', 'base.json')), handBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- P3: the texture source contract ---

test('a default run carries no textures', { skip: !REAL_AVAILABLE }, async () => {
  // The default `interpret` must allocate nothing for the texture stage. If it did, every plain
  // interpretation would pay ~9 MiB and half a second for a layer it never uses.
  const { run } = await realRun();
  assert.equal(run.textures, undefined);
});

test('emitBase refuses to guess a texture source', { skip: !REAL_AVAILABLE }, async () => {
  // `frames` and `textures` are both optional, so "neither" has to be an error rather than an empty atlas.
  // A silently textureless map is indistinguishable from one whose capture had no observations.
  const { run } = await realRun();
  const root = await mkdtemp(join(tmpdir(), 'p3-no-source-'));
  try {
    const store = new MapStore(root, { safeFs: createDefaultSafeFs(root) });
    await assert.rejects(
      () => emitBase(store, run, { id: '_interpret_no_source', tile: 32 }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'EMIT_BASE_NO_TEXTURE_SOURCE');
        return true;
      },
    );
    // The check runs before `store.save`, so a refused emit leaves no half-written map behind.
    assert.equal(existsSync(join(root, '_interpret_no_source')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
