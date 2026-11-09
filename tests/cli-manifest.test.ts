import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, tempDir } from './helpers.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'src', 'cli', 'mapforge.ts');

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[]): CliResult {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: root,
    encoding: 'utf8',
  }) as unknown as CliResult;
}

async function makeTwoMaps(dir: string): Promise<void> {
  for (const id of ['cli_set_a', 'cli_set_b']) {
    const result = run(['init', id, '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(result.status, 0, result.stderr);
  }
}

test('CLI manifest build/verify and verify --set', async () => {
  const dir = await tempDir();
  try {
    await makeTwoMaps(dir);

    const build = run(['manifest', 'build', '--out', dir]);
    assert.equal(build.status, 0, build.stderr);
    assert.match(build.stdout, /MAPSET default maps=2/);
    assert.equal(existsSync(join(dir, 'mapset.json')), true);

    const verify = run(['manifest', 'verify', '--out', dir]);
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /MAPSET default OK maps=2/);

    const alias = run(['verify', '--set', 'default', '--out', dir]);
    assert.equal(alias.status, 0, alias.stderr);
    assert.match(alias.stdout, /MAPSET default OK/);

    const json = run(['manifest', 'verify', '--out', dir, '--json']);
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout) as { ok: boolean; maps_checked: number };
    assert.equal(report.ok, true);
    assert.equal(report.maps_checked, 2);
  } finally {
    await cleanup(dir);
  }
});

test('CLI manifest verify fails after map content tampering', async () => {
  const dir = await tempDir();
  try {
    await makeTwoMaps(dir);
    const build = run(['manifest', 'build', '--out', dir]);
    assert.equal(build.status, 0, build.stderr);

    const chunk = join(dir, 'cli_set_a', 'chunks', '0_0', 'walkable.bin');
    const bytes = await readFile(chunk);
    bytes[0] = bytes[0]! ^ 0x01;
    await writeFile(chunk, bytes);

    const verify = run(['manifest', 'verify', '--out', dir]);
    assert.equal(verify.status, 1);
    assert.match(verify.stderr, /MAP_FILES_HASH_MISMATCH|MAP_HASH_MISMATCH|INVALID_MANIFEST/);
  } finally {
    await cleanup(dir);
  }
});

test('CLI manifest build --no-write does not create a manifest', async () => {
  const dir = await tempDir();
  try {
    await makeTwoMaps(dir);
    const build = run(['manifest', 'build', '--out', dir, '--no-write']);
    assert.equal(build.status, 0, build.stderr);
    assert.equal(existsSync(join(dir, 'mapset.json')), false);
    assert.match(build.stdout, /DRY no manifest written/);
  } finally {
    await cleanup(dir);
  }
});
