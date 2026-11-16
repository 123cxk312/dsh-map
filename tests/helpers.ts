import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateFixture } from '../src/fixtures/generate.ts';
import type { FixtureKind, FixtureOptions } from '../src/fixtures/generate.ts';
import type { ImportResult } from '../src/import/common.ts';
import { computeValidationCodeHash } from '../src/map/validation-code.ts';

process.env.NODE_ENV ??= 'test';

export async function tempDir(prefix = 'dsh-map-test-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export function fixture(kind: FixtureKind, options: FixtureOptions = {}): ImportResult {
  return generateFixture(kind, options);
}

/**
 * Write a `validation.json` that satisfies the freeze gate.
 *
 * Freezing now requires a report that measured the current content hash with the
 * current checker. Tests that only want to exercise freeze behaviour do not care
 * what the report says, so this produces the minimum that passes: a matching hash,
 * the current code hash, and zero failures.
 *
 * @param store - the store holding the map.
 * @param id - map id.
 * @param overrides - replace individual fields, for the cases that must fail.
 */
export async function writePassingValidation(
  store: { dirFor(mapId: string): string; load(id: string): Promise<{ base: { hash: string } }> },
  id: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const loaded = await store.load(id);
  const codeHash = await computeValidationCodeHash();
  const dir = store.dirFor(id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'validation.json'),
    JSON.stringify(
      {
        schema: 'dsh-map/validation/2',
        map_id: id,
        hash: loaded.base.hash,
        code_hash: codeHash,
        summary: { pass: 0, fail: 0, skip: 0, unmeasured: 0 },
        checks: [],
        ...overrides,
      },
      null,
      2,
    ),
  );
}
