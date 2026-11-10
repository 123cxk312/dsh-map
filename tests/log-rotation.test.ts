import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendLog,
  compressLog,
  listLogSegments,
  loadLogEvents,
  logCompressionCodec,
  rotateLog,
  verifyLog,
} from '../src/map/log-store.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

async function seeded(): Promise<{ dir: string; store: MapStore; hash: string }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'log_rotate' });
  const saved = await store.save(result.base, result);
  return { dir, store, hash: saved.hash };
}

async function append(store: MapStore, count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    await appendLog(store, 'log_rotate', {
      type: 'map_load',
      source: 'cli',
      payload: { version: 1, hash: 'sha256:' + '1'.repeat(64) },
    });
  }
}

test('log rotate moves active events into a part and keeps seq continuous', async () => {
  const { dir, store } = await seeded();
  try {
    await append(store, 5);
    const first = await rotateLog(store, 'log_rotate');
    assert.equal(first.rotated, true);
    assert.equal(first.part, 'parts/part-000001.jsonl');
    assert.equal(first.events, 5);

    const segments = await listLogSegments(store, 'log_rotate');
    assert.deepEqual(
      segments.map((segment) => segment.rel),
      ['parts/part-000001.jsonl', 'events.jsonl'],
    );

    const loaded = await loadLogEvents(store, 'log_rotate');
    assert.equal(loaded.events.length, 5);
    assert.deepEqual(loaded.issues, []);

    await append(store, 2);
    const reloaded = await loadLogEvents(store, 'log_rotate');
    assert.equal(reloaded.events.length, 7);
    assert.equal(reloaded.events[6]?.seq, 7);
  } finally {
    await cleanup(dir);
  }
});

test('log rotate is a no-op for an empty active file', async () => {
  const { dir, store } = await seeded();
  try {
    const report = await rotateLog(store, 'log_rotate');
    assert.equal(report.rotated, false);
    assert.equal(report.part, null);
    assert.equal((await listLogSegments(store, 'log_rotate')).length, 0);
  } finally {
    await cleanup(dir);
  }
});

test('log compress keeps recent parts raw and round-trips older parts', async () => {
  const { dir, store } = await seeded();
  try {
    await append(store, 3);
    await rotateLog(store, 'log_rotate');
    await append(store, 2);
    await rotateLog(store, 'log_rotate');
    await append(store, 1);

    const report = await compressLog(store, 'log_rotate', { keep: 1 });
    assert.equal(report.codec, logCompressionCodec());
    assert.equal(report.compressed.length, 1);
    assert.equal(report.skipped.length, 1);
    assert.equal(report.compressed[0]?.startsWith('parts/part-000001.jsonl.'), true);

    const segments = await listLogSegments(store, 'log_rotate');
    assert.equal(segments.filter((segment) => segment.codec !== 'none').length, 1);
    const loaded = await loadLogEvents(store, 'log_rotate');
    assert.equal(loaded.events.length, 6);
    assert.deepEqual(loaded.issues, []);

    const verified = await verifyLog(store, 'log_rotate');
    assert.equal(verified.ok, true);
    assert.equal(verified.segments, 3);
    assert.equal(verified.compressed, 1);
  } finally {
    await cleanup(dir);
  }
});

test('log verify reports a corrupted compressed segment', async () => {
  const { dir, store } = await seeded();
  try {
    await append(store, 2);
    await rotateLog(store, 'log_rotate');
    await compressLog(store, 'log_rotate', { keep: 0 });

    const compressed = (await listLogSegments(store, 'log_rotate')).find(
      (segment) => segment.codec !== 'none',
    );
    assert.ok(compressed);
    await store.safeFs.writeFileAtomic(
      { path: compressed.path, mode: 'write', purpose: 'map' },
      Buffer.from('not a compressed log'),
    );

    const report = await verifyLog(store, 'log_rotate');
    assert.equal(report.ok, false);
    assert.ok(report.issues.length > 0);
  } finally {
    await cleanup(dir);
  }
});
