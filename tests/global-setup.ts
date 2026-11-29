import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, treeDigest } from './interpret-write-base-guard.ts';

/**
 * Whole-suite tripwire for the repository map store.
 *
 * Node's `--test-global-setup` accepts one module and calls both exported hooks from it. They are kept
 * in a single file for that reason — splitting them into `global-setup.ts` and `global-teardown.ts` looks
 * tidier and silently loses the teardown, which is how the first version of this file passed 18/18 while
 * never comparing anything.
 *
 * A file may export a function-scoped `globalSetup`/`globalTeardown`; Node has no pattern. Removing either
 * removes the layer.
 */

const marker = join(REPO_ROOT, '.test-repo-maps-before');

/** Snapshot the repository store before any test file runs. */
export async function globalSetup(): Promise<void> {
  const digest = treeDigest(join(REPO_ROOT, 'maps'), { skipTopLevelGenerated: true });
  writeFileSync(marker, `${digest}\n`);
}

/**
 * Fail the run when any test wrote into the repository store.
 *
 * The per-test digest only covers write-base cases; this covers the ones nobody thought about — a
 * fixture helper picking the wrong default, a future test forgetting an `--out`. Setting a non-zero exit
 * code makes the whole `npm test` fail even though every individual test reported pass, which is the
 * failure mode the 2026-11-23 incident taught: a fully green suite that quietly rewrote a map.
 */
export async function globalTeardown(): Promise<void> {
  let before: string;
  try {
    before = readFileSync(marker, 'utf8').trim();
  } catch {
    // No marker means setup did not run; there is nothing to compare, and inventing an error here would
    // turn a harness problem into a false accusation.
    return;
  }
  rmSync(marker, { force: true });
  const after = treeDigest(join(REPO_ROOT, 'maps'), { skipTopLevelGenerated: true });
  if (after !== before) {
    process.exitCode = 1;
    console.error(`E TEST_WROTE_REPO_MAPS: before=${before} after=${after}`);
  }
}
