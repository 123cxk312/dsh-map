import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir, writePassingValidation } from './helpers.ts';

/**
 * `verify` separates "the files are right" from "the quality report still applies".
 *
 * Both facts matter to different readers. A CI job wants the first: bytes matching
 * their hashes. A reviewer wants the second: whether the last quality run described
 * this map. Conflating them made `verify --all` fail after every checker change,
 * which trained readers to ignore it.
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'lib', 'mapforge.js');

function built(): boolean {
  try {
    const probe = spawnSync(process.execPath, ['-e', `require.resolve(${JSON.stringify(cli)})`], {
      encoding: 'utf8',
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

function runVerify(args: string[]) {
  return spawnSync(process.execPath, [cli, 'verify', ...args], { encoding: 'utf8' });
}

test('verify --all still passes when every report is stale, and says so', async (t) => {
  if (!built()) {
    t.skip('lib/mapforge.js is not built; run node build.mjs');
    return;
  }
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    for (const id of ['gate_a', 'gate_b']) {
      const result = fixture('empty', { width: 8, height: 8, id });
      await store.save(result.base, result);
    }

    // No validation.json at all: the reports are missing, which is the state of
    // every map in a fresh checkout.
    const plain = runVerify(['--all', '--out', dir]);
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /OK/);
    // The scope statement is the part that stops `--all` being read as a gate.
    assert.match(plain.stdout, /checks hashes and file integrity only/);

    // `unmeasured`/`stale` must not fail the run by default.
    const strict = runVerify(['--all', '--strict-validation', '--out', dir]);
    assert.equal(strict.status, 1, '--strict-validation must fail on a missing report');
  } finally {
    await cleanup(dir);
  }
});

test('a matching report makes --strict-validation pass', async (t) => {
  if (!built()) {
    t.skip('lib/mapforge.js is not built; run node build.mjs');
    return;
  }
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'gate_ok' });
    await store.save(result.base, result);
    await writePassingValidation(store, 'gate_ok');

    const strict = runVerify(['gate_ok', '--strict-validation', '--out', dir]);
    assert.equal(strict.status, 0, strict.stdout + strict.stderr);
    assert.doesNotMatch(strict.stdout, /VALIDATION STALE/);
  } finally {
    await cleanup(dir);
  }
});

test('verify prints VALIDATION STALE but keeps the map OK', async (t) => {
  if (!built()) {
    t.skip('lib/mapforge.js is not built; run node build.mjs');
    return;
  }
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 8, height: 8, id: 'gate_stale' });
    await store.save(result.base, result);
    // A report for a different checker: stale, but the files are untouched.
    await writePassingValidation(store, 'gate_stale', { code_hash: `sha256:${'1'.repeat(64)}` });

    const loose = runVerify(['gate_stale', '--out', dir]);
    assert.equal(loose.status, 0, loose.stdout + loose.stderr);
    assert.match(loose.stdout, /VERIFY gate_stale OK/);
    assert.match(loose.stdout, /VALIDATION STALE gate_stale/);

    const strict = runVerify(['gate_stale', '--strict-validation', '--out', dir]);
    assert.equal(strict.status, 1);
  } finally {
    await cleanup(dir);
  }
});
