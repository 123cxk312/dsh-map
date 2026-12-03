import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, cleanup, tempDir } from './helpers.ts';
import {
  canonicalJson,
  contentHash,
  filesHash,
  freezeHash,
  HASH_PROFILE,
  HashProfileError,
  hashProfileOf,
  hashSpec,
  LEGACY_HASH_PROFILE,
  resolveHashProfile,
} from '../src/map/hash.ts';
import { MapStore } from '../src/map/store.ts';

function layersOf(result: ReturnType<typeof fixture>) {
  return {
    ...(result.walkable === undefined ? {} : { walkable: result.walkable }),
    ...(result.solid === undefined ? {} : { solid: result.solid }),
    ...(result.terrain === undefined ? {} : { terrain: result.terrain }),
  };
}

test('canonical JSON sorts keys, emits no whitespace and rejects non-finite numbers', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(canonicalJson([3, { b: 2, a: 1 }]), '[3,{"a":1,"b":2}]');
  assert.throws(() => canonicalJson({ value: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ value: Number.POSITIVE_INFINITY }), /non-finite/);
});

test('content hash deletes the five volatile meta keys instead of nulling them', () => {
  const result = fixture('rooms', { width: 21, height: 15, id: 'hash_delete_vs_null' });
  result.base.meta.hash_profile = HASH_PROFILE;
  const layers = layersOf(result);
  const baseline = contentHash(result.base, layers);

  const missing = structuredClone(result.base);
  const missingMeta = missing.meta as unknown as Record<string, unknown>;
  delete missingMeta.status;
  delete missingMeta.verified_at;
  delete missingMeta.completed_at;
  delete missingMeta.completed_by;
  delete missingMeta.freeze_hash;

  const nulled = structuredClone(result.base);
  nulled.meta.status = null as unknown as typeof nulled.meta.status;
  nulled.meta.verified_at = null as unknown as string;
  nulled.meta.completed_at = null;
  nulled.meta.completed_by = null;
  nulled.meta.freeze_hash = null;

  const filled = structuredClone(result.base);
  filled.meta.status = 'completed';
  filled.meta.verified_at = '2026-11-08T00:00:00.000Z';
  filled.meta.completed_at = '2026-11-08T00:00:00.000Z';
  filled.meta.completed_by = 'tester';
  filled.meta.freeze_hash = 'sha256:deadbeef';

  assert.equal(contentHash(missing, layers), baseline);
  assert.equal(contentHash(nulled, layers), baseline);
  assert.equal(contentHash(filled, layers), baseline);
});

test('content hash ignores confidence, source, author, version, name and ext', () => {
  const result = fixture('rooms', { width: 21, height: 15, id: 'hash_metadata_noise' });
  result.base.meta.hash_profile = HASH_PROFILE;
  const layers = layersOf(result);
  const baseline = contentHash(result.base, layers);

  const changed = structuredClone(result.base);
  changed.meta.confidence = 0.9;
  changed.meta.source = 'import';
  changed.meta.author = 'someone-else';
  changed.version = 99;
  changed.name = 'renamed map';
  changed.ext = { note: 'changed' };
  assert.equal(contentHash(changed, layers), baseline);
});

test('content hash changes when decoded map content changes', () => {
  const result = fixture('rooms', { width: 21, height: 15, id: 'hash_content' });
  result.base.meta.hash_profile = HASH_PROFILE;
  const layers = layersOf(result);
  const baseline = contentHash(result.base, layers);
  const walkable = new Uint8Array(result.walkable!);
  walkable[0] = walkable[0] === 1 ? 0 : 1;
  assert.notEqual(contentHash(result.base, { ...layers, walkable }), baseline);

  const renamed = structuredClone(result.base);
  renamed.entities.spawns = [{ ...renamed.entities.spawns![0]!, id: 'S9' }];
  assert.notEqual(contentHash(renamed, layers), baseline);
});

test('files hash covers content files but excludes regenerated deliverables', () => {
  const files: Record<string, string> = {
    'base.json': 'sha256:a',
    'chunks/0_0/walkable.bin': 'sha256:b',
    'visual.json': 'sha256:c',
    'visual.bin': 'sha256:d',
    'meta.json': 'sha256:e',
    'validation.json': 'sha256:f',
    'README.md': 'sha256:g',
    'preview.png': 'sha256:h',
    'preview.svg': 'sha256:i',
  };
  const baseline = filesHash(files);
  const deliverablesChanged = filesHash({
    ...files,
    'meta.json': 'sha256:other',
    'validation.json': 'sha256:other',
    'README.md': 'sha256:other',
    'preview.png': 'sha256:other',
    'preview.svg': 'sha256:other',
    'dyn/state.json': 'sha256:other',
    'dyn/player.png': 'sha256:other',
    'var/q12_done.json': 'sha256:other',
    'var/q12_done.preview.png': 'sha256:other',
    'log/events.jsonl': 'sha256:other',
    'log/part-0001.jsonl': 'sha256:other',
  });
  assert.equal(deliverablesChanged, baseline);
  assert.notEqual(filesHash({ ...files, 'visual.bin': 'sha256:other' }), baseline);
});

test('freeze hash is content-only for non-visual maps and composites visual maps', () => {
  const content = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
  const visual = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
  assert.equal(freezeHash(content, null), content);
  assert.notEqual(freezeHash(content, visual), content);
  assert.equal(freezeHash(content, visual), freezeHash(content, visual));
  assert.match(String(hashSpec().profile), /dsh-map\/hash\/2/);
});

test('resolveHashProfile does not silently default to legacy', () => {
  assert.throws(() => resolveHashProfile(undefined), HashProfileError);
  assert.throws(() => resolveHashProfile(null), HashProfileError);
  // The compatibility path is explicit: a map with no profile is treated as `/1`.
  assert.equal(hashProfileOf({ meta: {} } as never), LEGACY_HASH_PROFILE);
});

test('store verify detects chunk and metadata-file tampering', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 21, height: 15, id: 'hash_verify' });
    await store.save(result.base, result);
    assert.equal((await store.verify('hash_verify')).ok, true);

    const chunkPath = join(dir, 'hash_verify', 'chunks', '0_0', 'walkable.bin');
    const chunk = await readFile(chunkPath);
    chunk[0] = chunk[0]! ^ 0x01;
    await writeFile(chunkPath, chunk);
    const chunkReport = await store.verify('hash_verify');
    assert.equal(chunkReport.ok, false);
    assert.ok(
      chunkReport.issues.some(
        (issue) =>
          issue.path === 'chunks/0_0/walkable.bin' && issue.code === 'FILES_HASH_MISMATCH',
      ),
    );

    const result2 = fixture('rooms', { width: 21, height: 15, id: 'hash_verify_meta' });
    await store.save(result2.base, result2);
    const basePath = join(dir, 'hash_verify_meta', 'base.json');
    const base = JSON.parse(await readFile(basePath, 'utf8'));
    base.name = 'renamed without manifest update';
    await writeFile(basePath, `${JSON.stringify(base, null, 2)}\n`);
    const metaReport = await store.verify('hash_verify_meta');
    assert.equal(metaReport.ok, false);
    assert.ok(
      metaReport.issues.some((issue) => issue.path === 'base.json'),
      JSON.stringify(metaReport.issues),
    );
  } finally {
    await cleanup(dir);
  }
});

test('rehash upgrades a legacy v1 map to the v2 content hash', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 21, height: 15, id: 'hash_rehash' });
    await store.save(result.base, result);
    const basePath = join(dir, 'hash_rehash', 'base.json');
    const base = JSON.parse(await readFile(basePath, 'utf8'));
    base.meta.hash_profile = 'dsh-map/hash/1';
    delete base.meta.visual_hash;
    base.hash = contentHash(
      base,
      {
        walkable: result.walkable,
        ...(result.solid === undefined ? {} : { solid: result.solid }),
        ...(result.terrain === undefined ? {} : { terrain: result.terrain }),
      },
      { profile: 'dsh-map/hash/1' },
    );
    await writeFile(basePath, `${JSON.stringify(base, null, 2)}\n`);
    assert.equal((await store.load('hash_rehash')).hash_profile, 'dsh-map/hash/1');

    const rehashed = await store.rehash('hash_rehash');
    assert.equal(rehashed.meta.hash_profile, HASH_PROFILE);
    const report = await store.verify('hash_rehash');
    assert.equal(report.ok, true, JSON.stringify(report.issues));
    assert.equal(report.hash_profile, HASH_PROFILE);
  } finally {
    await cleanup(dir);
  }
});
