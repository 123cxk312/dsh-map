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

test('CLI log archive/summaries expose day files and roll-up metrics', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'cli_log_arch', '--preset', 'empty', '--width', '8', '--height', '8', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);

    for (let day = 0; day < 2; day++) {
      const append = run([
        'log', 'append', 'cli_log_arch', '--type', 'route_request', '--source', 'cli',
        '--t', String(1790856000 + day * 86400), '--payload', '{"from":"S1","to":"P1"}', '--out', dir,
      ]);
      assert.equal(append.status, 0, append.stderr);
      const rotate = run(['log', 'rotate', 'cli_log_arch', '--out', dir]);
      assert.equal(rotate.status, 0, rotate.stderr);
    }

    const archive = run([
      'log', 'archive', 'cli_log_arch', '--keep-days', '0', '--json', '--out', dir,
    ]);
    assert.equal(archive.status, 0, archive.stderr);
    const parsed = JSON.parse(archive.stdout) as {
      days: Array<{ day: string; events: number }>;
      removed_segments: string[];
    };
    assert.equal(parsed.days.length, 1);
    assert.ok(parsed.removed_segments.length >= 1);
    const dayFile = await readFile(
      join(dir, 'cli_log_arch', 'log', 'days', `${parsed.days[0]!.day}.jsonl`),
      'utf8',
    );
    assert.match(dayFile, /route_request/);

    const summaries = run(['log', 'summaries', 'cli_log_arch', '--json', '--out', dir]);
    assert.equal(summaries.status, 0, summaries.stderr);
    const summaryReport = JSON.parse(summaries.stdout) as {
      rollup: { days: number; route_requests: number };
      summaries: Array<{ day: string; metrics: { route_requests: number } }>;
    };
    assert.equal(summaryReport.rollup.days, 1);
    assert.ok(summaryReport.rollup.route_requests >= 1);

    const verify = run(['log', 'verify', 'cli_log_arch', '--json', '--out', dir]);
    assert.equal(verify.status, 0, verify.stderr);
    const verifyReport = JSON.parse(verify.stdout) as { ok: boolean; days?: number };
    assert.equal(verifyReport.ok, true);
    assert.ok((verifyReport.days ?? 0) >= 1);
  } finally {
    await cleanup(dir);
  }
});
