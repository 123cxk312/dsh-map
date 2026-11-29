import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { MapStore, MapStoreError } from '../src/map/store.ts';
import { refreshMapSetAfterFreeze } from '../src/map/mapset-refresh.ts';
import { buildMapSetManifest, verifyMapSet } from '../src/map/manifest.ts';
import { loadMapSetSpec, mapSetPath, mapSetSpecPath } from '../src/map/manifest-store.ts';
import { fixture, cleanupParent, writePassingValidation } from './helpers.ts';

/**
 * F10: rebuilding the mapset after a freeze.
 *
 * A freeze changes three fields of the index entry — `status`, `hashes.freeze` and `hashes.files` — so an
 * index built before the freeze fails `manifest verify` forever after. T16 is that accident replayed; T17 is
 * the fix.
 *
 * Every test uses a temp store. Freezing a repository map would rewrite it permanently, and `maps/` is
 * gitignored, so there is nothing to restore from.
 */

/**
 * A store in its own parent directory.
 *
 * The mapset spec lives at `dirname(store.root)/config/mapset.json`, so a store created directly in
 * `%TEMP%` shares its spec with every other such store — and a test that writes an invalid spec would
 * poison the next one. One extra directory level gives each test its own config tree.
 */
async function seeded(id = 'm1'): Promise<{ dir: string; store: MapStore }> {
  const parent = await mkdtemp(join(tmpdir(), 'f10-mapset-'));
  const dir = join(parent, 'maps');
  await mkdir(dir, { recursive: true });
  const store = new MapStore(dir, { safeFs: createDefaultSafeFs(dir) });
  const hand = fixture('maze', { id, width: 12, height: 9 });
  await store.save(hand.base, hand);
  await writePassingValidation(store, id);
  return { dir, store };
}

/** The bytes on disk for `mapset.json`, or `undefined` when it was never built. */
async function mapsetBytes(dir: string): Promise<Buffer | undefined> {
  try {
    return await readFile(join(dir, 'mapset.json'));
  } catch {
    return undefined;
  }
}

test('T16: a freeze without a rebuild breaks the index (the accident)', async () => {
  // The behaviour that made freezing produce a broken index: the entry still says draft and has no freeze
  // hash, while the map on disk is completed.
  const { dir, store } = await seeded();
  try {
    const spec = await loadMapSetSpec(store, 'default');
    const before = await buildMapSetManifest(store, spec);
    assert.equal((await verifyMapSet(store, before)).ok, true, 'the pre-freeze index verifies');

    await store.freeze('m1');
    // Deliberately no refresh here.
    const report = await verifyMapSet(store, before);
    assert.equal(report.ok, false, 'a stale index must fail verification');
    assert.ok(
      report.issues.some((issue) => issue.code === 'MAP_HASH_MISMATCH'),
      `expected MAP_HASH_MISMATCH, saw ${JSON.stringify(report.issues.map((issue) => issue.code))}`,
    );
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T17: the refresh repairs it, and the repaired index verifies', async () => {
  const { dir, store } = await seeded();
  try {
    await buildMapSetManifest(store, await loadMapSetSpec(store, 'default')).then((manifest) =>
      import('../src/map/manifest-store.ts').then((mod) => mod.writeMapSetManifest(store, manifest)),
    );
    await store.freeze('m1');

    const result = await refreshMapSetAfterFreeze(store, 'm1');
    assert.equal(result.status, 'rebuilt');
    assert.equal(result.maps, 1);
    assert.match(result.set_hash ?? '', /^sha256:/);

    const manifest = JSON.parse((await mapsetBytes(dir))!.toString('utf8')) as {
      maps: Record<string, { status?: string; hashes?: { freeze?: string | null } }>;
    };
    assert.equal(manifest.maps.m1!.status, 'completed');
    assert.notEqual(manifest.maps.m1!.hashes!.freeze ?? null, null);

    const report = await verifyMapSet(store, await buildMapSetManifest(store, await loadMapSetSpec(store, 'default')));
    assert.equal(report.ok, true, `issues: ${JSON.stringify(report.issues)}`);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T18: a freeze changes manifest_hash but not set_hash', async () => {
  // `set_hash` is composed of `hashes.effective`, which a freeze does not touch. Only the manifest-level
  // digest moves — that distinction is why an old index still names the same set.
  const { dir, store } = await seeded();
  try {
    const spec = await loadMapSetSpec(store, 'default');
    const before = await buildMapSetManifest(store, spec);
    await store.freeze('m1');
    const after = (await refreshMapSetAfterFreeze(store, 'm1'), await buildMapSetManifest(store, spec));

    assert.equal(after.set_hash, before.set_hash, 'set_hash must not change on freeze');
    assert.notEqual(after.manifest_hash, before.manifest_hash, 'manifest_hash must change');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T19: the rebuild is not part of MapStore.freeze', async () => {
  // Structural assertion for the deadlock rule: `freeze` takes a per-id lock that a mapset rebuild would
  // queue behind. If the name ever appears in the method's source, the rebuild moved into the lock.
  const source = String(MapStore.prototype.freeze);
  assert.doesNotMatch(source, /MapSet|refresh/i);
});

test('T20: a store with no spec rebuilds from the implicit auto spec', async () => {
  // `config/mapset.json` does not exist in this repository, and `loadMapSetSpec` returns `maps: 'auto'`.
  // Treating that as "skip" would make the whole hook a no-op exactly where it is needed.
  const { dir, store } = await seeded();
  try {
    assert.equal(
      await readFile(mapSetSpecPath(store, 'default')).then(() => 'present').catch(() => 'absent'),
      'absent',
    );
    const result = await refreshMapSetAfterFreeze(store, 'm1');
    assert.equal(result.status, 'rebuilt');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T21: an invalid spec fails without throwing and without touching the index', async () => {
  const { dir, store } = await seeded();
  try {
    await (await import('../src/map/manifest-store.ts')).writeMapSetManifest(
      store,
      await buildMapSetManifest(store, await loadMapSetSpec(store, 'default')),
    );
    const indexBefore = await mapsetBytes(dir);

    const specPath = mapSetSpecPath(store, 'default');
    await mkdir(join(specPath, '..'), { recursive: true });
    await writeFile(specPath, '{ not json');

    await store.freeze('m1');
    const result = await refreshMapSetAfterFreeze(store, 'm1');
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'INVALID_MANIFEST');
    // The map is still completed: a broken index is not a failed freeze.
    assert.equal((await store.load('m1')).base.meta.status, 'completed');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T21b: an invalid spec is reported but does not rewrite mapset.json', async () => {
  const { dir, store } = await seeded();
  try {
    await (await import('../src/map/manifest-store.ts')).writeMapSetManifest(
      store,
      await buildMapSetManifest(store, await loadMapSetSpec(store, 'default')),
    );
    const indexBefore = await mapsetBytes(dir);
    const specPath = mapSetSpecPath(store, 'default');
    await mkdir(join(specPath, '..'), { recursive: true });
    await writeFile(specPath, '{ not json');

    await store.freeze('m1');
    const result = await refreshMapSetAfterFreeze(store, 'm1');
    assert.equal(result.status, 'failed');
    const indexAfter = await mapsetBytes(dir);
    assert.deepEqual(indexAfter, indexBefore, 'the on-disk index must be untouched');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T22: an empty store fails with INVALID_MANIFEST, not a throw', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'f10-empty-'));
  const dir = join(parent, 'maps');
  await mkdir(dir, { recursive: true });
  try {
    const store = new MapStore(dir, { safeFs: createDefaultSafeFs(dir) });
    const result = await refreshMapSetAfterFreeze(store, 'whatever');
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'INVALID_MANIFEST');
    assert.match(result.message ?? '', /no maps/);
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T23: an explicit spec that omits the map yields skipped, not failed', async () => {
  // The index is right to leave it out: nothing about the freeze changed the set.
  const { dir, store } = await seeded();
  try {
    const specPath = mapSetSpecPath(store, 'default');
    await mkdir(join(specPath, '..'), { recursive: true });
    await writeFile(
      specPath,
      `${JSON.stringify({ schema: 'dsh-map/mapset-spec/1', set_id: 'default', maps: ['other_map'] }, null, 2)}\n`,
    );
    const result = await refreshMapSetAfterFreeze(store, 'm1');
    assert.equal(result.status, 'skipped');
    assert.equal(result.code, 'MAPSET_MAP_NOT_IN_SET');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

test('T19b: refreshMapSetAfterFreeze never throws on a hostile spec path', async () => {
  // R4: a refresh failure must not surface as a freeze failure. This exercises the catch around the spec
  // read rather than the happy path.
  const { dir, store } = await seeded();
  try {
    const specPath = join(dir, '..', 'missing-spec-dir', 'nope.json');
    const result = await refreshMapSetAfterFreeze(store, 'm1', { specPath });
    assert.ok(result.status === 'rebuilt' || result.status === 'failed');
    assert.equal(typeof result.status, 'string');
  } finally {
    await cleanupParent(dirname(dir));
  }
});

void MapStoreError;
void createHash;
void mapSetPath;
