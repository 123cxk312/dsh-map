import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { applyDerived, deriveMap } from '../src/map/derive.ts';
import { affineCalibration } from '../src/map/coord.ts';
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
    // Four states must add up to the check count; a state that silently held
    // checks would make the summary lie about coverage.
    assert.equal(
      report.summary.pass +
        report.summary.fail +
        report.summary.skip +
        report.summary.unmeasured,
      report.checks.length,
    );
  } finally {
    await cleanup(dir);
  }
});

test('the five self-certifying checks never pass', async () => {
  // B-02 proves only that the matrix is invertible, B-06 compares derived chokes
  // against themselves, B-11 measures layer bytes rather than memory, and B-17/B-18
  // were hard-coded skips. Each used to be reported as `pass` or as a `skip` that
  // read like "not applicable", so the map looked fully checked.
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 21, height: 15, id: 'gate_states' });
    applyDerived(result.base, deriveMap(result));
    await store.save(result.base, result);
    const loaded = await store.load('gate_states');
    const preview = join(dir, 'preview.png');
    await writeFile(preview, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const report = await runValidationReport(loaded, { loadMs: 1, previewPath: preview });
    const status = (id: string) => report.checks.find((check) => check.id === id)?.status;
    const details = (id: string) => report.checks.find((check) => check.id === id)?.details ?? '';

    for (const id of ['B-02', 'B-06', 'B-11', 'B-17', 'B-18']) {
      assert.notEqual(status(id), 'pass', `${id} must not claim a pass`);
    }
    // The fixture has no metric calibration, so B-02 has nothing to measure and
    // `skip` is the honest answer — the point is that it is not a `pass`.
    assert.equal(status('B-02'), 'skip');
    assert.match(details('B-02'), /no metric calibration/);
    assert.equal(status('B-06'), 'unmeasured');
    assert.match(details('B-06'), /compared against themselves/);
    assert.equal(status('B-11'), 'unmeasured');
    assert.match(details('B-11'), /peak memory/);
    // Not a lane map: genuinely inapplicable, so `skip` is right here.
    assert.equal(status('B-17'), 'skip');
    assert.equal(status('B-18'), 'unmeasured');
    assert.ok(report.summary.unmeasured >= 3, `unmeasured=${String(report.summary.unmeasured)}`);
  } finally {
    await cleanup(dir);
  }
});

test('a calibrated map reports B-02 as unmeasured, not as a pass', async () => {
  // With a matrix the round trip runs and succeeds — and still proves only that the
  // matrix is invertible, not that the origin or tile size are right.
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 21, height: 15, id: 'calibrated_gate' });
    result.base.coord.screen = [21 * 16, 15 * 16];
    result.base.coord.calibration = affineCalibration(16, 16, [0, 0]);
    applyDerived(result.base, deriveMap(result));
    await store.save(result.base, result);
    const loaded = await store.load('calibrated_gate');
    const preview = join(dir, 'preview.png');
    await writeFile(preview, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const report = await runValidationReport(loaded, { loadMs: 1, previewPath: preview });
    const b02 = report.checks.find((check) => check.id === 'B-02');
    assert.equal(b02?.status, 'unmeasured');
    assert.match(b02?.details ?? '', /algebraic identity/);
    assert.match(b02?.metric ?? '', /samples=\d+/);
    assert.doesNotMatch(b02?.metric ?? '', /samples=0\b/);
  } finally {
    await cleanup(dir);
  }
});

test('B-17 is unmeasured on a lane map instead of skip', async () => {
  // `movement === 'lane' ? 'skip' : 'skip'` said "not a lane map" about a lane map.
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 8, id: 'lane_gate' });
    result.base.profile = {
      perspective: 'lane',
      movement: 'lane',
      gravity: false,
      abilities: [],
      interaction: 'proximity',
      view: 'top_down',
      canonical: 'lane2d',
    };
    result.base.coord.type = 'lane2d';
    result.base.rules.movement = 'lane';
    await store.save(result.base, result);
    const loaded = await store.load('lane_gate');
    const report = await runValidationReport(loaded, { loadMs: 1 });
    const b17 = report.checks.find((check) => check.id === 'B-17');
    assert.equal(b17?.status, 'unmeasured');
    assert.match(b17?.details ?? '', /not implemented/);
  } finally {
    await cleanup(dir);
  }
});

test('a singular calibration fails B-02 instead of throwing', async () => {
  // `roundTripStats` throws on an uninvertible matrix. Before, that propagated out
  // of `runValidationReport`, so a broken map produced no report at all — the
  // failure looked like a crash rather than a diagnosis.
  //
  // A singular matrix cannot be saved (the store rejects it), so the loaded map is
  // constructed directly: the report must still cope with one, because a map on disk
  // can be hand-edited or written by an older version.
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 8, id: 'singular_gate' });
    await store.save(result.base, result);
    const loaded = await store.load('singular_gate');
    loaded.base.coord.calibration = {
      type: 'affine2d',
      matrix: [0, 0, 0, 0, 0, 0],
      rmse: 0,
      method: 'manual',
    };
    const report = await runValidationReport(loaded, { loadMs: 1 });
    const b02 = report.checks.find((check) => check.id === 'B-02');
    assert.equal(b02?.status, 'fail');
    assert.match(b02?.details ?? '', /cannot be inverted/);
  } finally {
    await cleanup(dir);
  }
});

test('an uncalibrated map skips B-02 rather than passing it', async () => {
  // `type: "none"` has no matrix, so there is nothing to round-trip. `pass` used to
  // be reported because 0 samples satisfy `max <= 1`.
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 8, id: 'uncalibrated_gate' });
    await store.save(result.base, result);
    const loaded = await store.load('uncalibrated_gate');
    const report = await runValidationReport(loaded, { loadMs: 1 });
    const b02 = report.checks.find((check) => check.id === 'B-02');
    assert.equal(b02?.status, 'skip');
    assert.match(b02?.details ?? '', /no metric calibration/);
  } finally {
    await cleanup(dir);
  }
});
