import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { MapStore } from '../src/map/store.ts';
import { contentHash, HASH_PROFILE } from '../src/map/hash.ts';
import { validateSchema } from '../src/map/schema.ts';
import { fixture } from './helpers.ts';
import { writePassingValidation } from './helpers.ts';
import type { BaseMap } from '../src/map/types.ts';

/**
 * F10: the freeze authorisation channel.
 *
 * `completed_by` is free-form, and four CLI paths all default to `"mapforge"`, so it cannot distinguish a
 * reviewed freeze from a build flag or a script. `freeze_authorization` is a closed set, decided by the
 * caller that knows who is asking, and never by an RPC parameter.
 *
 * The field lives in `meta`, which the content hash deletes wholesale, so adding it cannot change any
 * existing map's hash.
 */

/** A draft in a temp store, with a passing validation report so a freeze can reach the new field. */
async function seeded(id = 'auth_map'): Promise<{ dir: string; store: MapStore }> {
  const dir = await mkdtemp(join(tmpdir(), 'f10-auth-'));
  const store = new MapStore(dir, { safeFs: createDefaultSafeFs(dir) });
  const hand = fixture('maze', { id, width: 12, height: 9 });
  await store.save(hand.base, hand);
  await writePassingValidation(store, id);
  return { dir, store };
}

test('T8: a direct store.freeze defaults to library', async () => {
  // The honest default: a store call cannot know whether a human, a flag or another module asked.
  const { dir, store } = await seeded();
  try {
    const frozen = await store.freeze('auth_map');
    assert.equal(frozen.meta.freeze_authorization, 'library');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('T9: the actor and the channel are separate facts', async () => {
  const { dir, store } = await seeded();
  try {
    const frozen = await store.freeze('auth_map', 'alice', { authorization: 'cli-explicit' });
    assert.equal(frozen.meta.completed_by, 'alice');
    assert.equal(frozen.meta.freeze_authorization, 'cli-explicit');
    // And both survive a reload: they are on disk, not only in the returned object.
    const loaded = await store.load('auth_map');
    assert.equal(loaded.base.meta.completed_by, 'alice');
    assert.equal(loaded.base.meta.freeze_authorization, 'cli-explicit');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('T13: save() resets the channel to null', async () => {
  // A draft must not inherit "this was authorised". `save()` already resets `completed_by` for the same
  // reason; the new field is reset with it.
  const dir = await mkdtemp(join(tmpdir(), 'f10-reset-'));
  try {
    const store = new MapStore(dir, { safeFs: createDefaultSafeFs(dir) });
    const hand = fixture('maze', { id: 'reset_map', width: 10, height: 8 });
    const draft: BaseMap = {
      ...hand.base,
      meta: { ...hand.base.meta, freeze_authorization: 'human-settings' },
    };
    const saved = await store.save(draft, hand);
    assert.equal(saved.meta.freeze_authorization, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('T14: the channel does not participate in the content hash', async () => {
  // `meta` is deleted wholesale before hashing, so two maps differing only in this field must hash the
  // same. If this ever fails, every existing map's hash changes for a bookkeeping field.
  const hand = fixture('maze', { id: 'hash_map', width: 10, height: 8 });
  const withField: BaseMap = {
    ...hand.base,
    meta: { ...hand.base.meta, freeze_authorization: 'human-settings' },
  };
  const without: BaseMap = {
    ...hand.base,
    meta: { ...hand.base.meta, freeze_authorization: null },
  };
  const layers = { walkable: hand.walkable, terrain: hand.terrain };
  assert.equal(
    contentHash(withField, layers, { profile: HASH_PROFILE }),
    contentHash(without, layers, { profile: HASH_PROFILE }),
  );
});

test('T15: schema rejects an unknown channel', async () => {
  const hand = fixture('maze', { id: 'schema_map', width: 8, height: 8 });
  const bad = {
    ...hand.base,
    meta: { ...hand.base.meta, freeze_authorization: 'human' as unknown as 'library' },
  };
  const issues = validateSchema(bad);
  const issue = issues.find((entry) => entry.path === 'meta.freeze_authorization');
  assert.ok(issue !== undefined, `expected a meta.freeze_authorization issue, saw ${JSON.stringify(issues)}`);
  assert.equal(issue.level, 'error');

  // The four legal values and null pass.
  for (const value of ['human-settings', 'cli-explicit', 'cli-pipeline', 'library', null] as const) {
    const ok = {
      ...hand.base,
      meta: { ...hand.base.meta, freeze_authorization: value },
    };
    assert.equal(
      validateSchema(ok).some((entry) => entry.path === 'meta.freeze_authorization'),
      false,
      `channel ${String(value)} should be accepted`,
    );
  }
});

test('freezeBlockers reports what a freeze would refuse, without freezing', async () => {
  const { dir, store } = await seeded('blocker_map');
  try {
    // Before validation is written the map is blocked; the preview must say so and change nothing.
    const noValidation = await mkdtemp(join(tmpdir(), 'f10-block-'));
    try {
      const bare = new MapStore(noValidation, { safeFs: createDefaultSafeFs(noValidation) });
      const hand = fixture('maze', { id: 'bare_map', width: 8, height: 8 });
      await bare.save(hand.base, hand);
      const blockers = await bare.freezeBlockers('bare_map');
      assert.ok(blockers.length > 0, 'a map without validation is blocked');
      assert.equal(blockers[0]!.code, 'VALIDATION_MISSING');
      // Still a draft: asking what would stop a freeze must not freeze.
      assert.equal((await bare.load('bare_map')).base.meta.status, 'draft');
    } finally {
      await rm(noValidation, { recursive: true, force: true });
    }

    const clean = await store.freezeBlockers('blocker_map');
    assert.deepEqual(clean, []);
    assert.equal((await store.load('blocker_map')).base.meta.status, 'draft');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('freezeBlockers reports ALREADY_FROZEN rather than throwing', async () => {
  // A settings page that 500s because the map is already frozen is useless exactly when someone is trying
  // to understand the map.
  const { dir, store } = await seeded('done_map');
  try {
    await store.freeze('done_map');
    const blockers = await store.freezeBlockers('done_map');
    assert.equal(blockers.length, 1);
    assert.equal(blockers[0]!.code, 'ALREADY_FROZEN');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('freezeBlockers reports a missing map instead of throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'f10-missing-'));
  try {
    const store = new MapStore(dir, { safeFs: createDefaultSafeFs(dir) });
    const blockers = await store.freezeBlockers('nope');
    assert.equal(blockers.length, 1);
    assert.ok(blockers[0]!.code.length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
