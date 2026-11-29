import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MapStore } from '../src/map/store.ts';
import { MapAdmin } from '../src/host/admin.ts';
import { fixture, cleanup, tempDir } from './helpers.ts';

/**
 * When a save earns a new version.
 *
 * The rule is "content hash unchanged *and* stored base unchanged". Testing only the hash would miss `name`,
 * `dependencies` and `assets`, which the hash deliberately excludes but a reader can see. Testing only the
 * stored base would miss nothing but is harder to reason about, so both halves are asserted here.
 */

function snapshotCount(dir: string, id: string): number {
  try {
    return readdirSync(join(dir, id, 'versions')).filter((name) => name.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

function blank(id: string, width = 12, height = 10) {
  const result = fixture('empty', { width, height, id });
  return { base: result.base, layers: { walkable: result.walkable! } };
}

/** Flip one tile, producing a genuinely different content hash. */
function flip(walkable: Uint8Array, index = 0): Uint8Array {
  const copy = Uint8Array.from(walkable);
  copy[index] = copy[index] === 1 ? 0 : 1;
  return copy;
}

test('V1: saving identical content twice does not advance the version', async () => {
  const dir = await tempDir('v1-');
  try {
    const store = new MapStore(dir);
    const { base, layers } = blank('v1_map');
    const first = await store.save(base, layers);
    const snapshotsAfterFirst = snapshotCount(dir, 'v1_map');

    const second = await store.save(first, layers);
    assert.equal(second.version, first.version, 'an unchanged save keeps its version');
    assert.equal(second.hash, first.hash);
    assert.equal(snapshotCount(dir, 'v1_map'), snapshotsAfterFirst, 'a no-op must not add a snapshot');
  } finally {
    await cleanup(dir);
  }
});

test('V2: a one-tile change advances the version by exactly one and snapshots once', async () => {
  const dir = await tempDir('v2-');
  try {
    const store = new MapStore(dir);
    const { base, layers } = blank('v2_map');
    const first = await store.save(base, layers);

    const changed = await store.save(first, { walkable: flip(layers.walkable) });
    assert.equal(changed.version, first.version + 1);
    assert.notEqual(changed.hash, first.hash);
    assert.equal(snapshotCount(dir, 'v2_map'), 1, 'exactly one snapshot for the replaced version');
  } finally {
    await cleanup(dir);
  }
});

test('V3: renaming a map advances the version without a new snapshot', async () => {
  const dir = await tempDir('v3-');
  try {
    const store = new MapStore(dir);
    const { base, layers } = blank('v3_map');
    const first = await store.save(base, layers);

    // `name` is excluded from the content hash, so the hash cannot see this edit. It is still a change a reader
    // sees, which is why the rule compares the stored base as well.
    const renamed = await store.save({ ...first, name: 'a different name' }, layers);
    assert.equal(renamed.version, first.version + 1, 'a visible rename must advance the version');
    assert.equal(renamed.hash, first.hash, 'the content hash deliberately ignores the name');
    assert.equal(
      snapshotCount(dir, 'v3_map'),
      0,
      'no snapshot: snapshots are keyed by hash, and the hash did not move, so there is no target to restore',
    );
  } finally {
    await cleanup(dir);
  }
});

test('V4: a meta-only change does not advance the version', async () => {
  const dir = await tempDir('v4-');
  try {
    const store = new MapStore(dir);
    const { base, layers } = blank('v4_map');
    const first = await store.save(base, layers);

    // `save` rewrites `meta` unconditionally, so "meta differs" is not something a caller expressed. Treating it
    // as a change would put every save back to bumping the version.
    const edited = await store.save(
      { ...first, meta: { ...first.meta, confidence: 0.42, status: 'draft' } },
      layers,
    );
    assert.equal(edited.version, first.version, 'meta is rewritten by save, so it cannot drive the version');
    assert.equal(edited.hash, first.hash);
    assert.equal(snapshotCount(dir, 'v4_map'), 0);
  } finally {
    await cleanup(dir);
  }
});

test('V5: a caller-supplied higher version is respected', async () => {
  const dir = await tempDir('v5-');
  try {
    const store = new MapStore(dir);
    const { base, layers } = blank('v5_map');
    const first = await store.save(base, layers);

    // Rollback passes `current.version + 1`. The rule decides the floor, never the ceiling: a caller that knows
    // it is writing a later version must not be pulled back down to `previous + 1`.
    const jumped = await store.save({ ...first, version: first.version + 5 }, layers);
    assert.equal(jumped.version, first.version + 5);
    assert.equal(jumped.hash, first.hash, 'the version is not part of the content hash');
  } finally {
    await cleanup(dir);
  }
});

test('V6: a no-op save leaves exactly one "current version" rollback target', async () => {
  const dir = await tempDir('v6-');
  try {
    const store = new MapStore(dir);
    const { base, layers } = blank('v6_map');
    await store.save(base, layers);
    const current = await store.save(base, layers);

    const targets = await new MapAdmin(store).rollbackTargets('v6_map');
    assert.equal(targets.filter((target) => target.note === 'current version').length, 1);
    const hashes = targets.map((target) => target.hash);
    assert.equal(new Set(hashes).size, hashes.length, 'no duplicate hash may appear twice');
    assert.equal(targets[0]!.hash, current.hash);
  } finally {
    await cleanup(dir);
  }
});
