import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { MapStore } from '../src/map/store.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(root, 'tools', 'verify-map.mjs');

function run(mapDir: string) {
  return spawnSync(process.execPath, [script, mapDir, '--json'], {
    encoding: 'utf8',
  });
}

test('standalone verifier matches store hashes and detects tampering', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 21, height: 15, id: 'script_verify' });
    await store.save(result.base, result);
    const expected = await store.verify('script_verify');
    const mapDir = join(dir, 'script_verify');

    const ok = run(mapDir);
    assert.equal(ok.status, 0, ok.stderr);
    const report = JSON.parse(ok.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.hashes.content, expected.hashes.content);
    assert.equal(report.hashes.files, expected.hashes.files);

    const chunkPath = join(mapDir, 'chunks', '0_0', 'walkable.bin');
    const chunk = await readFile(chunkPath);
    chunk[0] = chunk[0]! ^ 0x01;
    await writeFile(chunkPath, chunk);
    const tampered = run(mapDir);
    assert.equal(tampered.status, 1);
    const tamperedReport = JSON.parse(tampered.stdout);
    assert.equal(tamperedReport.ok, false);
    assert.ok(
      tamperedReport.issues.some(
        (issue: { path: string; code: string }) =>
          issue.path === 'chunks/0_0/walkable.bin' && issue.code === 'FILES_HASH_MISMATCH',
      ),
    );
  } finally {
    await cleanup(dir);
  }
});
