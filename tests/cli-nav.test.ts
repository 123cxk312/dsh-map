import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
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

test('CLI nav learn/experience persists a validated experience graph', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'nav_learn', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);

    const empty = run(['nav', 'experience', 'nav_learn', '--json', '--out', dir]);
    assert.equal(empty.status, 0, empty.stderr);
    const emptyReport = JSON.parse(empty.stdout) as { nodes: number; edges: number };
    assert.equal(emptyReport.nodes, 0);
    assert.equal(emptyReport.edges, 0);

    const pathFile = join(dir, 'path.json');
    await writeFile(
      pathFile,
      `${JSON.stringify([
        [0, 0],
        [2, 0],
        [2, 2],
      ])}\n`,
    );
    const learn = run([
      'nav', 'learn', 'nav_learn', '--file', pathFile,
      '--time', '5', '--risk', '0.1', '--source', 'player', '--out', dir,
    ]);
    assert.equal(learn.status, 0, learn.stderr);
    assert.match(learn.stdout, /nodes=\+3 edges=\+2/);

    const graph = JSON.parse(
      await readFile(join(dir, 'nav_learn', 'nav', 'experience.json'), 'utf8'),
    ) as { schema: string; nodes: unknown[]; edges: unknown[]; base_hash: string };
    assert.equal(graph.schema, 'dsh-map/experience/1');
    assert.equal(graph.nodes.length, 3);
    assert.equal(graph.edges.length, 2);
    assert.match(graph.base_hash, /^sha256:/);

    const report = run(['nav', 'experience', 'nav_learn', '--json', '--out', dir]);
    assert.equal(report.status, 0, report.stderr);
    const parsed = JSON.parse(report.stdout) as { nodes: number; edges: number; pruned: number };
    assert.equal(parsed.nodes, 3);
    assert.equal(parsed.edges, 2);
    assert.equal(parsed.pruned, 0);
  } finally {
    await cleanup(dir);
  }
});

test('CLI nav experience reports STALE as an empty graph after a base change', async () => {
  const dir = await tempDir();
  try {
    run(['init', 'nav_stale', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    const pathFile = join(dir, 'path.json');
    await writeFile(pathFile, `${JSON.stringify([[0, 0], [3, 0]])}\n`);
    const learn = run(['nav', 'learn', 'nav_stale', '--file', pathFile, '--out', dir]);
    assert.equal(learn.status, 0, learn.stderr);

    // Re-initialising with a different layout changes base_hash, so the graph
    // must be treated as stale and loaded as empty.
    const replace = run([
      'init', 'nav_stale', '--preset', 'maze', '--width', '8', '--height', '8',
      '--seed', '9', '--out', dir,
    ]);
    assert.equal(replace.status, 0, replace.stderr);

    const report = run(['nav', 'experience', 'nav_stale', '--json', '--out', dir]);
    assert.equal(report.status, 0, report.stderr);
    const parsed = JSON.parse(report.stdout) as { nodes: number; edges: number };
    assert.equal(parsed.nodes, 0);
    assert.equal(parsed.edges, 0);
  } finally {
    await cleanup(dir);
  }
});
