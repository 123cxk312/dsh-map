import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  appendTokenRecord,
  estimateTokens,
  summarizeTokens,
  tokenLogPath,
  tokenRecord,
} from '../src/map/token-observer.ts';
import { withTokenAccounting, flushTokenAccounting } from '../src/tool/token-accounting.ts';
import { enqueueAppend } from '../src/map/append-queue.ts';
import type { ToolDefinition, ToolExec } from '../src/tool/definitions.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

/**
 * Token accounting is a recorder.
 *
 * The design document says token and cache numbers are observed and never gate
 * anything, so these tests assert two things at once: the numbers are stable and
 * documented, and accounting can never change or fail an answer.
 */

test('the estimator is monotonic and documented', () => {
  assert.equal(estimateTokens(''), 0);
  const short = estimateTokens('abcd');
  const long = estimateTokens('abcdabcdabcdabcd');
  assert.ok(long > short, 'a longer answer must never score lower');
  // Four English characters are one token by the documented ratio.
  assert.equal(estimateTokens('abcd'), 1);
  // CJK is counted per character: it carries far more meaning per glyph.
  assert.equal(estimateTokens('地图'), 2);
  assert.equal(estimateTokens('地图abcd'), 3);
});

test('a record carries both the estimate and the raw length', () => {
  const record = tokenRecord({
    surface: 'map',
    op: 'card',
    text: 'x'.repeat(40),
    ms: 12.345,
    map: 'demo',
    cache: 'hit',
    algorithm: 'hpa',
    now: 1000,
  });
  assert.deepEqual(record, {
    at: 1000,
    surface: 'map',
    op: 'card',
    map: 'demo',
    cache: 'hit',
    algorithm: 'hpa',
    chars: 40,
    tokens: 10,
    ms: 12.345,
  });
});

test('the summary aggregates by surface and cache state', () => {
  const records = [
    tokenRecord({ surface: 'map', op: 'card', text: 'a'.repeat(8), ms: 1, cache: 'hit', now: 1 }),
    tokenRecord({ surface: 'nav', op: 'route', text: 'a'.repeat(16), ms: 2, cache: 'miss', now: 2 }),
  ];
  const summary = summarizeTokens(records);
  assert.equal(summary.records, 2);
  assert.equal(summary.tokens, 2 + 4);
  assert.equal(summary.chars, 24);
  assert.equal(summary.meanTokens, 3);
  assert.equal(summary.maxTokens, 4);
  assert.deepEqual(summary.bySurface, { map: 1, nav: 1 });
  assert.equal(summary.cacheHits, 1);
  assert.equal(summary.cacheMisses, 1);
});

test('an empty summary is zero rather than NaN', () => {
  const summary = summarizeTokens([]);
  assert.equal(summary.records, 0);
  assert.equal(summary.meanTokens, 0);
  assert.equal(summary.maxTokens, 0);
});

test('an unknown map id is refused before any directory is created', async () => {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 4, height: 4, id: 'known_map' });
  await store.save(result.base, result);
  try {
    // A typo used to create `<typo>/log/tokens.jsonl`, which left `list` degraded
    // forever because the directory existed with no base.json.
    const outcome = await appendTokenRecord(store, 'typoo_map', {
      at: 1,
      surface: 'map',
      op: 'status',
      chars: 4,
      tokens: 1,
      ms: 0.5,
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok === false ? outcome.reason : '', /unknown map/);
    await assert.rejects(
      () => readFile(join(dir, 'typoo_map', 'log', 'tokens.jsonl'), 'utf8'),
      /ENOENT/,
      'a mistyped id must not leave a directory behind',
    );

    const listed = await store.listWithStatus();
    assert.equal(listed.degraded, false, 'the store must stay healthy after a typo');
    assert.deepEqual(listed.maps.map((map) => map.id), ['known_map']);
  } finally {
    await cleanup(dir);
  }
});

test('a package store refuses token records and stays untouched', async () => {
  const base = await tempDir();
  const root = join(base, 'node_modules', 'mapforge', 'maps');
  await mkdir(root, { recursive: true });
  const store = new MapStore(root);
  try {
    const before = readdirSync(root).length;
    const outcome = await appendTokenRecord(store, 'rpg_dungeon_2', {
      at: 1,
      surface: 'map',
      op: 'status',
      chars: 4,
      tokens: 1,
      ms: 0.5,
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok === false ? outcome.reason : '', /package store is read-only/);
    assert.equal(existsSync(join(root, '.audit')), false);
    assert.equal(existsSync(join(root, 'rpg_dungeon_2', 'log', 'tokens.jsonl')), false);
    assert.equal(readdirSync(root).length, before, 'a package store must not gain files');
  } finally {
    await cleanup(base);
  }
});

test('a record appends as one JSON line under the map', async () => {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 4, height: 4, id: 'tok_map' });
  await store.save(result.base, result);
  try {
    const outcome = await appendTokenRecord(store, 'tok_map', {
      at: 1,
      surface: 'map',
      op: 'status',
      chars: 4,
      tokens: 1,
      ms: 0.5,
    });
    assert.deepEqual(outcome, { ok: true });

    const path = join(dir, tokenLogPath('tok_map'));
    const text = await readFile(path, 'utf8');
    assert.equal(text.split('\n').filter((line) => line.length > 0).length, 1);
    assert.equal(JSON.parse(text.trim()).op, 'status');

    // Append-only: a second record must not truncate the first.
    await appendTokenRecord(store, 'tok_map', {
      at: 2,
      surface: 'nav',
      op: 'route',
      chars: 8,
      tokens: 2,
      ms: 1,
    });
    const after = await readFile(path, 'utf8');
    assert.equal(after.split('\n').filter((line) => line.length > 0).length, 2);
  } finally {
    await cleanup(dir);
  }
});

test('concurrent appends are serialized per map', async () => {
  // A torn JSONL line would make the whole file unreadable, so appends to one
  // destination must not overlap. Use a fake SafeFs that records overlap instead
  // of relying on the OS to make a small append atomic.
  let active = 0;
  let maxActive = 0;
  const lines: string[] = [];
  const fakeFs = {
    // The observer now refuses an unknown map before mkdir; this test is about
    // append ordering, so report the map as present.
    exists: async () => true,
    mkdir: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
    appendFile: async (_request: unknown, data: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      lines.push(data);
      active -= 1;
    },
  } as unknown as import('../src/security/safe-fs.ts').SafeFs;
  const target = { safeFs: fakeFs, dirFor: () => 'fake', root: 'fake-root' };

  const outcomes = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      appendTokenRecord(target, 'fake', {
        at: index,
        surface: index % 2 === 0 ? 'map' : 'nav',
        op: `op${index}`,
        chars: index,
        tokens: index,
        ms: 0,
      }),
    ),
  );

  assert.ok(outcomes.every((outcome) => outcome.ok));
  assert.equal(maxActive, 1, 'two appends overlapped');
  assert.equal(lines.length, 12);
  assert.equal(
    new Set(lines.map((line) => (JSON.parse(line) as { op: string }).op)).size,
    12,
  );
});

test('the append queue runs one task at a time and survives failures', async () => {
  let active = 0;
  let maxActive = 0;
  const run = async (value: number): Promise<number> => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active -= 1;
    return value;
  };

  const results = await Promise.all([
    enqueueAppend('queue-test', () => run(1)),
    enqueueAppend('queue-test', () => run(2)),
    enqueueAppend('queue-test', () => run(3)),
  ]);
  assert.deepEqual(results, [1, 2, 3]);
  assert.equal(maxActive, 1, 'tasks from one key overlapped');

  await assert.rejects(
    () =>
      enqueueAppend('queue-test', async () => {
        throw new Error('boom');
      }),
    /boom/,
  );
  // A rejected task must release the chain, not wedge it.
  assert.equal(await enqueueAppend('queue-test', async () => 4), 4);
});

test('accounting never changes or fails the answer', async () => {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 4, height: 4, id: 'ok_map' });
  await store.save(result.base, result);
  try {
    const definition: ToolDefinition = {
      name: 'map',
      description: '',
      parameters: {},
      output: { text: { type: 'string' } } as never,
      async execute(args: unknown): Promise<unknown> {
        return { text: 'hello answer', meta: { op: 'status', map_id: 'ok_map' } };
      },
    };
    const wrapped = withTokenAccounting(definition, store, 'map');
    const answer = await wrapped.execute({ op: 'status' }, {} as ToolExec);
    // Byte-for-byte identical to the unwrapped tool.
    assert.deepEqual(answer, {
      text: 'hello answer',
      meta: { op: 'status', map_id: 'ok_map' },
    });

    // Accounting is fire-and-forget now; wait for the pending write before reading the file.
    await flushTokenAccounting();
    const lines = (await readFile(join(dir, tokenLogPath('ok_map')), 'utf8'))
      .split('\n')
      .filter((line) => line.length > 0);
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]!);
    assert.equal(record.surface, 'map');
    assert.equal(record.op, 'status');
    assert.equal(record.map, 'ok_map');
    assert.equal(record.chars, 'hello answer'.length);
  } finally {
    await cleanup(dir);
  }
});

test('a failing answer is not accounted as a success', async () => {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 4, height: 4, id: 'fail_map' });
  await store.save(result.base, result);
  try {
    const definition: ToolDefinition = {
      name: 'nav',
      description: '',
      parameters: {},
      output: { text: { type: 'string' } } as never,
      async execute(): Promise<unknown> {
        throw new Error('NO_PATH');
      },
    };
    const wrapped = withTokenAccounting(definition, store, 'nav');
    await assert.rejects(() => wrapped.execute({ op: 'route' }, {} as ToolExec), /NO_PATH/);

    // The error must reach the caller unchanged; no record is written for it.
    await assert.rejects(
      () => readFile(join(dir, tokenLogPath('fail_map')), 'utf8'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('an unwritable log reports a reason instead of throwing', async () => {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 4, height: 4, id: 'ro_map' });
  await store.save(result.base, result);
  try {
    // A map id the store policy refuses is the realistic failure: it is not a
    // known map directory, so the write is denied at the policy layer. The
    // point is that the caller gets a reason, never an exception.
    const outcome = await appendTokenRecord(store, '../escape', {
      at: 1,
      surface: 'map',
      op: 'status',
      chars: 1,
      tokens: 1,
      ms: 0,
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.ok(outcome.reason.length > 0, 'the reason must be readable');
  } finally {
    await cleanup(dir);
  }
});

test('accounting does not block the answer on a slow append', async () => {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 4, height: 4, id: 'slow_map' });
  await store.save(result.base, result);
  try {
    const realAppend = store.safeFs.appendFile.bind(store.safeFs);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    store.safeFs.appendFile = async (request, data) => {
      await gate;
      return realAppend(request, data);
    };

    const definition: ToolDefinition = {
      name: 'map',
      description: '',
      parameters: {},
      output: { text: { type: 'string' } } as never,
      async execute(): Promise<unknown> {
        return { text: 'slow answer', meta: { op: 'status', map_id: 'slow_map' } };
      },
    };
    const wrapped = withTokenAccounting(definition, store, 'map');

    // The append is still gated, yet the answer must arrive. Waiting for it would time out here.
    const outcome = await Promise.race([
      wrapped.execute({ op: 'status' }, {} as ToolExec),
      new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 50)),
    ]);
    assert.notEqual(outcome, 'TIMEOUT', 'the answer must not wait for the append');

    release();
    await flushTokenAccounting();
    const lines = (await readFile(join(dir, tokenLogPath('slow_map')), 'utf8'))
      .split('\n')
      .filter((line) => line.length > 0);
    assert.equal(lines.length, 1, 'the deferred record still lands');
  } finally {
    await cleanup(dir);
  }
});
