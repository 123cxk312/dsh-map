import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * Identity of the validation code that produced a report.
 *
 * A `validation.json` records a verdict about a map. If the checker changes, the
 * old verdict is no longer a statement about current behaviour: a check that used
 * to pass may now fail, or the reverse. Freezing a map on a stale verdict would
 * mint an immutable version certified by logic that no longer exists.
 *
 * The hash covers the files whose behaviour decides a verdict — the report body, the
 * coordinate maths it measures, and the schema/validator it delegates to. It does
 * *not* cover the whole repository: a comment change in `nav/` cannot alter a
 * verdict, and hashing everything would make every report stale on every commit.
 */
export const VALIDATION_CODE_FILES = [
  'src/map/validation-report.ts',
  'src/map/coord.ts',
  'src/map/validate.ts',
] as const;

/**
 * Hash of the validation code.
 *
 * Two sources, in order:
 *
 * 1. A build-time constant injected by `build.mjs`, so a shipped bundle carries the
 *    identity of the sources it was built from without reading them at runtime.
 * 2. The files themselves, which is what tests use — no build step runs under
 *    `node --test`.
 *
 * Both compute the same value: the injected constant is produced from the same file
 * list and the same recipe.
 *
 * @returns `sha256:…` over the sorted `path\0bytes` of each file.
 * @throws when the files cannot be read and no constant was injected.
 */
export async function validationCodeHash(): Promise<string> {
  const injected = buildInjectedHash();
  if (injected !== undefined) return injected;
  return computeValidationCodeHash();
}

/** The injected constant, when this module is running inside a build. */
function buildInjectedHash(): string | undefined {
  const injected = (globalThis as { __DSH_MAP_VALIDATION_CODE_HASH__?: unknown })
    .__DSH_MAP_VALIDATION_CODE_HASH__;
  return typeof injected === 'string' && injected.startsWith('sha256:') ? injected : undefined;
}

/**
 * Hash the validation sources from disk.
 *
 * For tests and for `build.mjs`. A bundled copy cannot do this — the sources are not
 * shipped — so it throws with that explanation instead of a bare `ENOENT`, which
 * would look like a missing file rather than a misuse.
 *
 * Paths are sorted and normalised, so the value does not depend on the platform or
 * on directory-listing order.
 *
 * @param root - repository root; defaults to the directory above `src/map`.
 * @returns `sha256:…`.
 */
export async function computeValidationCodeHash(root?: string): Promise<string> {
  const base = root ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const hash = createHash('sha256');
  hash.update('dsh-map/validation-code/1\n');
  for (const relative of [...VALIDATION_CODE_FILES].sort()) {
    let bytes: Buffer;
    try {
      bytes = await readFile(join(base, relative));
    } catch {
      throw new Error(
        `computeValidationCodeHash() cannot read ${relative} under ${base}; it reads the TypeScript ` +
          'sources and is only usable from the repository or a test. A bundled build must use ' +
          'validationCodeHash(), which reads the value injected by build.mjs.',
      );
    }
    hash.update(`${relative}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}
