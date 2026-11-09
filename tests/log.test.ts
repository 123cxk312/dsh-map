import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LogError } from '../src/map/log.ts';
import {
  appendLog,
  listLogEvents,
  loadLogEvents,
  logPath,
  tailLogEvents,
  verifyLog,
} from '../src/map/log-store.ts';
import { runValidationReport } from '../src/map/validation-report.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

async function logStore(): Promise<{ dir: string; store: MapStore; baseHash: string }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'log_map' });
  const saved = await store.save(result.base, result);
  return { dir, store, baseHash: saved.hash };
}

test('LOG append assigns monotonic seq and list/tail filters events', async () => {
  const { dir, store, baseHash } = await logStore();
  try {
    const load = await appendLog(store, 'log_map', {
      type: 'map_load',
      source: 'cli',
      actor: 'tester',
      t: 100,
      payload: { version: 1, hash: baseHash },
    });
    const write = await appendLog(store, 'log_map', {
      type: 'dyn_write',
      source: 'cli',
      t: 101,
      payload: { id: 'C1', kind: 'player', pos: [1, 1], conf: 1, source: 'manual' },
    });
    const unload = await appendLog(store, 'log_map', {
      type: 'map_unload',
      source: 'cli',
      t: 102,
    });
    assert.deepEqual([load.seq, write.seq, unload.seq], [1, 2, 3]);

    const bundle = await loadLogEvents(store, 'log_map');
    assert.equal(bundle.present, true);
    assert.equal(bundle.events.length, 3);
    assert.equal(bundle.issues.length, 0);

    const writes = await listLogEvents(store, 'log_map', { type: 'dyn_write' });
    assert.deepEqual(writes.events.map((event) => event.seq), [2]);
    const recent = await listLogEvents(store, 'log_map', { since: 101.5 });
    assert.deepEqual(recent.events.map((event) => event.seq), [3]);
    const after = await listLogEvents(store, 'log_map', { afterSeq: 1 });
    assert.deepEqual(after.events.map((event) => event.seq), [2, 3]);
    const limited = await listLogEvents(store, 'log_map', { limit: 1 });
    assert.deepEqual(limited.events.map((event) => event.seq), [1]);

    const tail = await tailLogEvents(store, 'log_map', 2);
    assert.deepEqual(tail.events.map((event) => event.seq), [2, 3]);
    assert.equal((await tailLogEvents(store, 'log_map', 0)).events.length, 0);

    const report = await verifyLog(store, 'log_map');
    assert.equal(report.ok, true);
    assert.equal(report.events, 3);
    assert.equal(report.first_seq, 1);
    assert.equal(report.last_seq, 3);
  } finally {
    await cleanup(dir);
  }
});

test('LOG is excluded from meta.files and files hash', async () => {
  const { dir, store, baseHash } = await logStore();
  try {
    const before = await store.load('log_map');
    await appendLog(store, 'log_map', {
      type: 'map_load',
      source: 'cli',
      payload: { version: 1, hash: baseHash },
    });
    const after = await store.load('log_map');
    assert.equal(after.files_hash, before.files_hash);
    const meta = JSON.parse(await readFile(join(dir, 'log_map', 'meta.json'), 'utf8'));
    assert.equal(meta.files['log/events.jsonl'], undefined);
    assert.equal(meta.hashes.files, before.files_hash);
  } finally {
    await cleanup(dir);
  }
});

test('LOG verify detects JSON, schema and sequence corruption; append refuses invalid logs', async () => {
  const { dir, store, baseHash } = await logStore();
  try {
    await appendLog(store, 'log_map', {
      type: 'map_load',
      source: 'cli',
      t: 1,
      payload: { version: 1, hash: baseHash },
    });
    await appendLog(store, 'log_map', {
      type: 'map_unload',
      source: 'cli',
      t: 2,
    });
    const path = logPath(store, 'log_map');
    const lines = (await readFile(path, 'utf8')).trim().split(/\r?\n/);
    const first = JSON.parse(lines[0]!);
    const duplicate = { ...first, t: 3 };
    await writeFile(path, `${JSON.stringify(first)}\n${JSON.stringify(duplicate)}\n`);

    const report = await verifyLog(store, 'log_map');
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.code === 'LOG_SEQ_GAP'));

    await assert.rejects(
      () =>
        appendLog(store, 'log_map', {
          type: 'map_unload',
          source: 'cli',
        }),
      (error: unknown) => error instanceof LogError && error.code === 'LOG_INVALID',
    );

    await writeFile(path, '{"bad":true}\n');
    const parsed = await verifyLog(store, 'log_map');
    assert.equal(parsed.ok, false);
    assert.ok(parsed.issues.some((issue) => issue.code === 'LOG_INVALID'));
  } finally {
    await cleanup(dir);
  }
});

test('LOG append validates payload and size, and B-26 reflects LOG integrity', async () => {
  const { dir, store, baseHash } = await logStore();
  try {
    await assert.rejects(
      () => appendLog(store, 'log_map', { type: 'map_load', source: 'cli' }),
      (error: unknown) => error instanceof LogError && error.code === 'LOG_INVALID',
    );
    await assert.rejects(
      () =>
        appendLog(store, 'log_map', {
          type: 'error',
          source: 'cli',
          payload: { code: 'BIG', message: 'x'.repeat(70 * 1024) },
        }),
      (error: unknown) => error instanceof LogError && error.code === 'LOG_EVENT_TOO_LARGE',
    );

    await appendLog(store, 'log_map', {
      type: 'map_load',
      source: 'cli',
      payload: { version: 1, hash: baseHash },
    });
    const loaded = await store.load('log_map');
    const log = await loadLogEvents(store, 'log_map');
    const pass = await runValidationReport(loaded, { log });
    assert.equal(pass.checks.find((check) => check.id === 'B-26')?.status, 'pass');

    const bad = { ...log, issues: [{ code: 'LOG_SEQ_GAP', path: 'events[0]', message: 'gap' }] };
    const fail = await runValidationReport(loaded, { log: bad });
    assert.equal(fail.checks.find((check) => check.id === 'B-26')?.status, 'fail');
  } finally {
    await cleanup(dir);
  }
});
