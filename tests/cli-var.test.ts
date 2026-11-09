import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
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

function varSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'dsh-map/var/1',
    var_id: 'q12_done',
    map_id: 'cli_var_map',
    scope: 'quest',
    priority: 10,
    when: { quest: 'Q12', state: 'done' },
    chunks: [],
    entities: [
      {
        op: 'add',
        group: 'pois',
        id: 'P99',
        entity: { id: 'P99', pos: [2, 2], kind: 'quest', name: 'Q12' },
      },
    ],
    portals: [],
    regions: [],
    meta: { source: 'human', confidence: 0.98, version: 1 },
    ...overrides,
  };
}

test('CLI var write/list/show/validate/hash/preview', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_var_map', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const varFile = join(dir, 'q12_done.json');
    await writeFile(varFile, `${JSON.stringify(varSpec(), null, 2)}\n`);

    const write = run(['var', 'write', 'cli_var_map', 'q12_done', '--file', varFile, '--out', dir]);
    assert.equal(write.status, 0, write.stderr);
    assert.match(write.stdout, /VAR WRITE cli_var_map\/q12_done/);

    const list = run(['var', 'list', 'cli_var_map', '--out', dir]);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /q12_done/);

    const show = run(['var', 'show', 'cli_var_map', 'q12_done', '--out', dir]);
    assert.equal(show.status, 0, show.stderr);
    assert.match(show.stdout, /"var_id": "q12_done"/);

    const context = JSON.stringify({ quests: { Q12: 'done' } });
    const contextFile = join(dir, 'context.json');
    await writeFile(contextFile, `${context}\n`);
    const validate = run(['var', 'validate', 'cli_var_map', '--context', context, '--out', dir]);
    assert.equal(validate.status, 0, validate.stderr);
    assert.match(validate.stdout, /B-24 pass/);
    const validateFile = run(['var', 'validate', 'cli_var_map', '--context-file', contextFile, '--out', dir]);
    assert.equal(validateFile.status, 0, validateFile.stderr);
    assert.match(validateFile.stdout, /B-24 pass/);

    const hash = run(['var', 'hash', 'cli_var_map', '--context', context, '--json', '--out', dir]);
    assert.equal(hash.status, 0, hash.stderr);
    const hashReport = JSON.parse(hash.stdout) as { vars: string[]; var_set_hash: string };
    assert.deepEqual(hashReport.vars, ['q12_done']);
    assert.match(hashReport.var_set_hash, /^sha256:[0-9a-f]{64}$/);

    const preview = run(['var', 'preview', 'cli_var_map', 'q12_done', '--context', context, '--out', dir]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(existsSync(join(dir, 'cli_var_map', 'var', 'q12_done.preview.png')), true);
    assert.equal(existsSync(join(dir, 'cli_var_map', 'var', 'q12_done.preview.svg')), true);
  } finally {
    await cleanup(dir);
  }
});

test('CLI var validate fails fast on conflicting active VARs', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_var_conflict', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const a = varSpec({ var_id: 'a', map_id: 'cli_var_conflict' });
    const b = varSpec({ var_id: 'b', map_id: 'cli_var_conflict', priority: 20 });
    const aPath = join(dir, 'a.json');
    const bPath = join(dir, 'b.json');
    await writeFile(aPath, `${JSON.stringify(a, null, 2)}\n`);
    await writeFile(bPath, `${JSON.stringify(b, null, 2)}\n`);
    assert.equal(run(['var', 'write', 'cli_var_conflict', 'a', '--file', aPath, '--out', dir]).status, 0);
    assert.equal(run(['var', 'write', 'cli_var_conflict', 'b', '--file', bPath, '--out', dir]).status, 0);
    const result = run([
      'var',
      'validate',
      'cli_var_conflict',
      '--context',
      JSON.stringify({ quests: { Q12: 'done' } }),
      '--out',
      dir,
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ERR_VAR_CONFLICT/);
  } finally {
    await cleanup(dir);
  }
});
