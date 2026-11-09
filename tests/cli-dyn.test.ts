import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

test('CLI dyn verify reports NONE for a map without dyn and B-23 passes', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_dyn_none', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const verify = run(['dyn', 'verify', 'cli_dyn_none', '--out', dir]);
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /DYN cli_dyn_none NONE/);
    assert.match(verify.stdout, /B-23 pass/);
    const alias = run(['verify', 'cli_dyn_none', '--dyn', '--out', dir]);
    assert.equal(alias.status, 0, alias.stderr);
    assert.match(alias.stdout, /B-23 pass/);
    const show = run(['dyn', 'show', 'cli_dyn_none', '--out', dir]);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /DYN cli_dyn_none NONE/);
  } finally {
    await cleanup(dir);
  }
});

test('CLI dyn verify accepts the migrated rpg_dungeon_2', () => {
  if (!existsSync(join(root, 'maps', 'rpg_dungeon_2', 'dyn', 'state.json'))) return;
  const result = run(['dyn', 'verify', 'rpg_dungeon_2']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DYN rpg_dungeon_2 OK/);
  assert.match(result.stdout, /B-23 pass/);
  const json = run(['dyn', 'verify', 'rpg_dungeon_2', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout) as {
    dyn: { ok: boolean; present: boolean; base_hash_match: boolean };
    boundary: { id: string; status: string };
  };
  assert.equal(report.dyn.ok, true);
  assert.equal(report.dyn.present, true);
  assert.equal(report.dyn.base_hash_match, true);
  assert.equal(report.boundary.id, 'B-23');
  assert.equal(report.boundary.status, 'pass');
});
