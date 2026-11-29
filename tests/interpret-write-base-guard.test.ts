import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalPath,
  checkWriteTargets,
  findRepoRoot,
  type WriteTargetsInput,
} from '../src/cli/write-base-guard.ts';
import {
  NO_SUCH_DIR,
  PUBLISHED_STORE_DIGEST,
  REPO_ROOT,
  publishedStoreDigest,
  treeDigest,
} from './interpret-write-base-guard.ts';

/**
 * F9 step 1: the pure guard, plus the digest algorithm L3 relies on.
 *
 * These are the fast tests — no captures, no interpreter. The point is that every refusal is decided by
 * path arithmetic alone, so a bad invocation is rejected in milliseconds and never reaches a store.
 */

const REPO_MAPS = join(REPO_ROOT, 'maps');

/** The guard's input with sane defaults, so each test states only what it is about. */
function input(overrides: Partial<WriteTargetsInput>): WriteTargetsInput {
  return { writeBase: false, mapsRoot: undefined, out: undefined, cwd: REPO_ROOT, ...overrides };
}

test('a read-only run resolves both roots without complaint', () => {
  const result = checkWriteTargets(input({}));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.root, '');
    assert.ok(result.out.length > 0);
  }
});

test('--write-base without --maps-root is refused, never defaulted', () => {
  // R1. A default would turn "forgot the flag" into either the 2026-11-23 incident or data written
  // somewhere nobody will look.
  const result = checkWriteTargets(input({ writeBase: true }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'INTERPRET_MAPS_ROOT_REQUIRED');
});

test('the repository map store itself is refused', () => {
  const result = checkWriteTargets(input({ writeBase: true, mapsRoot: REPO_MAPS }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'INTERPRET_MAPS_ROOT_IS_REPO');
});

test('a subdirectory of the repository map store is refused', () => {
  // B1: `_interpret_*` is not an exemption. Position is the safety property, not the name.
  const result = checkWriteTargets(input({ writeBase: true, mapsRoot: join(REPO_MAPS, '_interpret_x') }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'INTERPRET_MAPS_ROOT_IS_REPO');
});

test('a .. round trip back into the store is refused', () => {
  // `resolve` must normalise before the comparison; a naive string test would see `<repo>/maps/../maps`
  // and miss it.
  const result = checkWriteTargets(input({ writeBase: true, mapsRoot: join(REPO_MAPS, '..', 'maps') }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'INTERPRET_MAPS_ROOT_IS_REPO');
});

test('a case-varied path into the store is refused on Windows', { skip: process.platform !== 'win32' }, () => {
  const result = checkWriteTargets(input({ writeBase: true, mapsRoot: join(REPO_ROOT, 'MAPS') }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'INTERPRET_MAPS_ROOT_IS_REPO');
});

test('a sibling directory whose name merely starts with maps is allowed', () => {
  // The test that forbids `startsWith`: `<repo>/maps2` is not inside `<repo>/maps`.
  const result = checkWriteTargets(input({ writeBase: true, mapsRoot: join(REPO_ROOT, 'maps2') }));
  assert.equal(result.ok, true);
});

test('a scratch directory outside the repository is allowed', () => {
  const result = checkWriteTargets(input({ writeBase: true, mapsRoot: join(tmpdir(), 'interpret-base') }));
  assert.equal(result.ok, true);
});

test('--maps-root without --write-base is refused rather than ignored', () => {
  const result = checkWriteTargets(input({ writeBase: false, mapsRoot: tmpdir() }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'INTERPRET_MAPS_ROOT_UNUSED');
});

test('--out inside the repository map store is refused even without --write-base', () => {
  const result = checkWriteTargets(input({ writeBase: false, out: REPO_MAPS }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'INTERPRET_OUT_IN_REPO');
});

test('canonicalPath resolves a junction and keeps the not-yet-created tail', { skip: process.platform !== 'win32' }, async () => {
  // `--maps-root <tmp>/link/newdir` is a real shape: `link` exists as a junction, `newdir` does not.
  // A plain realpath would throw ENOENT and leave the candidate looking innocent.
  const dir = await mkdtemp(join(tmpdir(), 'f9-junction-'));
  const link = join(dir, 'link');
  try {
    const made = spawnSync('cmd', ['/c', 'mklink', '/J', link, REPO_MAPS], { encoding: 'utf8' });
    assert.equal(made.status, 0, `mklink failed: ${made.stderr}`);
    assert.equal(canonicalPath(link), canonicalPath(REPO_MAPS));
    assert.equal(canonicalPath(join(link, 'newdir')), join(canonicalPath(REPO_MAPS), 'newdir'));
  } finally {
    // rmdir removes the junction only. `rm -rf` would traverse it and delete the repository's maps/ —
    // the 2026-11-23 incident a second time.
    spawnSync('cmd', ['/c', 'rmdir', link], { encoding: 'utf8' });
    await rm(dir, { recursive: true, force: true });
  }
});

test('a junction into the store is refused by checkWriteTargets', { skip: process.platform !== 'win32' }, async () => {
  // The end-to-end form of the test above. The unit test proves canonicalPath resolves; this proves the
  // guard *uses* that resolution for the decision. Without it, dropping `canonicalPath(candidate)` from
  // `inRepoMaps` would leave both tests green while the junction hole reopened.
  const dir = await mkdtemp(join(tmpdir(), 'f9-junction-guard-'));
  const link = join(dir, 'link');
  try {
    const made = spawnSync('cmd', ['/c', 'mklink', '/J', link, REPO_MAPS], { encoding: 'utf8' });
    assert.equal(made.status, 0, `mklink failed: ${made.stderr}`);

    const bare = checkWriteTargets(input({ writeBase: true, mapsRoot: link }));
    assert.equal(bare.ok, false, 'a junction pointing at the store must be refused');
    if (!bare.ok) assert.equal(bare.code, 'INTERPRET_MAPS_ROOT_IS_REPO');

    const nested = checkWriteTargets(input({ writeBase: true, mapsRoot: join(link, '_interpret_x') }));
    assert.equal(nested.ok, false, 'a not-yet-created directory under a junction must be refused');
    if (!nested.ok) assert.equal(nested.code, 'INTERPRET_MAPS_ROOT_IS_REPO');
  } finally {
    spawnSync('cmd', ['/c', 'rmdir', link], { encoding: 'utf8' });
    await rm(dir, { recursive: true, force: true });
  }
});

test('findRepoRoot walks up to the package and stops outside it', () => {
  assert.equal(findRepoRoot(join(REPO_ROOT, 'src', 'cli')), REPO_ROOT);
  assert.equal(findRepoRoot(tmpdir()), null);
});

// --- L3: the digest algorithm itself ---

test('treeDigest matches the measured baseline values', () => {
  // B1/B3/B4. Without this, every later "the digest did not change" assertion could be true because the
  // function is broken rather than because nothing was written.
  assert.equal(
    treeDigest(join(REPO_MAPS, 'rpg_dungeon_2')),
    // Kept as a literal, not `RPG_DUNGEON_2_DIGEST`: the point of this assertion is that the algorithm reaches
    // the expected value without consulting the constant, so a typo in the constant cannot hide behind it.
    'sha256:946d5152615d1acdae571d89f8307ac5d056cde373f32cab83ddb419dcd1d028',
  );
  assert.equal(publishedStoreDigest(REPO_MAPS), PUBLISHED_STORE_DIGEST);
});

/**
 * Copy the repository store into a temp directory for the exclusion tests.
 *
 * The A17/A18/A19 tests need real files to append to, but mutating the repository's own store — even
 * briefly and even when restored — makes every *parallel* reader observe a half-written state. That is
 * precisely the kind of transient write this stage exists to forbid, so the exclusion rules are proven on
 * a copy whose digest starts equal to the baseline.
 */
async function copyStore(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'f9-digest-copy-'));
  const { cp } = await import('node:fs/promises');
  await cp(REPO_MAPS, dir, { recursive: true });
  assert.equal(
    publishedStoreDigest(dir),
    PUBLISHED_STORE_DIGEST,
    'the copy must start identical to the published store',
  );
  return dir;
}

test('A17: the .audit directory is excluded, so a growing audit log does not trip the wire', async () => {
  // `.audit/security.jsonl` is the one file under maps/ that this project writes outside tests, and it
  // grows on every freeze. If the exclusion were dropped, the tripwire would fire on healthy runs and
  // everyone would learn to ignore it.
  //
  // It must be placed inside the published map, not at the store root: `publishedStoreDigest` fingerprints each
  // published map's own tree, so a root-level `.audit` would never be visited and the test would assert nothing.
  const dir = await copyStore();
  try {
    const auditDir = join(dir, 'rpg_dungeon_2', '.audit');
    mkdirSync(auditDir, { recursive: true });
    appendFileSync(join(auditDir, 'security.jsonl'), '{"probe":"a17"}\n');
    assert.equal(publishedStoreDigest(dir), PUBLISHED_STORE_DIGEST);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('A18: the dyn.sqlite main file is counted, so its corruption is detected', async () => {
  // The C-policy decision: the main database holds map content (dyn_meta / dyn_actor / dyn_hash), so it
  // must be inside the fingerprint. Appending a byte proves it is not skipped.
  const dir = await copyStore();
  try {
    const dbPath = join(dir, 'rpg_dungeon_2', 'dyn', 'dyn.sqlite');
    const before = await readFile(dbPath);
    await writeFile(dbPath, Buffer.concat([before, Buffer.from([0])]));
    assert.notEqual(
      publishedStoreDigest(dir),
      PUBLISHED_STORE_DIGEST,
      'appending a byte to dyn.sqlite must change the digest',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('A19: the -shm / -wal sidecars are excluded, so an ordinary SQLite open does not trip the wire', async () => {
  // Ordinary connections create and delete these. Counting them would make the tripwire fire on healthy
  // runs — measured: opening and closing deletes both files.
  const dir = await copyStore();
  try {
    const dynDir = join(dir, 'rpg_dungeon_2', 'dyn');
    writeFileSync(join(dynDir, 'dyn.sqlite-wal'), '');
    writeFileSync(join(dynDir, 'dyn.sqlite-shm'), '');
    assert.equal(publishedStoreDigest(dir), PUBLISHED_STORE_DIGEST);
    // A non-empty sidecar must also be ignored: SQLite writes page data into them.
    writeFileSync(join(dynDir, 'dyn.sqlite-wal'), 'page data');
    assert.equal(publishedStoreDigest(dir), PUBLISHED_STORE_DIGEST);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('treeDigest sees an unexpected file appear, and the repository store is untouched', async () => {
  // M12's guard: prove the tripwire reacts before trusting it to say "nothing happened". Run on a copy for
  // the same reason as above.
  const dir = await copyStore();
  try {
    await writeFile(join(dir, 'rpg_dungeon_2', '.f9-probe'), 'x');
    assert.notEqual(publishedStoreDigest(dir), PUBLISHED_STORE_DIGEST);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  // And the real store still matches, because no test above read or wrote it.
  assert.equal(publishedStoreDigest(REPO_MAPS), PUBLISHED_STORE_DIGEST);
});

test('A20: an unpublished sibling does not enter the published digest', async () => {
  // Strategy B's acceptance property: the maintainer's 13-map store and a one-map clone must agree. A new
  // unpublished directory is not part of the release contract, so it must not move the pin.
  const dir = await copyStore();
  try {
    mkdirSync(join(dir, 'unpublished_demo'), { recursive: true });
    writeFileSync(join(dir, 'unpublished_demo', 'base.json'), '{}');
    assert.equal(publishedStoreDigest(dir), PUBLISHED_STORE_DIGEST);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the rejection input is absent, so a mutated guard cannot write anything', () => {
  // The pairing the helper enforces. Stated as its own test because it is the property that made the
  // 2026-11-23 replay harmless.
  assert.equal(existsSync(NO_SUCH_DIR), false);
});
