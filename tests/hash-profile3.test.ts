import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, cleanup, tempDir } from './helpers.ts';
import { hashBase } from '../src/core/hash/base.ts';
import {
  contentHash,
  HASH_PROFILE,
  HASH_PROFILE_EXCLUDE_AUDIT,
  LEGACY_HASH_PROFILE,
} from '../src/map/hash.ts';
import { MapStore } from '../src/map/store.ts';
import { PUBLISHED_MAPS } from './interpret-write-base-guard.ts';

/** Pins are all for `id: 'hash_pin'`; the id participates in the hash, so changing it re-derives them. */
const PIN = {
  t1: 'sha256:45f9447d4c3b4d28462dacf202530249440c85b6ac864cc706227370c3ef02fe',
  t2Before: 'sha256:1f22dbef8e374280d247aa527afc7e2905e5ad110278636d4ee65b6d279e2f88',
  t2After: 'sha256:b327eb15a33395903795899bed6651e0870e1980d2b20c9d8da5d20572edfa1e',
  t3: 'sha256:bd6b1a1f70d0c1e069f5ee25575a438b6c44cc82f283884c5620daf674d6f1e6',
  t4: 'sha256:dfc7bbe12d359812b7c0a215f8eef4310bf7fce15ec08d24758e8c212ab853cd',
  t5: 'sha256:7226f56ea674fe0990d21d458bb5ae50ed9a6884d9de2a437d33a79ff647b260',
} as const;

function pinned() {
  const result = fixture('rooms', { width: 21, height: 15, id: 'hash_pin' });
  const layers = {
    ...(result.walkable === undefined ? {} : { walkable: result.walkable }),
    ...(result.solid === undefined ? {} : { solid: result.solid }),
    ...(result.terrain === undefined ? {} : { terrain: result.terrain }),
  };
  return { base: result.base, layers };
}

/** Mirrors the production deep walk; used only to build the "no audit anywhere" input. */
function stripAuditDeep(value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) stripAuditDeep(entry);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  delete record.audit;
  for (const key of Object.keys(record)) stripAuditDeep(record[key]);
}

test('hashBase defaults are byte-identical to contentHash at the default profile', () => {
  const { base, layers } = pinned();
  assert.equal(hashBase(base, layers), PIN.t1);
  assert.equal(contentHash(base, layers, { profile: HASH_PROFILE }), PIN.t1);
  assert.equal(hashBase(base, layers), contentHash(base, layers, { profile: HASH_PROFILE }));
});

test('every shipped map still matches hashBase with its own declared profile', async () => {
  // The default argument has to stay `/2`: if `stripAudit` leaked into it, this is the check that notices,
  // because the shipped maps are all `/2` and carry audit blocks between them.
  const store = new MapStore('maps');
  const listed = await store.listWithStatus();
  assert.equal(listed.degraded, false);
  // Every published map must be listed. The count is deliberately not pinned: the maintainer's store holds more
  // maps than a clone does, and "exactly N directories" is not a property of a published repository.
  const ids = new Set(listed.maps.map((summary) => summary.id));
  for (const id of PUBLISHED_MAPS) assert.ok(ids.has(id), `${id} must be listed`);
  for (const summary of listed.maps) {
    const loaded = await store.load(summary.id);
    const layers = {
      walkable: loaded.walkable,
      solid: loaded.solid,
      terrain: loaded.terrain,
    };
    assert.equal(loaded.base.meta.hash_profile, HASH_PROFILE, summary.id);
    assert.equal(hashBase(loaded.base, layers), loaded.base.hash, summary.id);
    assert.equal(
      contentHash(loaded.base, layers, { profile: loaded.base.meta.hash_profile }),
      loaded.base.hash,
      summary.id,
    );
  }
});

test('audit edits move hash/2 but not hash/3', () => {
  const { base, layers } = pinned();
  base.entities!.spawns![0]!.audit!.confidence = 0.5;
  assert.equal(contentHash(base, layers, { profile: HASH_PROFILE }), PIN.t2Before);

  const edited = structuredClone(base);
  edited.entities!.spawns![0]!.audit!.confidence = 0.51;
  assert.equal(contentHash(edited, layers, { profile: HASH_PROFILE }), PIN.t2After);
  assert.notEqual(PIN.t2After, PIN.t1, 'a /2 map must move when provenance moves');

  assert.equal(contentHash(base, layers, { profile: HASH_PROFILE_EXCLUDE_AUDIT }), PIN.t3);
  assert.equal(contentHash(edited, layers, { profile: HASH_PROFILE_EXCLUDE_AUDIT }), PIN.t3);
});

test('hash/3 accepts a map with no audit blocks at all', () => {
  const { base, layers } = pinned();
  const stripped = structuredClone(base);
  stripAuditDeep(stripped);
  assert.equal(
    contentHash(stripped, layers, { profile: HASH_PROFILE_EXCLUDE_AUDIT }),
    PIN.t3,
  );
});

test('hash/3 is a different domain from a stripped hash/2', () => {
  // Without the prefix change these two collide, because the normalised JSON is identical once audit is gone.
  const { base, layers } = pinned();
  const stripped = structuredClone(base);
  stripAuditDeep(stripped);
  const at2 = contentHash(stripped, layers, { profile: HASH_PROFILE });
  const at3 = contentHash(stripped, layers, { profile: HASH_PROFILE_EXCLUDE_AUDIT });
  assert.equal(at2, PIN.t4);
  assert.equal(at3, PIN.t3);
  assert.notEqual(at2, at3);
});

test('the legacy profile is untouched, and the write path refuses hash/3', async () => {
  const { base, layers } = pinned();
  assert.equal(contentHash(base, layers, { profile: LEGACY_HASH_PROFILE }), PIN.t5);
  assert.equal(HASH_PROFILE, 'dsh-map/hash/2');
  assert.equal(HASH_PROFILE_EXCLUDE_AUDIT, 'dsh-map/hash/3');

  // `save` rewrites `meta.hash_profile` to `/2` unconditionally. For a `/3` base that would store a hash
  // computed in one domain under the name of another, so it refuses instead. This is the half of the profile
  // support that is deliberately *not* implemented yet.
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 21, height: 15, id: 'hash_write_guard' });
    const write3 = structuredClone(result.base);
    write3.meta.hash_profile = HASH_PROFILE_EXCLUDE_AUDIT;
    await assert.rejects(
      () => store.save(write3, result),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { code?: string }).code, 'HASH_PROFILE_UNSUPPORTED');
        return true;
      },
    );
    // A `/2` base still saves: the guard must not be a blanket refusal.
    await store.save(result.base, result);
    assert.equal(
      (await store.load('hash_write_guard')).base.meta.hash_profile,
      HASH_PROFILE,
    );

    // `rehash` and `migrateLayout` recompute the hash too, so they inherit the same refusal. Flip the stored
    // profile to `/3` and let `load` recompute with it — that is exactly the state a future `/3` map would have.
    const basePath = join(dir, 'hash_write_guard', 'base.json');
    const saved = JSON.parse(readFileSync(basePath, 'utf8')) as typeof result.base;
    saved.meta.hash_profile = HASH_PROFILE_EXCLUDE_AUDIT;
    await writeFile(basePath, `${JSON.stringify(saved, null, 2)}\n`);
    assert.equal(
      (await store.load('hash_write_guard')).base.meta.hash_profile,
      HASH_PROFILE_EXCLUDE_AUDIT,
    );

    for (const call of [
      () => store.rehash('hash_write_guard'),
      () => store.migrateLayout('hash_write_guard'),
    ]) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { code?: string }).code, 'HASH_PROFILE_UNSUPPORTED');
        return true;
      });
    }
  } finally {
    await cleanup(dir);
  }
});
