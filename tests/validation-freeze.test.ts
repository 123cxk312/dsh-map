import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MapStore, MapStoreError } from '../src/map/store.ts';
import { computeValidationCodeHash } from '../src/map/validation-code.ts';
import { cleanup, fixture, tempDir, writePassingValidation } from './helpers.ts';

/**
 * Freezing is the format's only immutability primitive, so what it certifies
 * matters: after a freeze, the content hash is what a reader trusts. Certifying a
 * map on the strength of a report that measured a different map, a different
 * checker, or a failing check would mint that trust for something never verified.
 *
 * Before this, `freeze` ran `validateBase` and wrote the base — it never read
 * `validation.json` at all.
 */

async function seeded(id = 'freeze_gate'): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id });
  await store.save(result.base, result);
  return { dir, store };
}

function isStoreError(code: string) {
  return (error: unknown): boolean =>
    error instanceof MapStoreError && error.code === code;
}

test('freeze refuses a map with no validation report', async () => {
  const { dir, store } = await seeded();
  try {
    await assert.rejects(
      () => store.freeze('freeze_gate', 'test'),
      (error: unknown) => {
        assert.ok(isStoreError('VALIDATION_MISSING')(error));
        // The message must say what to do; a bare code leaves the reader stuck.
        assert.match((error as Error).message, /finalize/);
        assert.match((error as Error).message, /Next:/);
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('freeze accepts a report that measured this map with this checker', async () => {
  const { dir, store } = await seeded();
  try {
    await writePassingValidation(store, 'freeze_gate');
    const frozen = await store.freeze('freeze_gate', 'test');
    assert.equal(frozen.meta.status, 'completed');
  } finally {
    await cleanup(dir);
  }
});

test('freeze refuses a report for a different content hash', async () => {
  const { dir, store } = await seeded();
  try {
    await writePassingValidation(store, 'freeze_gate');
    // Change the map after the report was produced: the verdict is now about bytes
    // that no longer exist. `name` would not do — it is excluded from the content
    // hash by design — so the change is to an entity, which is hashed.
    const loaded = await store.load('freeze_gate');
    await store.save(
      {
        ...loaded.base,
        entities: { ...loaded.base.entities, pois: [{ id: 'P9', pos: [3, 3], kind: 'shop' }] },
      },
      {},
    );
    const changed = await store.load('freeze_gate');
    await assert.rejects(
      () => store.freeze('freeze_gate', 'test'),
      (error: unknown) => {
        assert.ok(isStoreError('VALIDATION_STALE')(error));
        assert.match((error as Error).message, new RegExp(changed.base.hash.slice(0, 20)));
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('freeze refuses a report produced by different validation code', async () => {
  const { dir, store } = await seeded();
  try {
    const codeHash = await computeValidationCodeHash();
    await writePassingValidation(store, 'freeze_gate', {
      // Same content hash, different checker: the verdict came from logic that is
      // no longer running, so it says nothing about what would happen now.
      code_hash: `sha256:${'0'.repeat(64)}`,
    });
    assert.notEqual(`sha256:${'0'.repeat(64)}`, codeHash);
    await assert.rejects(
      () => store.freeze('freeze_gate', 'test'),
      (error: unknown) => {
        assert.ok(isStoreError('VALIDATION_STALE')(error));
        assert.match((error as Error).message, /validation code/);
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('a report without a code hash is stale, not trusted', async () => {
  // Reports written before the field existed cannot say which checker produced
  // them. Treating their absence as a match would let the oldest reports through
  // the strictest gate.
  const { dir, store } = await seeded();
  try {
    await writePassingValidation(store, 'freeze_gate');
    const path = join(dir, 'freeze_gate', 'validation.json');
    const { readFile } = await import('node:fs/promises');
    const report = JSON.parse(await readFile(path, 'utf8'));
    delete report.code_hash;
    await writeFile(path, JSON.stringify(report));
    await assert.rejects(
      () => store.freeze('freeze_gate', 'test'),
      isStoreError('VALIDATION_STALE'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('freeze refuses a report whose checks failed', async () => {
  const { dir, store } = await seeded();
  try {
    await writePassingValidation(store, 'freeze_gate', {
      summary: { pass: 20, fail: 2, skip: 3, unmeasured: 1 },
    });
    await assert.rejects(
      () => store.freeze('freeze_gate', 'test'),
      (error: unknown) => {
        assert.ok(isStoreError('VALIDATION_FAILED')(error));
        assert.match((error as Error).message, /2 failing/);
        assert.match((error as Error).message, /Next:/);
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('unmeasured checks do not block a freeze', async () => {
  // Most maps have checks whose evidence is not collected (B-11 measures layer
  // bytes, B-18 has no implementation). Refusing every freeze over them would make
  // the gate unusable rather than stricter.
  const { dir, store } = await seeded();
  try {
    await writePassingValidation(store, 'freeze_gate', {
      summary: { pass: 15, fail: 0, skip: 3, unmeasured: 5 },
    });
    const frozen = await store.freeze('freeze_gate', 'test');
    assert.equal(frozen.meta.status, 'completed');
  } finally {
    await cleanup(dir);
  }
});

test('freeze refuses a report that is not valid JSON', async () => {
  const { dir, store } = await seeded();
  try {
    await mkdir(join(dir, 'freeze_gate'), { recursive: true });
    await writeFile(join(dir, 'freeze_gate', 'validation.json'), '{not json');
    await assert.rejects(
      () => store.freeze('freeze_gate', 'test'),
      (error: unknown) => {
        assert.ok(isStoreError('VALIDATION_STALE')(error));
        assert.match((error as Error).message, /not valid JSON/);
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});

test('verify reports validation state without failing file integrity', async () => {
  // A stale report is not a corrupt map: the bytes can be perfect while the quality
  // report measured a different hash. Folding it into `issues` would make
  // `verify --all` fail on healthy maps after every checker change.
  const { dir, store } = await seeded();
  try {
    const report = await store.verify('freeze_gate');
    assert.equal(report.ok, true, 'a map with no report still has valid files');
    assert.equal(report.validation.status, 'missing');
    assert.deepEqual(report.issues, []);

    await writePassingValidation(store, 'freeze_gate');
    const fresh = await store.verify('freeze_gate');
    assert.equal(fresh.validation.status, 'ok');
    assert.equal(fresh.validation.report_hash_match, true);
    assert.ok(fresh.validation.code_hash !== null);

    // Move the map on: the report no longer matches. Same reason as above — the
    // change must touch hashed content, not metadata that is excluded.
    const loaded = await store.load('freeze_gate');
    await store.save(
      {
        ...loaded.base,
        entities: { ...loaded.base.entities, pois: [{ id: 'P9', pos: [4, 4], kind: 'shop' }] },
      },
      {},
    );
    const stale = await store.verify('freeze_gate');
    assert.equal(stale.ok, true, 'stale validation must not fail file integrity');
    assert.equal(stale.validation.status, 'stale');
    assert.equal(stale.validation.report_hash_match, false);
    assert.deepEqual(stale.issues, []);
  } finally {
    await cleanup(dir);
  }
});
