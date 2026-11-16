import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { archiveLogDays } from '../src/map/log-archive.ts';
import { repairLog } from '../src/map/log-repair.ts';
import {
  appendLog,
  compressLog,
  listLogSegments,
  loadLogEvents,
  logPartsDir,
  rotateLog,
} from '../src/map/log-store.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

/**
 * The log has to survive its own crashes.
 *
 * Rotation writes a part and then truncates the active file; compression writes a
 * compressed part and then removes the source; archiving writes a day file and then
 * removes the parts. Each pair has a window where a crash leaves both halves on disk,
 * and each window used to produce a permanent problem: duplicate sequence numbers (so
 * the log stops loading), two copies of a part (so events read twice), or a day file
 * overwritten with less history than it had.
 */

const ID = 'log_heal';

async function seeded(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: ID });
  await store.save(result.base, result);
  return { dir, store };
}

function event(seq: number, t = 1000 + seq): string {
  return `${JSON.stringify({
    schema: 'dsh-map/log/1',
    seq,
    t,
    type: 'map_load',
    map_id: ID,
    source: 'cli',
    v: 1,
    payload: { version: 1, hash: 'sha256:x' },
  })}\n`;
}

test('rotate after a crash between part and truncation does not duplicate seq', async () => {
  const { dir, store } = await seeded();
  try {
    await appendLog(store, ID, { type: 'map_load', source: 'cli', t: 1, payload: { version: 1, hash: 'sha256:x' } });
    await rotateLog(store, ID);

    // Simulate the crash window precisely: the part holds the event, and the active
    // file still holds that same event because the truncation never ran. Concatenating
    // the part into the active file would double-count — the crash copies bytes, it
    // does not append an already-written part to itself.
    const parts = await listLogSegments(store, ID);
    const part = parts.find((segment) => segment.kind === 'part')!;
    const partText = await readFile(part.path, 'utf8');
    const activePath = join(dir, ID, 'log', 'events.jsonl');
    await writeFile(activePath, partText);

    // The next rotation must finish the interrupted one rather than writing the same
    // events again under a new index. Once repaired there is nothing left to rotate,
    // so the call reports `rotated: false` — which is the honest answer, not a failure.
    const report = await rotateLog(store, ID);
    assert.equal(report.rotated, false, 'an interrupted rotation leaves nothing to rotate');
    const after = await listLogSegments(store, ID);
    assert.equal(
      after.filter((segment) => segment.kind === 'part').length,
      1,
      'a completed rotation must not add a second part',
    );

    const bundle = await loadLogEvents(store, ID);
    assert.deepEqual(bundle.issues, [], 'the log must stay loadable');
    assert.equal(bundle.events.length, 1);
  } finally {
    await cleanup(dir);
  }
});

test('compress after a crash keeps one copy of each part', async () => {
  const { dir, store } = await seeded();
  try {
    await appendLog(store, ID, { type: 'map_load', source: 'cli', t: 1, payload: { version: 1, hash: 'sha256:x' } });
    await rotateLog(store, ID);

    // Keep a raw copy of the part under its original name, then compress. The copy
    // stands in for the crash state: compressed file present *and* source present.
    const part = (await listLogSegments(store, ID)).find((segment) => segment.kind === 'part')!;
    const originalName = part.name;
    const originalBytes = await readFile(part.path);
    const first = await compressLog(store, ID, { keep: 0 });
    assert.equal(first.compressed.length, 1);

    // Restore the source, as if the removal had not happened.
    await writeFile(join(logPartsDir(store, ID), originalName), originalBytes);

    const second = await compressLog(store, ID, { keep: 0 });
    // Re-running must finish the interrupted compression, not produce a second copy.
    assert.equal(second.compressed.length, 1);
    const segments = await listLogSegments(store, ID);
    const partFiles = segments.filter((segment) => segment.kind === 'part');
    assert.equal(partFiles.length, 1, `parts: ${partFiles.map((item) => item.name).join(',')}`);

    const bundle = await loadLogEvents(store, ID);
    assert.deepEqual(bundle.issues, []);
    assert.equal(bundle.events.length, 1, 'events must not be read twice');
  } finally {
    await cleanup(dir);
  }
});

test('compress refuses a target that does not match its source', async () => {
  // The idempotency check is only safe when the existing target really holds this
  // part. A target with different content means two different parts were given the
  // same name — overwriting it would silently lose one of them.
  const { dir, store } = await seeded();
  try {
    await appendLog(store, ID, { type: 'map_load', source: 'cli', t: 1, payload: { version: 1, hash: 'sha256:x' } });
    await rotateLog(store, ID);
    const part = (await listLogSegments(store, ID)).find((segment) => segment.kind === 'part')!;
    const partsDir = logPartsDir(store, ID);

    // A compressed target that decodes to something else.
    const codec = (await import('../src/map/log-store.ts')).logCompressionCodec();
    const name = `${part.name}.${codec === 'zstd' ? 'zst' : 'gz'}`;
    const { encodeSegment } = await import('../src/map/log-store.ts');
    const other = Buffer.from(
      `${JSON.stringify({
        schema: 'dsh-map/log/1',
        seq: 99,
        t: 99,
        type: 'map_unload',
        map_id: ID,
        source: 'cli',
        v: 1,
      })}\n`,
    );
    await writeFile(join(partsDir, name), encodeSegment(other, codec));

    await assert.rejects(
      () => compressLog(store, ID, { keep: 0 }),
      /does not match its source/,
    );
    // The source is untouched, so nothing was lost.
    const stillThere = await readFile(part.path);
    assert.ok(stillThere.length > 0);
  } finally {
    await cleanup(dir);
  }
});

test('archiving the same day twice merges instead of replacing', async () => {
  const { dir, store } = await seeded();
  try {
    // Two rounds of events, each archived separately. Writing the day file
    // unconditionally kept only the second round, so the day's history shrank.
    await appendLog(store, ID, { type: 'map_load', source: 'cli', t: 1, payload: { version: 1, hash: 'sha256:a' } });
    await rotateLog(store, ID);
    await archiveLogDays(store, ID, { keepDays: 0, keepParts: 0, now: 2000 });

    await appendLog(store, ID, { type: 'map_unload', source: 'cli', t: 2 });
    await rotateLog(store, ID);
    await archiveLogDays(store, ID, { keepDays: 0, keepParts: 0, now: 2000 });

    const bundle = await loadLogEvents(store, ID);
    assert.deepEqual(bundle.issues, []);
    // Both events must be in the day file, ordered by seq.
    const dayEvents = bundle.events.filter((item) => item.type === 'map_load' || item.type === 'map_unload');
    assert.equal(dayEvents.length, 2, `found ${dayEvents.length} events in the archive`);
    assert.deepEqual(
      dayEvents.map((item) => item.seq),
      [1, 2],
    );
  } finally {
    await cleanup(dir);
  }
});

test('repair is a dry run by default', async () => {
  const { dir, store } = await seeded();
  try {
    // Build a log with a duplicate seq by hand: the crash shape, without needing to
    // interrupt a write.
    const logDir = join(dir, ID, 'log');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(logDir, 'parts'), { recursive: true });
    await writeFile(join(logDir, 'events.jsonl'), '');
    await writeFile(join(logDir, 'parts', 'part-000001.jsonl'), event(1) + event(2) + event(1));

    const report = await repairLog(store, ID);
    assert.equal(report.dry_run, true);
    assert.ok(report.issues.some((issue) => issue.kind === 'duplicate-seq' && issue.seq === 1));
    assert.equal(report.events_before, 3);
    assert.equal(report.events_after, 2);
    assert.deepEqual(report.rewritten, [], 'a dry run must not write');

    // The file is untouched.
    const raw = await readFile(join(logDir, 'parts', 'part-000001.jsonl'), 'utf8');
    assert.equal(raw.split('\n').filter((line) => line.length > 0).length, 3);
  } finally {
    await cleanup(dir);
  }
});

test('repair removes duplicate seq and leaves a loadable log', async () => {
  const { dir, store } = await seeded();
  try {
    const logDir = join(dir, ID, 'log');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(logDir, 'parts'), { recursive: true });
    await writeFile(join(logDir, 'events.jsonl'), '');
    await writeFile(join(logDir, 'parts', 'part-000001.jsonl'), event(1) + event(2) + event(1));

    const before = await loadLogEvents(store, ID);
    assert.ok(before.issues.length > 0, 'the duplicate must break the log first');

    const report = await repairLog(store, ID, { dryRun: false });
    assert.equal(report.dry_run, false);
    assert.equal(report.events_after, 2);
    assert.ok(report.rewritten.length === 1);

    const after = await loadLogEvents(store, ID);
    assert.deepEqual(after.issues, [], 'repair must leave a valid log');
    assert.deepEqual(
      after.events.map((item) => item.seq),
      [1, 2],
    );
  } finally {
    await cleanup(dir);
  }
});

test('repair reports gaps without inventing events', async () => {
  const { dir, store } = await seeded();
  try {
    const logDir = join(dir, ID, 'log');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(logDir, 'parts'), { recursive: true });
    await writeFile(join(logDir, 'events.jsonl'), '');
    // seq 2 is missing: a pruned part, or a lost write.
    await writeFile(join(logDir, 'parts', 'part-000001.jsonl'), event(1) + event(3));

    const report = await repairLog(store, ID);
    const gap = report.issues.find((issue) => issue.kind === 'gap');
    assert.ok(gap !== undefined, JSON.stringify(report.issues));
    assert.equal(gap.seq, 2);
    // Nothing is written: a gap is not a defect repair can fix, and inventing an
    // event would be worse than the gap.
    assert.equal(report.events_after, 2);
  } finally {
    await cleanup(dir);
  }
});

test('repair refuses to guess which of two conflicting events is right', async () => {
  const { dir, store } = await seeded();
  try {
    const logDir = join(dir, ID, 'log');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(logDir, 'parts'), { recursive: true });
    await writeFile(join(logDir, 'events.jsonl'), '');
    // Same seq, different payloads: only a human can say which happened.
    const conflicting = `${JSON.stringify({
      schema: 'dsh-map/log/1',
      seq: 1,
      t: 1,
      type: 'map_unload',
      map_id: ID,
      source: 'cli',
      v: 1,
    })}\n`;
    await writeFile(join(logDir, 'parts', 'part-000001.jsonl'), event(1) + conflicting);

    await assert.rejects(
      () => repairLog(store, ID, { dryRun: false }),
      /overlapping seqs with different payloads/,
    );
    // The original is untouched.
    const raw = await readFile(join(logDir, 'parts', 'part-000001.jsonl'), 'utf8');
    assert.ok(raw.includes('map_unload'));
  } finally {
    await cleanup(dir);
  }
});
