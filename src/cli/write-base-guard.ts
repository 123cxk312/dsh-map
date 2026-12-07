/**
 * Guard the two write targets of `mapforge interpret`.
 *
 * `--out` (report) and `--maps-root` (BASE store) are independent roots, and confusing them is what
 * let a test write into the shipped `maps/` on 2026-11-23. Both are decided here, before the
 * interpreter reads a frame, so a bad invocation costs milliseconds and cannot reach a store at all.
 *
 * B1: nothing may be written under the repository's `maps/`, at any depth. There is no candidate
 * exemption — a directory that merely looks like a candidate still lives inside the store that holds
 * twelve hand-built maps.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { PathPolicy } from '../security/policy.ts';

/** Everything the guard needs to decide both write targets. */
export interface WriteTargetsInput {
  readonly writeBase: boolean;
  readonly mapsRoot: string | undefined;
  readonly out: string | undefined;
  /** Directory the relative arguments are resolved against. Default `process.cwd()`. */
  readonly cwd?: string;
  /** Test seam: override the repository-root probe. */
  readonly findRepo?: (start: string) => string | null;
}

/** Either both targets, or the reason the invocation is refused. */
export type WriteTargetsResult =
  | { readonly ok: true; readonly root: string; readonly out: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Nearest ancestor of `start` whose `package.json` declares `name: "dsh-map"`.
 *
 * The package name is the signal rather than the directory name because the repository can be cloned
 * under any name, and a bare `maps/` directory exists in other projects too. Returns `null` when no
 * ancestor qualifies, which is the normal state for a scratch directory.
 *
 * @param start - directory to begin the walk from; not assumed to exist.
 * @returns the repository root, or `null`.
 */
export function findRepoRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown };
        if (pkg.name === 'mapforge' || pkg.name === 'dsh-map') return dir;
      } catch {
        // An unparseable package.json is not this repository's; keep walking.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Realpath the longest existing prefix, then rejoin the parts that do not exist yet.
 *
 * `realpathSync` throws ENOENT when the last segment is missing, and `--maps-root <tmp>/link/new` is
 * exactly that shape. Walking up resolves the junction (`link`) while keeping the not-yet-created tail,
 * so the comparison sees the real store. Measured: a junction to the repo's `maps/` plus `/_interpret_x`
 * yields `D:\opencode\MAP\maps\_interpret_x`.
 *
 * The `\\?\` prefix that `realpathSync.native` returns on Windows is stripped, because `PathPolicy`
 * compares plain paths and the prefix would make every candidate look different from the root.
 *
 * @param path - path that may or may not exist.
 * @returns the canonical absolute path.
 */
export function canonicalPath(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current).replace(/^\\\\\?\\/, '');
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return current;
      const parent = dirname(current);
      if (parent === current) return current;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Decide both write targets before the interpreter runs.
 *
 * The five refusals are deliberately distinct: each one means a different mistake, and collapsing them
 * into one code would make the CLI unable to say which flag to change.
 *
 * @param input - flags as the CLI received them.
 * @returns the resolved roots, or a refusal with a code and a next step.
 */
export function checkWriteTargets(input: WriteTargetsInput): WriteTargetsResult {
  const cwd = input.cwd ?? process.cwd();
  const out = resolve(cwd, input.out ?? join(tmpdir(), 'interpret-out'));
  const probe = input.findRepo ?? findRepoRoot;
  const fail = (code: string, message: string): WriteTargetsResult => ({ ok: false, code, message });

  // Both forms are tested. `resolve` catches `..` escapes without touching the filesystem; the
  // canonical form catches junctions, which `PathPolicy.isWithin` would miss because it realpaths only
  // the root — verified in `policy.ts`: `matchingRootPath` retries with the realpath'd *root* and never
  // realpaths the target.
  //
  // The repository root is probed from the *candidate* as well as from `cwd`. Probing only `cwd` would
  // leave a hole: a run started from a scratch directory with `--maps-root D:\repo\maps` would find no
  // repository and be allowed. Walking up from the candidate answers the question actually being asked —
  // "is this path inside some repository's maps/" — regardless of where the shell happens to be.
  const repoRoots = (candidate: string): string[] => {
    const roots: string[] = [];
    for (const start of [cwd, resolve(candidate)]) {
      const root = probe(start);
      if (root !== null && !roots.includes(root)) roots.push(root);
    }
    return roots;
  };

  const inRepoMaps = (candidate: string): boolean => {
    return repoRoots(candidate).some((repo) => {
      const repoMaps = canonicalPath(join(repo, 'maps'));
      const policy = new PathPolicy({ roots: [{ path: repoMaps, read: true, write: true }] });
      return [resolve(candidate), canonicalPath(candidate)].some((value) => policy.isWithin(repoMaps, value));
    });
  };

  const repoLabel = (candidate: string): string => repoRoots(candidate).map((repo) => join(repo, 'maps')).join(' or ');

  // 1. The report directory. Its default is temp; naming the store root is never legitimate.
  if (inRepoMaps(out)) {
    return fail(
      'INTERPRET_OUT_IN_REPO',
      `--out ${JSON.stringify(out)} is inside the repository map store ${repoLabel(out)}; refusing. ` +
        `Next: omit --out (defaults to %TEMP%/interpret-out) or pass a scratch directory`,
    );
  }

  // 2. --maps-root without --write-base is almost always a missing --write-base.
  if (!input.writeBase) {
    if (input.mapsRoot !== undefined) {
      return fail(
        'INTERPRET_MAPS_ROOT_UNUSED',
        `--maps-root was given without --write-base, so nothing would be stored; refusing rather than ` +
          `silently ignoring it (Next: add --write-base, or drop --maps-root)`,
      );
    }
    return { ok: true, root: '', out };
  }

  // 3. R1: no default. Not %TEMP%, not 'maps'. A default would turn "forgot the flag" into either the
  // 2026-11-23 incident or data written somewhere nobody will look for it.
  if (input.mapsRoot === undefined) {
    return fail(
      'INTERPRET_MAPS_ROOT_REQUIRED',
      `--write-base requires --maps-root; there is no default because the default used to be the ` +
        `repository's own maps/ (2026-11-23 incident). Next: --maps-root <scratch directory>`,
    );
  }

  // 4. B1: the repository's store and everything below it are off limits. No `_interpret_*` exemption.
  const root = resolve(cwd, input.mapsRoot);
  if (inRepoMaps(root)) {
    return fail(
      'INTERPRET_MAPS_ROOT_IS_REPO',
      `--maps-root ${JSON.stringify(root)} is inside the repository map store ${repoLabel(root)}; ` +
        `this pipeline never writes there, including _interpret_* candidates (B1). ` +
        `Next: pass a scratch directory such as %TEMP%/interpret-base`,
    );
  }

  return { ok: true, root, out };
}
