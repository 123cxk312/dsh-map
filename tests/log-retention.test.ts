import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { appendLog, loadLogEvents, logPartsDir, rotateLog } from '../src/map/log-store.ts';
import {
  applyLogRetention,
  dailyLogBuckets,
  dailyLogPath,
  scanLogPrivacy,
} from '../src/map/log-retention.ts';
import type { LogEvent } from '../src/map/log.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

const ID = 'log_retention';

async function seeded(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: ID });
  await store.save(result.base, result);
  return { dir, store };
}

function event(seq: number, t: number): LogEvent {
  return {
    seq,
    t,
    type: 'map_load',
    map_id: ID,
    source: 'cli',
    v: 1,
    payload: { version: 1, hash: `sha256:${'a'.repeat(64)}` },
  };
}

test('privacy scan flags screenshots, secrets and long free text', () => {
  const events: LogEvent[] = [
    {
      ...event(1, 1),
      payload: { screenshot: 'capture.png' },
    },
    {
      ...event(2, 2),
      payload: { token: 'abc' },
    },
    {
      ...event(3, 3),
      payload: { note: `Bearer ${'x'.repeat(24)}` },
    },
    {
      ...event(4, 4),
      payload: { dialog: 'x'.repeat(200) },
    },
    {
      ...event(5, 5),
      payload: { id: 'C1', pos: [1, 1] },
    },
  ];
  const issues = scanLogPrivacy(events);
  assert.ok(issues.some((issue) => issue.kind === 'screenshot'));
  assert.ok(issues.some((issue) => issue.kind === 'secret'));
  assert.ok(issues.some((issue) => issue.kind === 'user_text'));
  assert.equal(issues.filter((issue) => issue.path.includes('seq=5')).length, 0);
});

test('daily buckets group events by UTC date', () => {
  const day1 = Date.UTC(2026, 10, 11, 12, 0, 0) / 1000;
  const day2 = Date.UTC(2026, 10, 12, 1, 0, 0) / 1000;
  const buckets = dailyLogBuckets([event(1, day1), event(2, day1 + 60), event(3, day2)]);
  assert.equal(buckets.size, 2);
  assert.equal(buckets.get('2026-11-11')?.length, 2);
  assert.equal(buckets.get('2026-11-12')?.length, 1);

  const { store, dir } = { store: new MapStore('.'), dir: '' };
  try {
    assert.match(dailyLogPath(store, ID, '2026-11-11'), /days[\\/]2026-11-11\.jsonl$/);
    assert.throws(() => dailyLogPath(store, ID, '11-11'), /invalid log day/);
  } finally {
    void dir;
  }
});

test('retention drops old parts and never deletes the active file', async () => {
  const { dir, store } = await seeded();
  try {
    await appendLog(store, ID, { type: 'map_load', source: 'cli', t: 1, payload: { version: 1, hash: 'sha256:x' } });
    await rotateLog(store, ID);
    await appendLog(store, ID, { type: 'map_unload', source: 'cli', t: 2 });
    await rotateLog(store, ID);
    await appendLog(store, ID, { type: 'map_load', source: 'cli', t: 3, payload: { version: 1, hash: 'sha256:y' } });

    const old = Date.now() / 1000 + 40 * 24 * 60 * 60;
    const report = await applyLogRetention(store, ID, { keepDays: 30, now: old, minSegments: 0 });
    assert.equal(report.removed.length, 2);
    assert.equal(report.kept, 1);
    assert.ok(report.after_bytes < report.before_bytes);

    const parts = await store.safeFs.readdir({
      path: logPartsDir(store, ID),
      mode: 'read',
      purpose: 'map',
    });
    assert.equal(parts.length, 0);
    const bundle = await loadLogEvents(store, ID);
    assert.equal(bundle.events.length, 1);
    assert.equal(bundle.events[0]?.t, 3);
  } finally {
    await cleanup(dir);
  }
});

test('retention enforces the byte cap on the oldest parts first', async () => {
  const { dir, store } = await seeded();
  try {
    for (let i = 0; i < 3; i++) {
      await appendLog(store, ID, {
        type: 'map_load',
        source: 'cli',
        t: 10 + i,
        payload: { version: 1, hash: `sha256:${'b'.repeat(64)}` },
      });
      await rotateLog(store, ID);
    }
    const report = await applyLogRetention(store, ID, {
      keepDays: 3650,
      maxBytes: 1,
      minSegments: 1,
    });
    // keepDays=3650 keeps everything archive-eligible, so the byte cap is the
    // only thing removing parts here: the oldest parts go first.
    assert.ok(report.removed.length >= 1);
    const parts = await store.safeFs.readdir({
      path: logPartsDir(store, ID),
      mode: 'read',
      purpose: 'map',
    });
    assert.ok(parts.length >= 1, 'retention must leave at least minSegments parts');
    const bundle = await loadLogEvents(store, ID, { segment: 'events.jsonl' });
    assert.equal(bundle.present, true);
    assert.equal(bundle!.events.length, 0);
  } finally {
    await cleanup(dir);
  }
});
