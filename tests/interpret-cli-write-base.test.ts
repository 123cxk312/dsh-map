import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  NO_SUCH_DIR,
  PUBLISHED_STORE_DIGEST,
  REAL_AVAILABLE,
  REAL_DIR,
  REPO_ROOT,
  listFiles,
  publishedStoreDigest,
  runWriteBase,
  treeDigest,
  writeBaseSandbox,
} from './interpret-write-base-guard.ts';

/**
 * F9: the CLI boundary of `--write-base`.
 *
 * Every rejection case here passed `allowInRepo: true` and `NO_SUCH_DIR` as the input. That pairing is
 * not ceremony: on 2026-11-23 a rejection test used a real capture directory and no `--maps-root`, so
 * when the guard it was testing was mutated off, the run reached the repository and overwrote
 * `maps/rpg_dungeon_2`. A rejection test that *cannot* write anything is the only kind that is safe to
 * keep.
 */

const REPO_MAPS = join(REPO_ROOT, 'maps');

test('--write-base without --id is refused', { skip: !REAL_AVAILABLE }, async () => {
  const box = await writeBaseSandbox();
  try {
    const out = runWriteBase(
      ['interpret', REAL_DIR, '--tile', '32', '--dedupe', '--write-base', '--maps-root', box.maps, '--out', box.out],
      box,
    );
    assert.equal(out.status, 1);
    assert.match(out.stderr, /INTERPRET_NO_ID/);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('--write-base without --maps-root is refused and writes nothing', async () => {
  const box = await writeBaseSandbox();
  const before = treeDigest(REPO_MAPS, { skipTopLevelGenerated: true });
  try {
    const out = runWriteBase(
      ['interpret', NO_SUCH_DIR, '--write-base', '--id', '_interpret_a'],
      box,
      { allowInRepo: true },
    );
    assert.equal(out.status, 1);
    assert.match(out.stderr, /INTERPRET_MAPS_ROOT_REQUIRED/);
    assert.equal(treeDigest(REPO_MAPS, { skipTopLevelGenerated: true }), before);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('the repository map store itself is refused', async () => {
  const box = await writeBaseSandbox();
  const before = treeDigest(REPO_MAPS, { skipTopLevelGenerated: true });
  try {
    const out = runWriteBase(
      ['interpret', NO_SUCH_DIR, '--write-base', '--id', '_interpret_a', '--maps-root', REPO_MAPS],
      box,
      { allowInRepo: true },
    );
    assert.equal(out.status, 1);
    assert.match(out.stderr, /INTERPRET_MAPS_ROOT_IS_REPO/);
    assert.equal(treeDigest(REPO_MAPS, { skipTopLevelGenerated: true }), before);
    assert.equal(existsSync(join(REPO_MAPS, '_interpret_a')), false);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('a subdirectory of the repository map store is refused', async () => {
  // The old "candidate" idea, killed by B1: `_interpret_x` still lives inside the store.
  const box = await writeBaseSandbox();
  const before = treeDigest(REPO_MAPS, { skipTopLevelGenerated: true });
  try {
    const out = runWriteBase(
      ['interpret', NO_SUCH_DIR, '--write-base', '--id', '_interpret_a', '--maps-root', join(REPO_MAPS, '_interpret_x')],
      box,
      { allowInRepo: true },
    );
    assert.equal(out.status, 1);
    assert.match(out.stderr, /INTERPRET_MAPS_ROOT_IS_REPO/);
    assert.equal(treeDigest(REPO_MAPS, { skipTopLevelGenerated: true }), before);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('a .. round trip into the store is refused', async () => {
  const box = await writeBaseSandbox();
  const before = treeDigest(REPO_MAPS, { skipTopLevelGenerated: true });
  try {
    const out = runWriteBase(
      ['interpret', NO_SUCH_DIR, '--write-base', '--id', '_interpret_a', '--maps-root', join(REPO_MAPS, '..', 'maps')],
      box,
      { allowInRepo: true },
    );
    assert.equal(out.status, 1);
    assert.match(out.stderr, /INTERPRET_MAPS_ROOT_IS_REPO/);
    assert.equal(treeDigest(REPO_MAPS, { skipTopLevelGenerated: true }), before);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('--maps-root without --write-base is refused', async () => {
  const box = await writeBaseSandbox();
  try {
    const out = runWriteBase(['interpret', NO_SUCH_DIR, '--maps-root', box.maps], box);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /INTERPRET_MAPS_ROOT_UNUSED/);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('--out inside the repository store is refused', async () => {
  // No `--write-base`, so the maps-root precondition does not apply; the input is still NO_SUCH_DIR so a
  // mutated out-check cannot reach the interpreter.
  const box = await writeBaseSandbox();
  try {
    const out = runWriteBase(['interpret', NO_SUCH_DIR, '--out', REPO_MAPS], box, { allowInRepo: true });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /INTERPRET_OUT_IN_REPO/);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('--write-base rejects an id without the _interpret_ prefix, and writes nothing to the repo', async () => {
  // A9, the incident replay. Before F9 this case had no `--maps-root` and relied entirely on the prefix
  // check for isolation, so mutating that check (M3) reproduced 2026-11-23. Now both the sandbox root
  // *and* the digest assertion stand between it and the repository.
  const box = await writeBaseSandbox();
  const before = treeDigest(REPO_MAPS, { skipTopLevelGenerated: true });
  try {
    const out = runWriteBase(
      [
        'interpret', REAL_DIR, '--tile', '32', '--dedupe', '--write-base',
        '--id', 'rpg_dungeon_2',
        '--maps-root', box.maps,
        '--out', box.out,
      ],
      box,
    );
    assert.equal(out.status, 1);
    assert.match(out.stderr, /INTERPRET_ID_PREFIX/);
    assert.match(out.stderr, /_interpret_/);
    assert.equal(treeDigest(REPO_MAPS, { skipTopLevelGenerated: true }), before);
    // The sandbox root exists but must be empty: the refusal happens before any write.
    assert.deepEqual(listFiles(box.maps), []);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('a valid id writes into the sandbox and prints STORE plus absolute paths', { skip: !REAL_AVAILABLE }, async () => {
  const box = await writeBaseSandbox();
  try {
    const out = runWriteBase(
      [
        'interpret', REAL_DIR, '--tile', '32', '--dedupe', '--write-base',
        '--id', '_interpret_ok',
        '--maps-root', box.maps,
        '--out', box.out,
      ],
      box,
    );
    assert.equal(out.status, 0, `stderr: ${out.stderr}`);
    assert.match(out.stdout, /^BASE _interpret_ok/m);
    assert.match(out.stdout, new RegExp(`^STORE ${box.maps.replace(/\\/g, '\\\\')}`, 'm'));
    assert.ok(existsSync(join(box.maps, '_interpret_ok', 'base.json')));
    assert.ok(existsSync(join(box.maps, '_interpret_ok', 'interpret', 'provenance.bin')));
    // The BASE line labels the observation count honestly; `walkable=2427` was wrong because 2427 cells
    // were *observed* and only 848 are floor.
    assert.match(out.stdout, /cells=4015 observed=2427 low_conf=2532 unresolved=9/);
    assert.doesNotMatch(out.stdout, /walkable=/);
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('emitting the same id twice is refused, and the first map is untouched', { skip: !REAL_AVAILABLE }, async () => {
  const box = await writeBaseSandbox();
  const basePath = join(box.maps, '_interpret_twice', 'base.json');
  try {
    const args = [
      'interpret', REAL_DIR, '--tile', '32', '--dedupe', '--write-base',
      '--id', '_interpret_twice',
      '--maps-root', box.maps,
      '--out', box.out,
    ];
    const first = runWriteBase(args, box);
    assert.equal(first.status, 0, `first: ${first.stderr}`);
    const firstBytes = await readFile(basePath);

    const second = runWriteBase(args, box);
    assert.equal(second.status, 1);
    assert.match(second.stderr, /INTERPRET_TARGET_EXISTS/);
    // Byte equality, not just "the file still exists": a refused overwrite must not touch the map.
    assert.deepEqual(await readFile(basePath), firstBytes);

    const third = runWriteBase([...args, '--replace'], box);
    assert.equal(third.status, 0, `third: ${third.stderr}`);
    const replaced = JSON.parse(await readFile(basePath, 'utf8')) as { version?: number };
    assert.equal(replaced.version, 2, 'a replaced map increments its version');
  } finally {
    await rm(box.dir, { recursive: true, force: true });
  }
});

test('the published store digest is unchanged after the whole file', () => {
  assert.equal(publishedStoreDigest(REPO_MAPS), PUBLISHED_STORE_DIGEST);
});

test('the CLI does not reload frames for --write-base', async () => {
  // Structural guard for the P3 fusion: the point of the change is that the capture is decoded once. A
  // mocked `loadFrames` would need experimental ESM module mocking and would still miss an import that is
  // present but unused, so this reads the source the way `interpret-deprecated.test.ts` already does.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(join(REPO_ROOT, 'src', 'cli', 'mapforge.ts'), 'utf8');
  assert.doesNotMatch(source, /from '\.\.\/image\/interpret\/frames\.ts'/, 'no second frame loader import');
  assert.doesNotMatch(source, /\bloadFrames\s*\(/, 'no second frame load');
  assert.match(source, /textures:\s*writeBase/, 'the pipeline must be asked for textures exactly when writing');
  assert.match(source, /textures:\s*run\.textures/, 'emitBase must consume the pipeline result');
});
