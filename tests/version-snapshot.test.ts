import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MapAdmin } from '../src/host/admin.ts';
import { MapAdminActions } from '../src/host/admin-actions.ts';
import { MapStore } from '../src/map/store.ts';
import { contentHash, HASH_PROFILE } from '../src/map/hash.ts';
import { fixture, cleanup, tempDir, writePassingValidation } from './helpers.ts';
import { CORRUPTED_DIGEST, REPO_MAPS_DIGEST, RPG_DUNGEON_2_DIGEST, treeDigest } from './interpret-write-base-guard.ts';

/**
 * A map with three layers, so a rollback that forgets to pass them back is visible.
 *
 * `fixture('rooms')` only produces `walkable`; the solid and terrain arrays are derived here and are entirely
 * different from each other, so restoring the wrong one changes the hash.
 */
function layered(id: string, width = 21, height = 15, variant = 0) {
  const result = fixture('rooms', { width, height, id });
  const size = result.walkable!.length;
  const solid = new Uint8Array(size);
  for (let i = 0; i < size; i++) solid[i] = result.walkable![i] === 0 ? 1 : 0;
  const terrain = new Uint8Array(size);
  // A gradient rather than a constant: a constant array can coincide with a neighbour's bytes.
  // `variant` makes two versions of the same map differ in solid/terrain as well as walkable, which is what
  // catches a rollback that passes only `walkable` and silently keeps the newer other layers.
  for (let i = 0; i < size; i++) terrain[i] = (((i + variant * 3) * 7) % (width * height)) % 12;
  if (variant > 0) {
    for (let i = 0; i < size; i++) solid[i] = terrain[i]! % 2 === 0 ? 1 : 0;
  }
  return {
    base: result.base,
    layers: { walkable: result.walkable!, solid, terrain },
  };
}

async function snapshotFiles(dir: string, id: string): Promise<string[]> {
  try {
    return readdirSync(join(dir, id, 'versions')).sort();
  } catch {
    return [];
  }
}

test('T1: save writes a snapshot of the version it replaces', async () => {
  const dir = await tempDir('vs-t1-');
  try {
    const store = new MapStore(dir);
    const v1 = layered('snap_map');
    const first = await store.save(v1.base, v1.layers);
    const h1 = first.hash;

    // Second save with a genuinely different walkable so the hash moves.
    const v2 = layered('snap_map');
    const flipped = Uint8Array.from(v2.layers.walkable);
    flipped[0] = flipped[0] === 0 ? 1 : 0;
    const second = await store.save({ ...v2.base, version: 2 }, { ...v2.layers, walkable: flipped });
    assert.notEqual(second.hash, h1, 'the second save must produce a different content hash');

    const hex = h1.slice('sha256:'.length);
    const files = await snapshotFiles(dir, 'snap_map');
    assert.ok(files.includes(`${hex}.json`), `expected ${hex}.json, got ${files.join(',')}`);

    const snapshot = JSON.parse(
      readFileSync(join(dir, 'snap_map', 'versions', `${hex}.json`), 'utf8'),
    ) as { schema: string; hash: string; version: number; base: { version: number } };
    assert.equal(snapshot.schema, 'dsh-map/version/1');
    assert.equal(snapshot.hash, h1);
    assert.equal(snapshot.base.version, 1);

    // Chunk bytes must be captured: the next save overwrites them in place.
    const chunkDir = join(dir, 'snap_map', 'versions', hex, 'chunks');
    const walk = (path: string): string[] =>
      readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(path, entry.name)) : [join(path, entry.name)],
      );
    const chunks = walk(chunkDir);
    assert.ok(chunks.length > 0, 'the snapshot must carry chunk bytes');
    assert.ok(statSync(chunks[0]!).size > 0);
  } finally {
    await cleanup(dir);
  }
});

test('T2: rollback restores the old hash, bumps version and records the parent', async () => {
  const dir = await tempDir('vs-t2-');
  try {
    const store = new MapStore(dir);
    const actions = new MapAdminActions(store);

    const v1 = layered('rb_map', 21, 15, 1);
    const first = await store.save(v1.base, v1.layers);
    const h1 = first.hash;

    // Version two differs in solid and terrain as well as walkable. If `rollback` passed only `walkable`,
    // `save` would fall back to these newer layers and the restored hash would not equal `h1`.
    const v2 = layered('rb_map', 21, 15, 2);
    const flipped = Uint8Array.from(v2.layers.walkable);
    flipped[3] = flipped[3] === 0 ? 1 : 0;
    const second = await store.save({ ...v2.base, version: 2 }, { ...v2.layers, walkable: flipped });
    assert.notEqual(second.hash, h1, 'the two versions must differ in more than their version number');

    const result = await actions.rollback('rb_map', h1);
    assert.equal(result.restored, true, result.reason ?? '');
    assert.equal(result.hash, h1, 'the restored content hash must equal the target');
    assert.equal(result.from_version, second.version);
    assert.equal(result.to_version, second.version + 1);

    const loaded = await store.load('rb_map');
    assert.equal(loaded.base.meta.parent_version, h1);
    assert.equal(loaded.base.meta.status, 'draft');
    assert.equal(loaded.base.hash, h1);
    // All three layers survived the round trip; had `rollback` passed only `walkable`, `save` would have
    // fallen back to the *new* solid/terrain and the hash above would not match.
    assert.ok(loaded.solid !== undefined && loaded.terrain !== undefined);
  } finally {
    await cleanup(dir);
  }
});

test('T3: a missing snapshot is refused without writing anything', async () => {
  const dir = await tempDir('vs-t3-');
  try {
    const store = new MapStore(dir);
    const actions = new MapAdminActions(store);
    const v1 = layered('missing_map');
    await store.save(v1.base, v1.layers);

    const before = readdirSync(join(dir, 'missing_map')).sort();
    const beforeVersion = (await store.load('missing_map')).base.version;

    const result = await actions.rollback('missing_map', `sha256:${'0'.repeat(64)}`);
    assert.equal(result.restored, false);
    assert.match(result.reason ?? '', /no snapshot for this hash/);
    assert.match(result.reason ?? '', /snapshots are written on save/);

    assert.deepEqual(readdirSync(join(dir, 'missing_map')).sort(), before);
    assert.equal((await store.load('missing_map')).base.version, beforeVersion);
  } finally {
    await cleanup(dir);
  }
});

test('T4: a completed map refuses rollback and stays untouched', async () => {
  const dir = await tempDir('vs-t4-');
  try {
    const store = new MapStore(dir);
    const actions = new MapAdminActions(store);
    const v1 = layered('frozen_map');
    const first = await store.save(v1.base, v1.layers);
    const h1 = first.hash;

    const v2 = layered('frozen_map');
    const flipped = Uint8Array.from(v2.layers.walkable);
    flipped[5] = flipped[5] === 0 ? 1 : 0;
    await store.save({ ...v2.base, version: 2 }, { ...v2.layers, walkable: flipped });

    await writePassingValidation(store, 'frozen_map');
    const frozen = await store.freeze('frozen_map');

    const result = await actions.rollback('frozen_map', h1);
    assert.equal(result.restored, false);
    assert.match(result.reason ?? '', /completed/);
    assert.equal((await store.load('frozen_map')).base.hash, frozen.hash);
  } finally {
    await cleanup(dir);
  }
});

test('T5: rollbackTargets lists snapshots newest first and is deterministic', async () => {
  const dir = await tempDir('vs-t5-');
  try {
    const store = new MapStore(dir);
    const actions = new MapAdminActions(store);
    const first = await store.save(layered('multi_map').base, layered('multi_map').layers);
    for (let version = 2; version <= 4; version++) {
      const next = layered('multi_map');
      const flipped = Uint8Array.from(next.layers.walkable);
      flipped[version] = flipped[version] === 0 ? 1 : 0;
      await store.save({ ...next.base, version }, { ...next.layers, walkable: flipped });
    }

    const targets = await actions.rollbackTargets('multi_map');
    assert.ok(targets.length >= 2, `expected at least 2 targets, got ${targets.length}`);
    assert.equal(targets[0]!.note, 'current version');
    assert.ok(targets.slice(1).every((t) => t.note === 'snapshot'));
    for (let i = 1; i < targets.length; i++) {
      assert.ok(
        targets[i - 1]!.version >= targets[i]!.version,
        `versions must be descending: ${targets.map((t) => t.version).join(',')}`,
      );
    }
    // Not `localeCompare`: two runs on the same store must yield the identical list.
    assert.deepEqual(await actions.rollbackTargets('multi_map'), targets);
    assert.ok(targets.some((t) => t.hash === first.hash));
  } finally {
    await cleanup(dir);
  }
});

test('T6: parent_version does not enter the content hash', async () => {
  const dir = await tempDir('vs-t6-');
  try {
    const { base, layers } = layered('parent_map');
    const plain = structuredClone(base);
    const withParent = structuredClone(base);
    withParent.meta.parent_version = `sha256:${'a'.repeat(64)}`;

    assert.equal(
      contentHash(plain, layers, { profile: HASH_PROFILE }),
      contentHash(withParent, layers, { profile: HASH_PROFILE }),
    );
    // `JSON.stringify` keeps it, so it is persisted even though it is hash-neutral.
    assert.match(JSON.stringify(withParent), /"parent_version":"sha256:a{64}"/);
  } finally {
    await cleanup(dir);
  }
});

test('T7: retention keeps the newest five snapshots', async () => {
  const dir = await tempDir('vs-t7-');
  try {
    const store = new MapStore(dir);
    await store.save(layered('prune_map').base, layered('prune_map').layers);
    for (let version = 2; version <= 8; version++) {
      const next = layered('prune_map');
      const flipped = Uint8Array.from(next.layers.walkable);
      // Distinct content per save, so no two hashes collapse into one snapshot file.
      for (let i = 0; i < version; i++) flipped[i] = flipped[i] === 0 ? 1 : 0;
      await store.save({ ...next.base, version }, { ...next.layers, walkable: flipped });
    }
    const files = (await snapshotFiles(dir, 'prune_map')).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 5, `expected 5 snapshots, got ${files.join(',')}`);
    const dirs = readdirSync(join(dir, 'prune_map', 'versions'), { withFileTypes: true }).filter((e) =>
      e.isDirectory(),
    );
    assert.equal(dirs.length, 5, 'the chunk directories must be pruned with their JSON');

    const headers = await store.versionSnapshots('prune_map');
    assert.equal(headers.length, 5);
    for (let i = 1; i < headers.length; i++) {
      assert.ok(headers[i - 1]!.version >= headers[i]!.version);
    }
  } finally {
    await cleanup(dir);
  }
});

test('T8: the repository digests are unaffected', () => {
  assert.equal(treeDigest('maps', { skipTopLevelGenerated: true }), REPO_MAPS_DIGEST);
  assert.equal(treeDigest('maps/rpg_dungeon_2'), RPG_DUNGEON_2_DIGEST);
  assert.equal(treeDigest('maps/_CORRUPTED_rpg_dungeon_2_20261123'), CORRUPTED_DIGEST);
});

test('T9: snapshot file names are hex, never hashes with a colon', async () => {
  const dir = await tempDir('vs-t9-');
  try {
    const store = new MapStore(dir);
    await store.save(layered('hex_map').base, layered('hex_map').layers);
    const next = layered('hex_map');
    const flipped = Uint8Array.from(next.layers.walkable);
    flipped[1] = flipped[1] === 0 ? 1 : 0;
    await store.save({ ...next.base, version: 2 }, { ...next.layers, walkable: flipped });

    const names = await snapshotFiles(dir, 'hex_map');
    assert.ok(names.length > 0);
    for (const name of names) {
      assert.match(name, /^[0-9a-f]{64}(?:\.json)?$/, `${name} must be 64 hex characters`);
      assert.ok(!name.includes(':'), `${name} must not contain a colon (Windows ADS)`);
    }
  } finally {
    await cleanup(dir);
  }
});

test('T10: the admin view and the actions view agree', async () => {
  const dir = await tempDir('vs-t10-');
  try {
    const store = new MapStore(dir);
    await store.save(layered('agree_map').base, layered('agree_map').layers);
    const next = layered('agree_map');
    const flipped = Uint8Array.from(next.layers.walkable);
    flipped[2] = flipped[2] === 0 ? 1 : 0;
    await store.save({ ...next.base, version: 2 }, { ...next.layers, walkable: flipped });

    // Both call sites exist, and a divergence between them is invisible until a UI shows a stale list.
    assert.deepEqual(
      await new MapAdminActions(store).rollbackTargets('agree_map'),
      await new MapAdmin(store).rollbackTargets('agree_map'),
    );
  } finally {
    await cleanup(dir);
  }
});
