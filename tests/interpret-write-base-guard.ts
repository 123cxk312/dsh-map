import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Shared helpers for the write-base guard tests.
 *
 * Test-only: `import.meta.url` is fine here because this file is never bundled into `lib/`. The CLI
 * guard deliberately does not use it — after `build.mjs` runs, the module URL points at `lib/`, so a
 * repo-root probe built on it would never fire in the shipped binary.
 */

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const CLI_SRC = join(REPO_ROOT, 'src', 'cli', 'mapforge.ts');
export const REAL_DIR = `${process.env.TEMP ?? ''}\\mapwork\\seq`;
export const REAL_AVAILABLE = existsSync(REAL_DIR);

/**
 * A path that must not exist; rejection tests use it as input so they cannot reach a store even when
 * the guards they exercise are mutated off. Deliberately outside the repository and asserted absent.
 */
export const NO_SUCH_DIR = join(tmpdir(), 'mapforge-no-such-captures');

/**
 * Measured 2026-11-29 with the C policy (§0.2).
 *
 * Re-measured because `finalize --all` regenerated this map's `validation.json`, moving it from
 * `validation/1` to `validation/2`. That is the only change: `base.hash` and the mapset `set_hash` are
 * untouched, which is why `verify-map` still reports the same content hash for every directory.
 */
export const RPG_DUNGEON_2_DIGEST = 'sha256:946d5152615d1acdae571d89f8307ac5d056cde373f32cab83ddb419dcd1d028';

/**
 * The maps that are actually published in this repository.
 *
 * `maps/` is gitignored and only this directory is added with `git add -f`. Keep this list in sync
 * with `git ls-files maps`: `publishedStoreDigest()` is the tripwire that notices when it is not.
 */
export const PUBLISHED_MAPS = ['rpg_dungeon_2'] as const;

/**
 * `sha256` over the sorted `<id>:<treeDigest(join(root, id))>` lines for {@link PUBLISHED_MAPS}.
 *
 * Measured 2026-11-29: `rpg_dungeon_2` alone. The value is identical in the maintainer's 13-map
 * store and in a one-map clone, because unpublished directories never enter the line set. A PR
 * that corrupts the published map changes its `treeDigest` and therefore this value.
 */
export const PUBLISHED_STORE_DIGEST =
  'sha256:17117346af22b10706c15454a36d86951fc0dd8e0322891432819fee850f9d0c';

/** Options for {@link treeDigest}. */
export interface TreeDigestOptions {
  /** Skip the top-level generated files (`mapset.json`, `showcase.html`). */
  readonly skipTopLevelGenerated?: boolean;
}

/**
 * `rel:sha256` lines, sorted, hashed. Algorithm and skip rules: §0.2 (C policy).
 *
 * Skipped: `.audit/` (the audit log grows on every freeze and would make the tripwire useless), and
 * `dyn.sqlite-shm` / `dyn.sqlite-wal` (SQLite sidecars that ordinary connections create and delete).
 * `dyn.sqlite` itself is **counted** — its rows are map content, so corrupting it is exactly the kind of
 * accident this tripwire exists to catch.
 *
 * `versions/` is skipped as well: it is derived history (rollback snapshots), not map content. Counting it
 * would make every ordinary save trip the tripwire, which is the same as having no tripwire at all.
 *
 * `dyn/state.json` is counted too: it is rewritten when a map is recreated, which is a real change.
 *
 * @param root - directory to fingerprint.
 * @param options - whether to drop the generated top-level files.
 * @returns `sha256:`-prefixed digest.
 */
export function treeDigest(root: string, options: TreeDigestOptions = {}): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (rel === '.audit' || rel.startsWith('.audit/')) continue;
        if (rel === 'versions' || rel.endsWith('/versions') || rel.includes('/versions/')) continue;
        walk(full);
        continue;
      }
      if (/^dyn\.sqlite-(shm|wal)$/.test(basename(full))) continue;
      if (options.skipTopLevelGenerated === true && (rel === 'mapset.json' || rel === 'showcase.html')) {
        continue;
      }
      lines.push(`${rel}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
    }
  };
  walk(root);
  lines.sort();
  return 'sha256:' + createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** Digest of the published subset, independent of any unpublished map directory. */
export function publishedStoreDigest(root: string): string {
  const lines = [...PUBLISHED_MAPS]
    .sort()
    .map((id) => `${id}:${treeDigest(join(root, id))}`);
  return 'sha256:' + createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** mkdtemp with `maps/`, `out/`, `cwd/`; caller must `rm` the whole `dir`. */
export async function writeBaseSandbox(): Promise<{ dir: string; maps: string; out: string; cwd: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'f9-write-base-'));
  const maps = join(dir, 'maps');
  const out = join(dir, 'out');
  const cwd = join(dir, 'cwd');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(maps, { recursive: true });
  await mkdir(out, { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { dir, maps, out, cwd };
}

/**
 * Spawn the CLI from the sandbox cwd, with `--maps-root` forced inside the sandbox.
 *
 * Throws before spawning when the args could reach the repository: a write-base test that omits
 * `--maps-root` is the exact shape that destroyed `maps/rpg_dungeon_2`, so the helper makes it
 * unexpressible instead of relying on every author to remember.
 *
 * `allowInRepo` exists for the tests that assert the rejection itself. Those tests MUST pass
 * `NO_SUCH_DIR` as the input positional, or a mutated guard would let the run reach the store — the
 * helper enforces that pairing.
 *
 * Runs `src/cli/mapforge.ts`, never `lib/mapforge.js`: a stale bundle would test the previous build and
 * a guard that exists but is not wired would look green.
 */
export function runWriteBase(
  args: readonly string[],
  box: { dir: string; cwd: string },
  options?: { allowInRepo?: boolean },
): { status: number | null; stdout: string; stderr: string } {
  const at = args.indexOf('--maps-root');
  const writeBase = args.includes('--write-base');

  // A `--write-base` run that names a root must name one inside the sandbox. This is the shape that
  // destroyed `maps/rpg_dungeon_2`: the author forgot the flag and the default pointed at the repository.
  if (writeBase && at >= 0) {
    const root = resolve(args[at + 1] ?? '');
    const rel = relative(box.dir, root);
    const outside = rel.startsWith('..') || isAbsolute(rel);
    if (outside) {
      if (options?.allowInRepo !== true) {
        throw new Error(`--maps-root ${root} is outside the sandbox ${box.dir}`);
      }
      // A rejection test that used a real capture directory would write the repository the moment the
      // guard is mutated off. Requiring a non-existent input keeps the test harmless either way.
      if (existsSync(resolve(args[1] ?? ''))) {
        throw new Error('rejection tests must pass NO_SUCH_DIR as the input directory');
      }
    }
  }

  // Runs that deliberately omit `--maps-root` are the tests for the missing-flag refusal itself. They
  // must also use `NO_SUCH_DIR`, for the same reason: if the guard is mutated to default the root, the
  // run would otherwise reach a real store.
  if (writeBase && at < 0) {
    if (options?.allowInRepo !== true) {
      throw new Error('a --write-base run without --maps-root must opt in with allowInRepo');
    }
    if (existsSync(resolve(args[1] ?? ''))) {
      throw new Error('rejection tests must pass NO_SUCH_DIR as the input directory');
    }
  }

  return spawnSync(process.execPath, ['--experimental-strip-types', CLI_SRC, ...args], {
    cwd: box.cwd,
    encoding: 'utf8',
    timeout: 180_000,
  });
}

/** Every file under `dir`, relative, forward slashes. Used to prove a store stayed empty. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      out.push(relative(dir, full).replace(/\\/g, '/'));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}
