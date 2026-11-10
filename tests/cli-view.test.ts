import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, tempDir } from './helpers.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'src', 'cli', 'mapforge.ts');

function run(args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('CLI view is read-only and preview --view uses the frame renderer', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_view', '--preset', 'empty', '--width', '6', '--height', '5', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const before = (await readdir(dir, { recursive: true })).sort();

    const view = run([
      'view',
      'cli_view',
      '--view',
      'isometric',
      '--scale',
      '6',
      '--json',
      '--out',
      dir,
    ]);
    assert.equal(view.status, 0, view.stderr);
    const frame = JSON.parse(view.stdout) as {
      view: { id: string };
      width: number;
      height: number;
      stats: { terrain: number };
    };
    assert.equal(frame.view.id, 'isometric');
    assert.ok(frame.width > 0 && frame.height > 0);
    assert.ok(frame.stats.terrain > 0);

    const after = (await readdir(dir, { recursive: true })).sort();
    assert.deepEqual(after, before);

    const preview = run([
      'preview',
      'cli_view',
      '--view',
      'isometric',
      '--scale',
      '6',
      '--out',
      dir,
    ]);
    assert.equal(preview.status, 0, preview.stderr);
    const svg = await readFile(join(dir, 'cli_view', 'preview.svg'), 'utf8');
    assert.match(svg, /<polygon/);

    const bad = run(['view', 'cli_view', '--view', 'nope', '--out', dir]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--view must be one of/);
  } finally {
    await cleanup(dir);
  }
});
