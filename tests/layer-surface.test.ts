import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MapStore, MapStoreError } from '../src/map/store.ts';
import { contentHash } from '../src/map/hash.ts';
import { VISUAL_HASH_SCHEMA } from '../src/map/visual-hash.ts';
import { HASH_LAYER_ORDER } from '../src/core/hash/index.ts';
import { layersOf } from '../src/map/layers.ts';
import { buildMapSetManifest, verifyMapSet } from '../src/map/manifest.ts';
import { mergeVarSet } from '../src/map/merge.ts';
import { runValidationReport } from '../src/map/validation-report.ts';
import { parseVarPatch, varSetHash, type VarSet } from '../src/map/var.ts';
import { cleanup, fixture, tempDir, writePassingValidation } from './helpers.ts';

/**
 * Every surface that hashes or rewrites the binary layers must agree on the
 * layer set.
 *
 * The ladder layer was added to the hash preimage, but only `load`/`save` were
 * updated at first. `freeze` then rewrote `chunks/` with three layers — deleting
 * `ladders.bin` — and computed a `freeze_hash` that `load` rejected. No shipped
 * map has ladders, so every test stayed green. This file is the gate that makes
 * a ladder map go through the whole pipeline instead of trusting one path.
 */

const WIDTH = 8;
const HEIGHT = 8;
const LADDER_INDEX = 4 * WIDTH + 4;

interface LadderMap {
  readonly dir: string;
  readonly store: MapStore;
  readonly id: string;
}

async function ladderMap(id = 'ladder_surface'): Promise<LadderMap> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: WIDTH, height: HEIGHT, id });
  const walkable = Uint8Array.from(result.walkable!);
  const ladders = new Uint8Array(walkable.length);
  walkable[LADDER_INDEX] = 1;
  ladders[LADDER_INDEX] = 1;
  await store.save(result.base, { walkable, ladders });
  return { dir, store, id };
}

function ladderChunkPath(dir: string, id: string): string {
  return join(dir, id, 'chunks', '0_0', 'ladders.bin');
}

/** Byte/bit of the ladder tile inside the 64-wide chunk bitboard. */
function ladderBit(): { byte: number; bit: number } {
  const x = LADDER_INDEX % WIDTH;
  const y = Math.floor(LADDER_INDEX / WIDTH);
  // Chunks are always 64 wide, so the stored stride is 8 even for this 8x8 map;
  // tile (4,y) lives in byte y*8, not byte y.
  return { byte: y * 8 + (x >> 3), bit: x & 7 };
}

test('save and load keep the ladder layer and its file', async () => {
  const { dir, store, id } = await ladderMap();
  try {
    const loaded = await store.load(id);
    assert.equal(loaded.ladders?.[LADDER_INDEX], 1);
    assert.equal(loaded.base.layers.ladders?.chunked, true);
    assert.equal(layersOf(loaded).ladders?.length, WIDTH * HEIGHT);
    assert.equal(existsSync(ladderChunkPath(dir, id)), true);
    assert.equal(loaded.base.hash, contentHash(loaded.base, layersOf(loaded)));
  } finally {
    await cleanup(dir);
  }
});

test('freeze keeps ladders.bin and writes a hash that load accepts', async () => {
  const { dir, store, id } = await ladderMap();
  try {
    await writePassingValidation(store, id);
    await store.freeze(id);

    // Before the fix `writeFiles` removed chunks/ and rewrote three layers, so
    // this file was gone while base.json still referenced it.
    assert.equal(existsSync(ladderChunkPath(dir, id)), true);

    // Before the fix `freeze_hash` was computed without ladders while `load`
    // checked with them, so freezing the map made it unloadable.
    const frozen = await store.load(id);
    assert.equal(frozen.ladders?.[LADDER_INDEX], 1);
    assert.equal(frozen.base.meta.status, 'completed');

    const report = await store.verify(id);
    assert.deepEqual(report.issues, []);
    assert.equal(report.ok, true);
  } finally {
    await cleanup(dir);
  }
});

test('rehash preserves ladders and the file', async () => {
  const { dir, store, id } = await ladderMap();
  try {
    const before = await store.load(id);
    const rehashed = await store.rehash(id);
    assert.equal(existsSync(ladderChunkPath(dir, id)), true);
    assert.equal(rehashed.hash, before.base.hash, 'nothing but version/meta changed');

    const after = await store.load(id);
    assert.equal(after.ladders?.[LADDER_INDEX], 1);
    assert.equal(after.base.hash, contentHash(after.base, layersOf(after)));
  } finally {
    await cleanup(dir);
  }
});

test('migrate-layout preserves ladders and the file', async () => {
  const { dir, store, id } = await ladderMap('ladder_migrate');
  try {
    await store.migrateLayout(id, { evidence: 'surface-test' });
    assert.equal(existsSync(ladderChunkPath(dir, id)), true);

    const loaded = await store.load(id);
    assert.equal(loaded.ladders?.[LADDER_INDEX], 1);
    assert.equal(loaded.base.layers.ladders?.path, 'chunks');
    assert.equal(loaded.base.hash, contentHash(loaded.base, layersOf(loaded)));
  } finally {
    await cleanup(dir);
  }
});

test('manifest hashes include ladders, and moving one changes set_hash', async () => {
  const { dir, store, id } = await ladderMap('ladder_set');
  try {
    const first = await buildMapSetManifest(store, {
      schema: 'dsh-map/mapset-spec/1',
      set_id: 'ladder_set_default',
      maps: [id],
      edges: [],
      assets: [],
    });
    const loaded = await store.load(id);
    assert.equal(first.maps[id]?.hashes.base, loaded.base.hash);
    assert.equal((await verifyMapSet(store, first)).ok, true);

    // The version bumps, but version is excluded from the hash: only the ladder
    // bytes move. If ladders were missing from the preimage, set_hash would not
    // change here.
    const walkable = Uint8Array.from(loaded.walkable!);
    const ladders = Uint8Array.from(loaded.ladders!);
    ladders[LADDER_INDEX] = 0;
    ladders[2 * WIDTH + 2] = 1;
    walkable[2 * WIDTH + 2] = 1;
    await store.save({ ...loaded.base, hash: '' }, { walkable, ladders });

    const second = await buildMapSetManifest(store, {
      schema: 'dsh-map/mapset-spec/1',
      set_id: 'ladder_set_default',
      maps: [id],
      edges: [],
      assets: [],
    });
    assert.notEqual(second.set_hash, first.set_hash, 'a ladder change must move set_hash');
    assert.notEqual(second.maps[id]?.hashes.base, first.maps[id]?.hashes.base);
  } finally {
    await cleanup(dir);
  }
});

test('validation-report accepts a ladder map and counts ladders in its hash', async () => {
  const { dir, store, id } = await ladderMap('ladder_report');
  try {
    const loaded = await store.load(id);
    const report = await runValidationReport(loaded, {});
    const byId = (checkId: string) => {
      const found = report.checks.find((check) => check.id === checkId);
      assert.ok(found !== undefined, `missing check ${checkId}`);
      return found;
    };
    // B-20 would fail before the fix: content was recomputed from three layers
    // while base.hash committed to four.
    assert.equal(byId('B-20').status, 'pass');
    // B-11 is `unmeasured` by design: it compares layer bytes against a memory
    // budget, which cannot be the reason a map fails. What this test cares about is
    // that ladders are counted, which the metric carries.
    assert.equal(byId('B-11').status, 'unmeasured');
    assert.match(byId('B-11').metric ?? '', /decoded layers/);
    assert.equal(byId('B-16').status, 'pass');
    assert.deepEqual(
      (report.hash_spec as { layer_order: string[] }).layer_order.slice(-1),
      ['ladders'],
    );
    assert.ok(
      (report.hash_spec as { layer_encoding: Record<string, string> }).layer_encoding.ladders,
    );
  } finally {
    await cleanup(dir);
  }
});

test('tampering with ladders.bin is detected by verify and load', async () => {
  const { dir, store, id } = await ladderMap('ladder_tamper');
  try {
    await writePassingValidation(store, id);
    await store.freeze(id);
    const path = ladderChunkPath(dir, id);
    const raw = await readFile(path);
    const { byte, bit } = ladderBit();
    const tampered = Buffer.from(raw);
    tampered[byte] = tampered[byte]! ^ (1 << bit);
    await writeFile(path, tampered);

    const report = await store.verify(id);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.path.includes('ladders') || issue.code === 'FILES_HASH_MISMATCH'));

    await assert.rejects(
      () => store.load(id, { verifyFiles: 'none' }),
      (error: unknown) =>
        error instanceof MapStoreError &&
        (error.code === 'FREEZE_HASH_MISMATCH' || error.code === 'MAP_INVALID'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('tampering with walkable.bin under a ladder is detected', async () => {
  const { dir, store, id } = await ladderMap('ladder_walkable_tamper');
  try {
    await writePassingValidation(store, id);
    await store.freeze(id);
    const path = join(dir, id, 'chunks', '0_0', 'walkable.bin');
    const raw = await readFile(path);
    // Clear the walkable bit under the ladder. The ladder layer still says
    // ladder, so this must be rejected as a contradiction, not routed around.
    const { byte, bit } = ladderBit();
    const tampered = Buffer.from(raw);
    tampered[byte] = tampered[byte]! & ~(1 << bit);
    await writeFile(path, tampered);

    const report = await store.verify(id);
    assert.equal(report.ok, false);
    await assert.rejects(
      () => store.load(id, { verifyFiles: 'none' }),
      (error: unknown) => error instanceof MapStoreError && error.code === 'MAP_INVALID',
    );
  } finally {
    await cleanup(dir);
  }
});

test('a VAR patch that removes walkable under a ladder is rejected', async () => {
  const { dir, store, id } = await ladderMap('ladder_var');
  try {
    const loaded = await store.load(id);
    const patch = parseVarPatch({
      schema: 'dsh-map/var/1',
      var_id: 'break_ladder',
      map_id: id,
      scope: 'quest',
      priority: 10,
      when: { quest: 'Q1', state: 'done' },
      chunks: [
        {
          cx: 0,
          cy: 0,
          tiles: [{ x: 4, y: 4, layer: 'walkable', from: 1, to: 0 }],
        },
      ],
      entities: [],
      portals: [],
      regions: [],
      meta: { source: 'human', confidence: 0.9, version: 1 },
    });
    const varSet: VarSet = {
      map_id: id,
      context: { quests: { Q1: 'done' } },
      vars: [patch],
      var_set_hash: varSetHash(id, [patch]),
    };

    assert.throws(
      () => mergeVarSet(loaded, varSet),
      (error: unknown) =>
        error instanceof Error &&
        (error as Error & { code?: string }).code === 'ERR_VAR_TARGET',
    );
  } finally {
    await cleanup(dir);
  }
});

test('the zero-dependency verifier tracks the hash constants', async () => {
  // `tools/verify-map.mjs` deliberately imports nothing from src, so it has to
  // repeat the constants. It drifted twice: it still used visual-hash/1 after the
  // main implementation moved to /2 (a false red gate on every visual map), and
  // it listed three layers after ladders joined the hash. Pin both.
  const source = await readFile(new URL('../tools/verify-map.mjs', import.meta.url), 'utf8');
  assert.ok(
    source.includes(`schema: '${VISUAL_HASH_SCHEMA}'`),
    'verify-map.mjs visual schema is stale',
  );
  const match = /const LAYER_ORDER = \[(.*?)\];/s.exec(source);
  assert.ok(match !== null, 'verify-map.mjs has no LAYER_ORDER');
  const names = [...match[1]!.matchAll(/'([^']+)'/g)].map((item) => item[1]!);
  assert.deepEqual(names, [...HASH_LAYER_ORDER]);
});
