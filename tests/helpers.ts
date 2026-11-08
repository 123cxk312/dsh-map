import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateFixture } from '../src/fixtures/generate.ts';
import type { FixtureKind, FixtureOptions } from '../src/fixtures/generate.ts';
import type { ImportResult } from '../src/import/common.ts';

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
