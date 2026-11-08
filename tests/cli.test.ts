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

function run(args: string[], cwd = root) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

test('CLI init/validate/preview/freeze/list workflow', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_map', '--preset', 'maze', '--width', '21', '--height', '15', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    assert.match(init.stdout, /MAP cli_map v1 draft 21x15/);

    const validate = run(['validate', 'cli_map', '--out', dir]);
    assert.equal(validate.status, 0, `${validate.stdout}\n${validate.stderr}`);
    assert.match(validate.stdout, /OK/);

    const preview = run(['preview', 'cli_map', '--scale', '4', '--out', dir]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(existsSync(join(dir, 'cli_map', 'preview.svg')), true);

    const freeze = run(['freeze', 'cli_map', '--by', 'tester', '--out', dir]);
    assert.equal(freeze.status, 0, freeze.stderr);
    assert.match(freeze.stdout, /completed/);

    const again = run(['freeze', 'cli_map', '--out', dir]);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /ALREADY_FROZEN/);

    const list = run(['list', '--out', dir]);
    assert.match(list.stdout, /cli_map v1 completed 21x15/);
  } finally {
    await cleanup(dir);
  }
});

test('CLI imports CSV and validates the result', async () => {
  const dir = await tempDir();
  try {
    const csv = join(dir, 'input.csv');
    await writeFile(csv, '..#\n.#.\n');
    const imported = run(['import', csv, '--id', 'cli_csv', '--name', 'CLI CSV', '--out', dir]);
    assert.equal(imported.status, 0, imported.stderr);
    assert.match(imported.stdout, /MAP cli_csv v1 draft 3x2/);

    const validate = run(['validate', 'cli_csv', '--out', dir]);
    assert.equal(validate.status, 0, `${validate.stdout}\n${validate.stderr}`);
  } finally {
    await cleanup(dir);
  }
});

test('CLI calibrate migrates a legacy map and supports dry-run', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_cal', '--preset', 'empty', '--width', '10', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const basePath = join(dir, 'cli_cal', 'base.json');
    const legacy = JSON.parse(await readFile(basePath, 'utf8'));
    delete legacy.coord.calibration;
    await writeFile(basePath, `${JSON.stringify(legacy, null, 2)}\n`);

    const dry = run(['calibrate', 'cli_cal', '--dry-run', '--out', dir]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /DRY CALIBRATE cli_cal type=none/);

    const migrated = run(['calibrate', 'cli_cal', '--out', dir]);
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.match(migrated.stdout, /CALIBRATE cli_cal type=none/);
    assert.match(migrated.stdout, /v1->v2/);

    const status = run(['status', 'cli_cal', '--out', dir]);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /version 2/);
    assert.match(status.stdout, /calibration none rmse=0/);
  } finally {
    await cleanup(dir);
  }
});

test('CLI verify and rehash report hash profiles', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_hash', '--preset', 'empty', '--width', '10', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const verify = run(['verify', 'cli_hash', '--out', dir]);
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /VERIFY cli_hash OK profile=dsh-map\/hash\/2/);
    assert.match(verify.stdout, /content=sha256:[0-9a-f]{64}/);

    const dry = run(['rehash', 'cli_hash', '--dry-run', '--out', dir]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /DRY REHASH cli_hash dsh-map\/hash\/2/);

    const rehash = run(['rehash', 'cli_hash', '--out', dir]);
    assert.equal(rehash.status, 0, rehash.stderr);
    assert.match(rehash.stdout, /REHASH cli_hash dsh-map\/hash\/2 .* -> dsh-map\/hash\/2 sha256:[0-9a-f]{64}/);

    const wrong = run(['verify', 'cli_hash', '--expect', 'sha256:deadbeef', '--out', dir]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stdout, /EXPECT content/);
  } finally {
    await cleanup(dir);
  }
});

test('CLI reports errors with stable codes', () => {
  const result = run(['validate', 'missing_map']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /E MAP_NOT_FOUND/);
});
