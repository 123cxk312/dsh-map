import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { MapStore, MapStoreError } from '../src/map/store.ts';
import type { BaseMap } from '../src/map/types.ts';

/**
 * P4: the three interpret freeze gates.
 *
 * A map produced by `emitBase` is honest about being partial — 2532 low-confidence cells, 9 unresolved
 * components, 26% frame coverage — so it must not freeze by default. Each gate is tested on its own, with
 * the other two already satisfied, so a failure names the gate rather than "some gate fired".
 *
 * The allowances are tested as hard as the refusals: a `--allow-*` flag that neither passes the gate nor
 * records that it did would be worse than no gate, because it would look like oversight.
 */

/** A class-5 base map with no interpret extension: the shape every non-interpreted map has. */
function plainBase(id: string): BaseMap {
  return {
    schema: 'dsh-map/1',
    id,
    game: 'fixture',
    name: id,
    version: 1,
    hash: '',
    profile: {
      perspective: 'top_down',
      movement: 'grid4',
      gravity: false,
      abilities: [],
      interaction: 'proximity',
      view: 'top_down',
      canonical: 'grid2d',
    },
    chunk: { size: [64, 64], count: [1, 1] },
    coord: {
      type: 'grid2d',
      unit: 'tile',
      size: [8, 8],
      origin: [0, 0],
      screen: [256, 256],
      calibration: { type: 'affine2d', matrix: [1, 0, 0, 0, 1, 0], rmse: 0, method: 'manual' },
    },
    layers: { walkable: { format: 'bitboard', path: 'chunks', stride: 8, chunked: true } },
    entities: { spawns: [], pois: [] },
    rules: {
      fog: false,
      team_size: 1,
      build_grid: 1,
      movement: 'grid4',
      corner_cutting: false,
      gravity: false,
      abilities: [],
      interaction: 'proximity',
    },
    meta: {
      status: 'draft',
      source: 'manual',
      confidence: 1,
      verified_at: new Date().toISOString(),
      author: 'test',
      freeze_hash: null,
      completed_at: null,
      completed_by: null,
      hash_profile: 'dsh-map/hash/2',
    },
  };
}

/** The same map, declaring an interpret extension with the given summary. */
function interpretBase(
  id: string,
  summary: { lowConfidence?: number; unresolved?: number; framesCovered?: number },
): BaseMap {
  const base = plainBase(id);
  base.ext = {
    interpret: {
      schema: 'dsh-map/interpret/1',
      provenance: 'interpret/provenance.bin',
      report: 'interpret.json',
      low_confidence_cells: summary.lowConfidence ?? 0,
      unresolved_components: summary.unresolved ?? 0,
      coverage_ratio: 0.6045,
      frames_covered: summary.framesCovered ?? 1,
      native_tile: 32,
      extent: 'limited-coverage',
    },
  };
  return base;
}

/** A walkable-all-ones layer for an 8x8 map. */
function allWalkable(): Uint8Array {
  return new Uint8Array(64).fill(1);
}

/** Build a store in a temp root, save the base, write provenance, write a passing validation report. */
async function prepare(
  base: BaseMap,
  options: { provenance?: boolean } = {},
): Promise<{ root: string; store: MapStore; id: string }> {
  const root = await mkdtemp(join(tmpdir(), 'p4-freeze-'));
  const store = new MapStore(root, { safeFs: createDefaultSafeFs(root, { audit: true }) });
  const saved = await store.save(base, { walkable: allWalkable() });

  if (options.provenance !== false) {
    // `emitBase` writes 13-byte header + 4 bytes per cell. The gate only checks existence, so a
    // correctly-sized placeholder is enough here; the real bytes are covered by the emitBase tests.
    const bytes = Buffer.alloc(13 + 64 * 4);
    bytes.write('DSHP', 0, 'ascii');
    bytes.writeUInt8(1, 4);
    bytes.writeUInt16LE(32, 5);
    bytes.writeUInt16LE(32, 7);
    bytes.writeUInt32LE(64, 9);
    await store.safeFs.writeFileAtomic(
      { path: join(root, saved.id, 'interpret', 'provenance.bin'), mode: 'write', purpose: 'map' },
      bytes,
    );
  }

  // Validation must exist and pass, or the gate under test would never be reached.
  const report = {
    map_id: saved.id,
    hash: saved.hash,
    code_hash: await validationCodeHash(),
    summary: { pass: 5, fail: 0, skip: 2 },
  };
  await store.safeFs.writeFileAtomic(
    { path: join(root, saved.id, 'validation.json'), mode: 'write', purpose: 'map' },
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return { root, store, id: saved.id };
}

/** The code hash the store expects, so the fixture cannot drift from the real check. */
async function validationCodeHash(): Promise<string> {
  const module = await import('../src/map/validation-code.ts');
  return module.validationCodeHash();
}

/** The audit lines the freeze gate wrote, filtered from the ordinary file-operation traffic. */
async function allowanceLines(root: string): Promise<Array<{ level?: string; decision?: string; rootLabel?: string }>> {
  const path = join(root, '.audit', 'security.jsonl');
  if (!existsSync(path)) return [];
  const text = await readFile(path, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { level?: string; decision?: string; rootLabel?: string })
    // The sink records every allowed file operation too, so the gate's own entries are the degraded ones.
    .filter((entry) => entry.decision === 'degrade');
}

test('a low-confidence map refuses to freeze by default', async () => {
  const { root, store, id } = await prepare(interpretBase('_interpret_lowconf', { lowConfidence: 2532 }));
  try {
    await assert.rejects(
      () => store.freeze(id),
      (error: unknown) => {
        assert.ok(error instanceof MapStoreError);
        assert.equal(error.code, 'INTERPRET_LOW_CONFIDENCE');
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('--allow-low-confidence passes and records an audit entry', async () => {
  const { root, store, id } = await prepare(interpretBase('_interpret_allow_low', { lowConfidence: 2532 }));
  try {
    const frozen = await store.freeze(id, 'test', { allowLowConfidence: true });
    assert.equal(frozen.meta.status, 'completed');

    const lines = await allowanceLines(root);
    assert.equal(lines.length, 1, 'the allowance must be audited exactly once, not silently');
    assert.equal(lines[0]!.decision, 'degrade');
    assert.equal(lines[0]!.level, 'warn');
    assert.match(lines[0]!.rootLabel ?? '', /INTERPRET_LOW_CONFIDENCE/);
    assert.match(lines[0]!.rootLabel ?? '', /low_confidence_cells=2532/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unresolved components refuse to freeze by default', async () => {
  const { root, store, id } = await prepare(interpretBase('_interpret_unresolved', { unresolved: 9 }));
  try {
    await assert.rejects(
      () => store.freeze(id),
      (error: unknown) => {
        assert.ok(error instanceof MapStoreError);
        assert.equal(error.code, 'INTERPRET_UNRESOLVED');
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('--allow-unresolved passes and records an audit entry', async () => {
  const { root, store, id } = await prepare(interpretBase('_interpret_allow_unres', { unresolved: 9 }));
  try {
    const frozen = await store.freeze(id, 'test', { allowUnresolved: true });
    assert.equal(frozen.meta.status, 'completed');
    const lines = await allowanceLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.rootLabel ?? '', /INTERPRET_UNRESOLVED/);
    assert.match(lines[0]!.rootLabel ?? '', /unresolved_components=9/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('limited frame coverage refuses to freeze by default', async () => {
  // This is the gate G21 fails on. 0.2619 is the measured value, and it must stay a refusal: a map
  // verifed on a quarter of its frames is a different artefact from one verified on all of them.
  const { root, store, id } = await prepare(
    interpretBase('_interpret_limited', { framesCovered: 0.2619 }),
  );
  try {
    await assert.rejects(
      () => store.freeze(id),
      (error: unknown) => {
        assert.ok(error instanceof MapStoreError);
        assert.equal(error.code, 'INTERPRET_LIMITED_COVERAGE');
        assert.match(error.message, /26\.2%/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('--allow-limited-coverage passes and records an audit entry', async () => {
  const { root, store, id } = await prepare(
    interpretBase('_interpret_allow_cov', { framesCovered: 0.2619 }),
  );
  try {
    const frozen = await store.freeze(id, 'test', { allowLimitedCoverage: true });
    assert.equal(frozen.meta.status, 'completed');
    const lines = await allowanceLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.rootLabel ?? '', /INTERPRET_LIMITED_COVERAGE/);
    assert.match(lines[0]!.rootLabel ?? '', /frames_covered=0\.2619/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('full coverage freezes without any flag', async () => {
  // The gate must not become a blanket refusal: a map that is genuinely fully verified should freeze
  // with no ceremony. Without this, "always throw" would pass every other test in this file.
  const { root, store, id } = await prepare(
    interpretBase('_interpret_full', { lowConfidence: 0, unresolved: 0, framesCovered: 0.85 }),
  );
  try {
    const frozen = await store.freeze(id);
    assert.equal(frozen.meta.status, 'completed');
    assert.equal((await allowanceLines(root)).length, 0, 'nothing was bypassed, so nothing is audited');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing provenance.bin refuses to freeze', async () => {
  const { root, store, id } = await prepare(
    interpretBase('_interpret_noprov', { framesCovered: 0.85 }),
    { provenance: false },
  );
  try {
    await assert.rejects(
      () => store.freeze(id),
      (error: unknown) => {
        assert.ok(error instanceof MapStoreError);
        assert.equal(error.code, 'INTERPRET_PROVENANCE_MISSING');
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the gate looks where emitBase writes', { skip: !existsSync(`${process.env.TEMP ?? ''}\\mapwork\\seq`) }, async () => {
  // The two halves have to agree on the path. Testing each in isolation would miss a mismatch: the
  // writer could put provenance at `provenance.bin` and the gate could look in `interpret/provenance.bin`,
  // and both tests would pass while every real map refused to freeze.
  const { emitBase } = await import('../src/image/interpret/emit-base.ts');
  const { interpretFrames } = await import('../src/image/interpret/pipeline.ts');
  const { loadFrames } = await import('../src/image/interpret/frames.ts');
  const dir = `${process.env.TEMP ?? ''}\\mapwork\\seq`;
  const run = await interpretFrames({
    inputDir: dir,
    tile: 32,
    dedupe: true,
    repairBudget: 0.02,
    safeFs: createDefaultSafeFs(dir),
  });
  const frames = await loadFrames(dir, { safeFs: createDefaultSafeFs(dir) });
  const placed = frames.filter((frame) => run.poses.has(frame.index));

  const root = await mkdtemp(join(tmpdir(), 'p4-freeze-path-'));
  try {
    const store = new MapStore(root, { safeFs: createDefaultSafeFs(root, { audit: true }) });
    const id = '_interpret_path';
    await emitBase(store, run, { id, tile: 32, frames: placed });

    // The file the extension names must be the file that exists.
    const declared = (await store.load(id)).base.ext?.interpret as { provenance?: string } | undefined;
    assert.equal(declared?.provenance, 'interpret/provenance.bin');
    assert.ok(
      existsSync(join(root, id, 'interpret', 'provenance.bin')),
      'the declared provenance path must exist on disk',
    );

    // And the gate must reach the *next* check rather than failing on provenance. Low confidence is the
    // first interpret gate after provenance, so that is what a bare freeze reports.
    const saved = await store.load(id);
    await store.safeFs.writeFileAtomic(
      { path: join(root, id, 'validation.json'), mode: 'write', purpose: 'map' },
      `${JSON.stringify(
        {
          map_id: id,
          hash: saved.base.hash,
          code_hash: await validationCodeHash(),
          summary: { pass: 5, fail: 0, skip: 2 },
        },
        null,
        2,
      )}\n`,
    );
    await assert.rejects(
      () => store.freeze(id),
      (error: unknown) => {
        assert.ok(error instanceof MapStoreError);
        assert.notEqual(
          error.code,
          'INTERPRET_PROVENANCE_MISSING',
          'provenance was written where the gate expects it',
        );
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a map without ext.interpret is not checked at all', async () => {
  // The gates are a condition on this pipeline's output, not a new rule for every map in the
  // repository. A plain map must freeze exactly as it did before.
  const { root, store, id } = await prepare(plainBase('plain_map'));
  try {
    const frozen = await store.freeze(id);
    assert.equal(frozen.meta.status, 'completed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a real emitted map refuses to freeze without the coverage flag', { skip: !existsSync(`${process.env.TEMP ?? ''}\\mapwork\\seq`) }, async () => {
  // End to end: the actual 4015-cell map, through the actual gate. This is the shipped behaviour, and
  // it must be a refusal — if it ever passes by default, the gate is not wired.
  const { emitBase } = await import('../src/image/interpret/emit-base.ts');
  const { interpretFrames } = await import('../src/image/interpret/pipeline.ts');
  const { loadFrames } = await import('../src/image/interpret/frames.ts');
  const dir = `${process.env.TEMP ?? ''}\\mapwork\\seq`;
  const safeFs = createDefaultSafeFs(dir);
  const run = await interpretFrames({ inputDir: dir, tile: 32, dedupe: true, repairBudget: 0.02, safeFs });
  const frames = await loadFrames(dir, { safeFs: createDefaultSafeFs(dir) });
  const placed = frames.filter((frame) => run.poses.has(frame.index));

  const root = await mkdtemp(join(tmpdir(), 'p4-freeze-real-'));
  try {
    const store = new MapStore(root, { safeFs: createDefaultSafeFs(root, { audit: true }) });
    const id = '_interpret_gate';
    await emitBase(store, run, { id, tile: 32, frames: placed });

    // `freeze` checks validation.json before the interpret gates, exactly as the shipped flow does —
    // `emitBase` produces a draft and `finalize` writes the report. Supplying a passing one is what
    // lets this test reach the gate it is about.
    const saved = await store.load(id);
    await store.safeFs.writeFileAtomic(
      { path: join(root, id, 'validation.json'), mode: 'write', purpose: 'map' },
      `${JSON.stringify(
        {
          map_id: id,
          hash: saved.base.hash,
          code_hash: await validationCodeHash(),
          summary: { pass: 5, fail: 0, skip: 2 },
        },
        null,
        2,
      )}\n`,
    );

    // Low confidence fires first (2532 cells), so that is the code a bare freeze reports.
    await assert.rejects(
      () => store.freeze(id),
      (error: unknown) => {
        assert.ok(error instanceof MapStoreError);
        assert.equal(error.code, 'INTERPRET_LOW_CONFIDENCE');
        return true;
      },
    );
    // With all three allowed it must go through, or the flags would be decorative.
    const frozen = await store.freeze(id, 'test', {
      allowLowConfidence: true,
      allowUnresolved: true,
      allowLimitedCoverage: true,
    });
    assert.equal(frozen.meta.status, 'completed');
    const lines = await allowanceLines(root);
    assert.equal(lines.length, 3, `expected three audit entries, saw ${String(lines.length)}`);
    assert.deepEqual(
      lines.map((line) => line.rootLabel?.split(' ')[0]).sort(),
      ['INTERPRET_LIMITED_COVERAGE', 'INTERPRET_LOW_CONFIDENCE', 'INTERPRET_UNRESOLVED'],
    );
    assert.equal((await store.verify(id)).ok, true, 'a frozen map must still verify');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
