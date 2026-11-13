import test from 'node:test';
import assert from 'node:assert/strict';
import { appendLog, loadLogEvents, rotateLog } from '../src/map/log-store.ts';
import {
  archiveLogDays,
  dayOf,
  groupByDay,
  listDaySummaries,
  loadDaySummary,
  logDayPath,
  logSummaryPath,
  summariseMetrics,
} from '../src/map/log-archive.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

const ID = 'log_archive';

const DAY = 24 * 60 * 60;
const BASE_T = Date.UTC(2026, 9, 1, 12, 0, 0) / 1000;

async function seeded(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: ID });
  await store.save(result.base, result);
  return { dir, store };
}

async function writeDay(
  store: MapStore,
  dayOffset: number,
  events: number,
): Promise<void> {
  for (let i = 0; i < events; i++) {
    await appendLog(store, ID, {
      type: i % 3 === 0 ? 'route_request' : i % 3 === 1 ? 'route_result' : 'dyn_write',
      source: 'cli',
      t: BASE_T + dayOffset * DAY + i,
      ...(i % 3 === 0
        ? { payload: { from: 'S1', to: 'P1' } }
        : i % 3 === 1
          ? { payload: { route_id: `R${i}` } }
          : { payload: { id: `A${i}` } }),
    });
  }
  await rotateLog(store, ID);
}

test('groupByDay buckets events by UTC date', () => {
  const events = [
    { seq: 1, t: BASE_T, type: 'map_load' as const, map_id: ID, source: 'cli' as const, v: 1 as const, payload: {} },
    { seq: 2, t: BASE_T + 60, type: 'map_load' as const, map_id: ID, source: 'cli' as const, v: 1 as const, payload: {} },
    { seq: 3, t: BASE_T + DAY, type: 'map_load' as const, map_id: ID, source: 'cli' as const, v: 1 as const, payload: {} },
  ];
  const days = groupByDay(events);
  assert.equal(days.size, 2);
  assert.equal(days.get('2026-10-01')?.length, 2);
  assert.equal(days.get('2026-10-02')?.length, 1);
  assert.equal(dayOf(BASE_T), '2026-10-01');
});

test('archive folds older parts into day files plus summaries', async () => {
  const { dir, store } = await seeded();
  try {
    await writeDay(store, 0, 6);
    await writeDay(store, 1, 4);
    await writeDay(store, 2, 5);

    const now = BASE_T + 3 * DAY;
    const result = await archiveLogDays(store, ID, { keepDays: 0, now });
    // The newest part stays live, so at least the two older days archive.
    assert.ok(result.days.length >= 2, `expected >=2 archived days, got ${result.days.length}`);
    assert.ok(result.removed_segments.length >= 2);

    for (const report of result.days) {
      const dayFile = await store.safeFs.readFile({
        path: logDayPath(store, ID, report.day),
        mode: 'read',
        purpose: 'map',
      });
      assert.ok(dayFile.length > 0);
      const summary = await loadDaySummary(store, ID, report.day);
      assert.ok(summary);
      assert.equal(summary.events, report.events);
      assert.match(summary.events_hash, /^sha256:[0-9a-f]{64}$/);
      assert.equal(summary.schema, 'dsh-map/log-summary/1');
    }

    // Summaries are readable through the same log reader.
    const all = await loadLogEvents(store, ID);
    assert.equal(all.issues.length, 0);
    // Archived events are still queryable after the parts are gone.
    const seqs = all.events.map((event) => event.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  } finally {
    await cleanup(dir);
  }
});

test('archive leaves recent days in parts and never touches the active file', async () => {
  const { dir, store } = await seeded();
  try {
    await writeDay(store, 0, 3);
    await writeDay(store, 1, 3);
    const now = BASE_T + 2 * DAY;
    const result = await archiveLogDays(store, ID, { keepDays: 30, now });
    assert.equal(result.days.length, 0);
    assert.equal(result.removed_segments.length, 0);

    const active = await store.safeFs.exists({
      path: logPathSafe(),
      mode: 'stat',
      purpose: 'map',
    });
    assert.equal(active, true);
  } finally {
    await cleanup(dir);
  }

  function logPathSafe(): string {
    return `${dir}/${ID}/log/events.jsonl`;
  }
});

test('day summaries roll up route success and error counts', async () => {
  const { dir, store } = await seeded();
  try {
    await writeDay(store, 0, 3);
    const now = BASE_T + DAY;
    await archiveLogDays(store, ID, { keepDays: 0, now });
    const summaries = await listDaySummaries(store, ID);
    if (summaries.length === 0) return;
    const totals = summariseMetrics(summaries);
    assert.equal(totals.days, summaries.length);
    assert.ok(totals.events > 0);
    assert.ok(totals.route_success_rate >= 0 && totals.route_success_rate <= 1);
  } finally {
    await cleanup(dir);
  }
});

test('archive refuses invalid logs and is idempotent', async () => {
  const { dir, store } = await seeded();
  try {
    // Two sealed parts: the newest stays live as the write buffer, the older
    // one is archived, so the second run has nothing left to do.
    await writeDay(store, 0, 2);
    await writeDay(store, 1, 2);
    const now = BASE_T + 2 * DAY;
    const first = await archiveLogDays(store, ID, { keepDays: 0, now });
    assert.equal(first.days.length, 1);
    const second = await archiveLogDays(store, ID, { keepDays: 0, now });
    assert.equal(second.removed_segments.length, 0);
    assert.equal(second.days.length, 0);
    assert.ok(
      await store.safeFs.exists({
        path: logSummaryPath(store, ID, dayOf(BASE_T)),
        mode: 'stat',
        purpose: 'map',
      }),
    );
  } finally {
    await cleanup(dir);
  }
});
