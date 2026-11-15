#!/usr/bin/env node
import { basename, dirname, resolve } from 'node:path';
import { MapStore, contentHash, HASH_PROFILE } from '../lib/index.js';

function fail(message) {
  console.error(`ACCEPT FAIL ${message}`);
  process.exitCode = 1;
}

function assert(condition, message) {
  if (!condition) fail(message);
}

async function main() {
  const mapDir = resolve(process.argv[2] ?? 'maps/rpg_dungeon_2');
  const store = new MapStore(dirname(mapDir));
  const id = basename(mapDir);
  const loaded = await store.load(id);
  const layers = {
    walkable: loaded.walkable,
    solid: loaded.solid,
    terrain: loaded.terrain,
    ladders: loaded.ladders,
  };
  const base = loaded.base;
  assert(base.meta.hash_profile === HASH_PROFILE, `hash profile is ${String(base.meta.hash_profile)}`);
  const baseline = contentHash(base, layers);

  const deleted = structuredClone(base);
  const deletedMeta = deleted.meta;
  for (const key of ['status', 'verified_at', 'completed_at', 'completed_by', 'freeze_hash']) {
    delete deletedMeta[key];
  }
  assert(contentHash(deleted, layers) === baseline, 'delete vs baseline differs');

  const nulled = structuredClone(base);
  nulled.meta.status = null;
  nulled.meta.verified_at = null;
  nulled.meta.completed_at = null;
  nulled.meta.completed_by = null;
  nulled.meta.freeze_hash = null;
  assert(contentHash(nulled, layers) === baseline, 'null vs delete differs');

  const confidence = structuredClone(base);
  confidence.meta.confidence = 0.99;
  confidence.meta.source = 'import';
  confidence.meta.author = 'acceptance';
  confidence.version = 999;
  confidence.name = 'acceptance-renamed';
  confidence.ext = { acceptance: true };
  assert(contentHash(confidence, layers) === baseline, 'metadata change altered content hash');

  if (layers.walkable !== undefined) {
    const changed = new Uint8Array(layers.walkable);
    changed[0] = changed[0] === 1 ? 0 : 1;
    assert(
      contentHash(base, { ...layers, walkable: changed }) !== baseline,
      'walkable change did not alter content hash',
    );
  }

  if (layers.ladders !== undefined) {
    // Removing one ladder tile must move the hash: ladders decide which routes
    // exist, so a map commits to their shape. A map with no ladder tiles still
    // carries the layer, and adding one is the mutation that matters.
    const changed = new Uint8Array(layers.ladders);
    const setIndex = changed.findIndex((value) => value !== 0);
    if (setIndex >= 0) changed[setIndex] = 0;
    else changed[0] = 1;
    assert(
      contentHash(base, { ...layers, ladders: changed }) !== baseline,
      'ladder change did not alter content hash',
    );
  }

  assert(base.hash === baseline, `base.hash ${base.hash} != computed ${baseline}`);
  const verification = await store.verify(id);
  assert(verification.ok, `verify issues: ${JSON.stringify(verification.issues)}`);

  if (process.exitCode !== 1) {
    console.log(
      `ACCEPT ${id} PASS profile=${base.meta.hash_profile} content=${baseline} visual=${verification.hashes.visual ?? 'none'} files=${verification.hashes.files ?? 'none'} checked=${verification.files_checked}`,
    );
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
