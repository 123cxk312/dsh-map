import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MapAdmin } from '../src/host/admin.ts';
import { loadLogEvents } from '../src/map/log-store.ts';
import { probeLogEvents } from '../src/map/log-probe.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

/**
 * LOG has three states, not two.
 *
 * Before this, a corrupt log came back as `present: true, events: 0` — which
 * reads as an empty but healthy log — and a log that threw while loading was
 * swallowed by `.catch(() => undefined)` into `present: false`, which reads as
 * "this map has no log". Both are the opposite of the truth, and DYN already
 * distinguishes missing / ok / error. LOG now does the same.
 */

async function seeded(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'log_map' });
  await store.save(result.base, result);
  return { dir, store };
}

test('a map with no log reports missing, not error', async () => {
  const { dir, store } = await seeded();
  try {
    const probe = await probeLogEvents(store, 'log_map');
    assert.equal(probe.status, 'missing');
    assert.equal(probe.events, 0);
    assert.equal(probe.error, undefined);

    const detail = await new MapAdmin(store).detail('log_map');
    assert.equal(detail.log.status, 'missing');
    assert.equal(detail.log.present, false);
    assert.equal(detail.log.error, null);
  } finally {
    await cleanup(dir);
  }
});

test('a readable log reports ok with its event count', async () => {
  const { dir, store } = await seeded();
  try {
    const { appendLog } = await import('../src/map/log-store.ts');
    const saved = await store.load('log_map');
    await appendLog(store, 'log_map', {
      type: 'map_load',
      source: 'cli',
      payload: { version: saved.base.version, hash: saved.base.hash },
    });

    const probe = await probeLogEvents(store, 'log_map');
    assert.equal(probe.status, 'ok');
    assert.equal(probe.events, 1);
    assert.equal(probe.error, undefined);

    const detail = await new MapAdmin(store).detail('log_map');
    assert.equal(detail.log.status, 'ok');
    assert.equal(detail.log.events, 1);
    assert.equal(detail.log.error, null);
    assert.equal(
      detail.validation.failureDetails.some((item) => item.id === 'B-26'),
      false,
      'a clean log must not fail B-26',
    );
  } finally {
    await cleanup(dir);
  }
});

test('a corrupt log reports error and fails B-26', async () => {
  const { dir, store } = await seeded();
  try {
    const logDir = join(dir, 'log_map', 'log');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(logDir, { recursive: true });
    // Every line is broken JSON: files exist, nothing can be parsed. This used
    // to report `present: true, events: 0`, i.e. a healthier reading than an
    // empty log.
    await writeFile(join(logDir, 'events.jsonl'), '{not json\n{also not\n');

    const bundle = await loadLogEvents(store, 'log_map');
    assert.equal(bundle.status, 'error');
    assert.ok(bundle.error !== undefined && bundle.error.length > 0);
    assert.equal(bundle.present, true, 'the files exist, so present stays true');

    const probe = await probeLogEvents(store, 'log_map');
    assert.equal(probe.status, 'error');
    assert.ok(probe.error !== undefined);

    const admin = new MapAdmin(store);
    const overview = await admin.overview();
    assert.equal(overview.health.find((entry) => entry.id === 'log')?.ok, false);
    assert.match(overview.health.find((entry) => entry.id === 'log')?.detail ?? '', /unreadable/);

    const detail = await admin.detail('log_map');
    assert.equal(detail.log.status, 'error');
    assert.ok(detail.log.error !== null);
    const b26 = detail.validation.failureDetails.find((item) => item.id === 'B-26');
    assert.ok(b26 !== undefined, 'B-26 must fail rather than skip');
    assert.match(b26?.details ?? '', /events\.jsonl|JSON/);
  } finally {
    await cleanup(dir);
  }
});

test('a log that throws while loading reports error, not absence', async () => {
  const { dir, store } = await seeded();
  try {
    // `log` exists as a *file*, so listing it as a directory throws before any
    // event is read. `.catch(() => undefined)` at the call site used to turn this
    // into "no log", which is the healthiest possible reading of a broken state.
    await writeFile(join(dir, 'log_map', 'log'), 'not a directory');

    const probe = await probeLogEvents(store, 'log_map');
    assert.equal(probe.status, 'error');
    assert.ok(probe.error !== undefined);
    assert.match(probe.error, /directory/i);

    const detail = await new MapAdmin(store).detail('log_map');
    assert.equal(detail.log.status, 'error');
    assert.equal(detail.log.present, false, 'nothing was readable');
    assert.ok(detail.validation.failureDetails.some((item) => item.id === 'B-26'));

    const overview = await new MapAdmin(store).overview();
    assert.equal(overview.health.find((entry) => entry.id === 'log')?.ok, false);
  } finally {
    await cleanup(dir);
  }
});
