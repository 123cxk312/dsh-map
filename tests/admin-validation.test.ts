import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MapAdmin } from '../src/host/admin.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

/**
 * Validation reporting for the settings page.
 *
 * `B-12 readability and audit` shipped failing for a healthy map. The check
 * needs the preview and README paths, and only `mapforge finalize` supplied
 * them: `runValidationReport` treats a missing path as "the file is absent", so
 * the settings page reported `preview=false` for a map that had a preview on
 * disk. Both files are deliverables of a different module, so the fix resolves
 * them in one place instead of trusting each caller.
 *
 * The other half is meaning: a `skip` is not a failure. Twelve inapplicable
 * checks next to one real one read as thirteen problems.
 */

async function seeded(id = 'b12_map'): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id });
  await store.save(result.base, result);
  return { dir, store };
}

/** Write the two deliverables `finalizeMap` produces next to a map. */
async function writeDeliverables(dir: string, id: string): Promise<void> {
  const mapDir = join(dir, id);
  await mkdir(mapDir, { recursive: true });
  await writeFile(join(mapDir, 'preview.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(mapDir, 'README.md'), `# ${id}\n\ndeliverable readme\n`);
}

function check(
  detail: {
    validation: {
      failureDetails: readonly { id: string }[];
      skippedDetails: readonly { id: string }[];
      unmeasuredDetails: readonly { id: string }[];
    };
  },
  id: string,
): { failing: boolean; skipped: boolean; unmeasured: boolean } {
  return {
    failing: detail.validation.failureDetails.some((entry) => entry.id === id),
    skipped: detail.validation.skippedDetails.some((entry) => entry.id === id),
    unmeasured: detail.validation.unmeasuredDetails.some((entry) => entry.id === id),
  };
}

test('B-12 passes once the deliverables exist on disk', async () => {
  const { dir, store } = await seeded();
  try {
    await writeDeliverables(dir, 'b12_map');
    const admin = new MapAdmin(store);

    // The regression: `detail()` used to call the report without the paths, so
    // the check reported preview=false even though preview.png was right there.
    const detail = await admin.detail('b12_map');
    assert.equal(check(detail, 'B-12').failing, false, 'B-12 must not fail when a preview exists');
  } finally {
    await cleanup(dir);
  }
});

test('B-12 fails only when a deliverable is genuinely missing', async () => {
  const { dir, store } = await seeded();
  try {
    // No preview, no README: this map really is not readable yet, so the check
    // is allowed to fail. Without this, the previous test could pass by
    // accident if the check were unconditionally passing.
    const admin = new MapAdmin(store);
    const detail = await admin.detail('b12_map');
    assert.equal(check(detail, 'B-12').failing, true, 'B-12 must fail without a preview');
    assert.ok(detail.validation.failureDetails.length > 0);
  } finally {
    await cleanup(dir);
  }
});

test('failures and skips are reported as separate lists', async () => {
  const { dir, store } = await seeded();
  try {
    await writeDeliverables(dir, 'b12_map');
    const detail = await new MapAdmin(store).detail('b12_map');

    // The two lists exist so the page can weight them differently. This bare
    // fixture has no regions (a real B-07 failure) and several feature checks it
    // cannot run; what matters is that neither list leaks into the other.
    const failureIds = detail.validation.failureDetails.map((entry) => entry.id);
    const skippedIds = detail.validation.skippedDetails.map((entry) => entry.id);
    const unmeasuredIds = detail.validation.unmeasuredDetails.map((entry) => entry.id);
    assert.ok(skippedIds.length > 0, 'an empty fixture map skips several feature checks');
    assert.ok(unmeasuredIds.length > 0, 'an empty fixture map has undecidable checks');
    // Three lists, pairwise disjoint: a check appears in exactly one.
    assert.deepEqual(failureIds.filter((id) => skippedIds.includes(id)), []);
    assert.deepEqual(failureIds.filter((id) => unmeasuredIds.includes(id)), []);
    assert.deepEqual(skippedIds.filter((id) => unmeasuredIds.includes(id)), []);
    assert.equal(failureIds.includes('B-12'), false, 'the deliverable check must pass');

    // Skips carry the same explanatory fields as failures: an id alone is
    // unactionable.
    for (const entry of detail.validation.skippedDetails) {
      assert.ok(entry.name.length > 0, `${entry.id} must name its check`);
      assert.ok(
        entry.metric !== null || entry.details !== null,
        `${entry.id} must explain why it did not run`,
      );
    }
    // `unmeasured` is a distinct state, so B-11 must not appear as a skip.
    assert.equal(skippedIds.includes('B-11'), false, 'B-11 is unmeasured, not skipped');
    assert.ok(unmeasuredIds.includes('B-11'));
    assert.ok(unmeasuredIds.includes('B-18'));
  } finally {
    await cleanup(dir);
  }
});

test('every failure carries the metric and requirement that produced it', async () => {
  const { dir, store } = await seeded();
  try {
    const detail = await new MapAdmin(store).detail('b12_map');
    assert.ok(detail.validation.failureDetails.length > 0, 'this map must fail B-12');
    for (const entry of detail.validation.failureDetails) {
      assert.ok(entry.id.length > 0);
      assert.ok(entry.name.length > 0, `${entry.id} must name the check`);
      assert.ok(entry.expected !== null, `${entry.id} must state what it required`);
    }
  } finally {
    await cleanup(dir);
  }
});
