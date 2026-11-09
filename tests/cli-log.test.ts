import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('CLI log append/list/tail/verify and DYN write logging', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_log_map', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);

    const actorFile = join(dir, 'c1.json');
    await writeFile(
      actorFile,
      `${JSON.stringify(
        {
          id: 'C1',
          kind: 'player',
          pos: [1, 1],
          state: 'current',
          conf: 1,
          ttl: 3600,
          source: 'manual',
        },
        null,
        2,
      )}\n`,
    );
    const set = run(['dyn', 'set', 'cli_log_map', 'C1', '--file', actorFile, '--add', '--out', dir]);
    assert.equal(set.status, 0, set.stderr);

    const listDyn = run(['log', 'list', 'cli_log_map', '--type', 'dyn_write', '--json', '--out', dir]);
    assert.equal(listDyn.status, 0, listDyn.stderr);
    const dynEvents = JSON.parse(listDyn.stdout) as { events: Array<{ type: string; seq: number }> };
    assert.equal(dynEvents.events.length, 1);
    assert.equal(dynEvents.events[0]?.type, 'dyn_write');
    assert.equal(dynEvents.events[0]?.seq, 1);

    const append = run([
      'log', 'append', 'cli_log_map', '--type', 'map_unload', '--source', 'cli',
      '--actor', 'tester', '--out', dir,
    ]);
    assert.equal(append.status, 0, append.stderr);
    assert.match(append.stdout, /seq=2/);

    const tail = run(['log', 'tail', 'cli_log_map', '--limit', '1', '--json', '--out', dir]);
    assert.equal(tail.status, 0, tail.stderr);
    const tailed = JSON.parse(tail.stdout) as { events: Array<{ seq: number; type: string }> };
    assert.deepEqual(tailed.events.map((event) => event.seq), [2]);
    assert.equal(tailed.events[0]?.type, 'map_unload');

    const verify = run(['log', 'verify', 'cli_log_map', '--json', '--out', dir]);
    assert.equal(verify.status, 0, verify.stderr);
    const report = JSON.parse(verify.stdout) as { ok: boolean; events: number; first_seq: number; last_seq: number };
    assert.equal(report.ok, true);
    assert.equal(report.events, 2);
    assert.equal(report.first_seq, 1);
    assert.equal(report.last_seq, 2);

    const dynVerify = run(['dyn', 'verify', 'cli_log_map', '--json', '--out', dir]);
    assert.equal(dynVerify.status, 0, dynVerify.stderr);
    const dynReport = JSON.parse(dynVerify.stdout) as { log: { id: string; status: string } };
    assert.equal(dynReport.log.id, 'B-26');
    assert.equal(dynReport.log.status, 'pass');
  } finally {
    await cleanup(dir);
  }
});
