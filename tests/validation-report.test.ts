import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { applyDerived, deriveMap } from '../src/map/derive.ts';
import { runValidationReport } from '../src/map/validation-report.ts';
import { MapStore } from '../src/map/store.ts';

test('validation report covers B-01..B-26 and passes the derived fixture', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 21, height: 15, id: 'validation_report' });
    applyDerived(result.base, deriveMap(result));
    await store.save(result.base, result);
    const loaded = await store.load('validation_report');
    const preview = join(dir, 'preview.png');
    await writeFile(preview, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const report = await runValidationReport(loaded, { loadMs: 1, previewPath: preview });
    assert.equal(report.checks.length, 26);
    assert.deepEqual(
      report.checks.map((check) => check.id),
      Array.from({ length: 26 }, (_, index) => `B-${String(index + 1).padStart(2, '0')}`),
    );
    assert.equal(report.summary.fail, 0);
    assert.equal(report.checks.find((check) => check.id === 'B-07')?.status, 'pass');
    assert.equal(report.checks.find((check) => check.id === 'B-16')?.status, 'pass');
    assert.equal(report.checks.find((check) => check.id === 'B-19')?.status, 'pass');
    assert.equal(report.checks.find((check) => check.id === 'B-20')?.status, 'pass');
    assert.equal(report.checks.find((check) => check.id === 'B-21')?.status, 'skip');
    assert.equal(report.checks.find((check) => check.id === 'B-22')?.status, 'skip');
    assert.equal(report.checks.find((check) => check.id === 'B-23')?.status, 'pass');
    assert.equal(report.checks.find((check) => check.id === 'B-24')?.status, 'skip');
    assert.equal(report.checks.find((check) => check.id === 'B-25')?.status, 'skip');
    assert.equal(report.checks.find((check) => check.id === 'B-26')?.status, 'skip');
  } finally {
    await cleanup(dir);
  }
});
