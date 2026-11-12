import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('CLI log privacy/retention/days report and prune safely', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_log_ret', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);
    const append = run([
      'log', 'append', 'cli_log_ret', '--type', 'map_load', '--source', 'cli',
      '--payload', '{"version":1,"hash":"sha256:' + 'a'.repeat(64) + '"}', '--out', dir,
    ]);
    assert.equal(append.status, 0, append.stderr);

    const privacy = run(['log', 'privacy', 'cli_log_ret', '--json', '--out', dir]);
    assert.equal(privacy.status, 0, privacy.stderr);
    const privacyReport = JSON.parse(privacy.stdout) as {
      events: number;
      issues: Array<{ kind: string; detail: string }>;
    };
    assert.equal(privacyReport.events, 1);
    assert.equal(privacyReport.issues.length, 0);

    const days = run(['log', 'days', 'cli_log_ret', '--json', '--out', dir]);
    assert.equal(days.status, 0, days.stderr);
    const dayReport = JSON.parse(days.stdout) as { days: Array<{ day: string; events: number }> };
    assert.equal(dayReport.days.length, 1);
    assert.match(dayReport.days[0]?.day ?? '', /^\d{4}-\d{2}-\d{2}$/);

    const retention = run([
      'log', 'retention', 'cli_log_ret', '--keep-days', '30', '--max-mb', '64',
      '--json', '--out', dir,
    ]);
    assert.equal(retention.status, 0, retention.stderr);
    const retentionReport = JSON.parse(retention.stdout) as {
      removed: string[];
      kept: number;
    };
    assert.equal(retentionReport.removed.length, 0);
    assert.ok(retentionReport.kept >= 1);
  } finally {
    await cleanup(dir);
  }
});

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
    const set = run([
      'dyn', 'set', 'cli_log_map', 'C1', '--file', actorFile,
      '--add', '--backend', 'json', '--out', dir,
    ]);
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

    const mapDir = join(dir, 'cli_log_map');
    const baseBefore = await readFile(join(mapDir, 'base.json'));
    const dynBefore = await readFile(join(mapDir, 'dyn', 'state.json'));
    const backendBefore = await readFile(join(mapDir, 'dyn', 'backend.json'));
    const replay = run([
      'log', 'replay', 'cli_log_map', '--at', '9999999999',
      '--from', 'C1', '--to', 'C1', '--context', '{}', '--json', '--out', dir,
    ]);
    assert.equal(replay.status, 0, replay.stderr);
    const replayed = JSON.parse(replay.stdout) as {
      applied: number;
      actors: Array<{ id: string; kind: string }>;
      var_set_hash?: string;
      route?: { found: boolean };
    };
    assert.equal(replayed.applied, 1);
    assert.deepEqual(replayed.actors.map((actor) => actor.id), ['C1']);
    assert.match(replayed.var_set_hash ?? '', /^sha256:/);
    assert.equal(replayed.route?.found, true);
    assert.deepEqual(await readFile(join(mapDir, 'base.json')), baseBefore);
    assert.deepEqual(await readFile(join(mapDir, 'dyn', 'state.json')), dynBefore);
    assert.deepEqual(await readFile(join(mapDir, 'dyn', 'backend.json')), backendBefore);

    const metrics = run(['log', 'metrics', 'cli_log_map', '--json', '--out', dir]);
    assert.equal(metrics.status, 0, metrics.stderr);
    const metricReport = JSON.parse(metrics.stdout) as {
      events: number;
      dyn_write: number;
      conflicts: number;
    };
    assert.equal(metricReport.events, 2);
    assert.equal(metricReport.dyn_write, 1);
    assert.equal(metricReport.conflicts, 0);

    const dynVerify = run(['dyn', 'verify', 'cli_log_map', '--json', '--out', dir]);
    assert.equal(dynVerify.status, 0, dynVerify.stderr);
    const dynReport = JSON.parse(dynVerify.stdout) as { log: { id: string; status: string } };
    assert.equal(dynReport.log.id, 'B-26');
    assert.equal(dynReport.log.status, 'pass');

    const conflict = run([
      'dyn', 'move', 'cli_log_map', 'C1', '2,2', '--expected-rev', '1', '--out', dir,
    ]);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /ERR_DYN_CONFLICT/);
    const conflicts = run(['log', 'list', 'cli_log_map', '--type', 'conflict', '--json', '--out', dir]);
    assert.equal(conflicts.status, 0, conflicts.stderr);
    const conflictReport = JSON.parse(conflicts.stdout) as {
      events: Array<{
        type: string;
        payload?: { entity_id?: string; values?: { expected_rev?: number } };
      }>;
    };
    assert.equal(conflictReport.events.length, 1);
    assert.equal(conflictReport.events[0]?.type, 'conflict');
    assert.equal(conflictReport.events[0]?.payload?.entity_id, '*');
    assert.equal(conflictReport.events[0]?.payload?.values?.expected_rev, 1);
  } finally {
    await cleanup(dir);
  }
});
