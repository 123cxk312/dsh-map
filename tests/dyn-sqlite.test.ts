import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DynActor, DynState, HashString } from '../src/core/hash/types.ts';
import {
  archiveSqliteDynState,
  createDynRepository,
  exportDynToJson,
  listSqliteDynConflicts,
  loadDynState,
  migrateDynToSqlite,
  resolveDynBackend,
  writeJsonDynState,
} from '../src/index.ts';
import { MapStore } from '../src/map/store.ts';
import type { DynUpdate } from '../src/map/dyn-facts.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

const ID = 'dyn_sqlite';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'src', 'cli', 'mapforge.ts');

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', cli, ...args], {
      cwd: root,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function actor(id: string, pos: [number, number], kind: DynActor['kind'] = 'npc'): DynActor {
  return { id, kind, pos };
}

async function seeded(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: ID });
  const saved = await store.save(result.base, result);
  const state: DynState = {
    schema: 'dsh-map/dyn/2',
    map_id: ID,
    base_hash: saved.hash as HashString,
    rev: 1,
    actors: [actor('Z', [2, 2]), actor('A', [1, 1], 'player')],
    changes: [{ op: 'seed' }],
  };
  await writeJsonDynState(store, ID, state, {});
  return { dir, store };
}

function update(
  id: string,
  pos: [number, number],
  expected_version: number,
): DynUpdate {
  return {
    op: 'update',
    id,
    actor: actor(id, pos, id === 'A' ? 'player' : 'npc'),
    expected_version,
  };
}

function isConflict(error: unknown): boolean {
  return error instanceof Error && (error as { code?: string }).code === 'ERR_DYN_CONFLICT';
}

/**
 * Checkpoint the WAL and close, leaving the database in WAL mode with no sidecars.
 *
 * The mode matters: in DELETE-journal mode neither a read-write nor a read-only
 * open creates `-wal`/`-shm`, so the sidecar test would pass either way and prove
 * nothing. Keeping `journal_mode = WAL` (which is how the store actually writes)
 * makes the difference visible: a read-write open recreates the sidecars, a
 * read-only one does not.
 */
async function checkpointToWal(dbPath: string): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA journal_mode = WAL');
  } finally {
    db.close();
  }
}

test('a read-only DYN load leaves no sidecar files', async () => {
  // A WAL database opened read-write creates `-wal`/`-shm` even for a plain read.
  // That turns a query against a read-only mount into a failure, and leaves files
  // in a directory the caller was told would not change.
  //
  // The migration's own write leaves `-wal`/`-shm` behind, so they must be
  // checkpointed away first — otherwise the read inherits existing sidecars and
  // the test cannot tell whether the read created any.
  const { dir, store } = await seeded();
  try {
    await migrateDynToSqlite(store, ID);
    const dynDir = join(dir, ID, 'dyn');
    const dbPath = join(dynDir, 'dyn.sqlite');
    await checkpointToWal(dbPath);

    const before = (await readdir(dynDir)).sort();
    assert.equal(
      before.some((name) => name.endsWith('-wal') || name.endsWith('-shm')),
      false,
      `sidecars must be gone before the read under test: ${before.join(',')}`,
    );

    const loaded = await loadDynState(store, ID);
    assert.ok(loaded, 'the read must succeed');

    const after = (await readdir(dynDir)).sort();
    assert.deepEqual(after, before, 'a read must not create WAL sidecars');
  } finally {
    await cleanup(dir);
  }
});

test('a write still commits after a read-only open', async () => {
  // `readOnly` must apply to the read path only; the writer must still be able to
  // open, migrate, and commit.
  const { dir, store } = await seeded();
  try {
    await migrateDynToSqlite(store, ID);
    const repository = await createDynRepository(store, ID);
    const written = await repository.apply([update('A', [7, 7], 1)]);
    assert.equal(written.rev, 2);
    const reread = await loadDynState(store, ID);
    assert.equal(reread?.state.rev, 2);
  } finally {
    await cleanup(dir);
  }
});

test('SQLite migration preserves rev, actor order and dyn_hash', async () => {
  const { dir, store } = await seeded();
  try {
    assert.equal(await resolveDynBackend(store, ID), 'json');
    const jsonRepository = await createDynRepository(store, ID);
    assert.equal(jsonRepository.backend, 'json');
    const json = await jsonRepository.load();
    assert.ok(json);

    const report = await migrateDynToSqlite(store, ID);
    assert.equal(report.from, 'json');
    assert.equal(report.to, 'sqlite');
    assert.equal(report.rev, 1);
    assert.equal(report.actors, 2);
    assert.equal(report.dyn_hash, json.state.dyn_hash);
    assert.equal(await resolveDynBackend(store, ID), 'sqlite');

    const sqlite = await loadDynState(store, ID);
    assert.ok(sqlite);
    assert.deepEqual(
      sqlite.state.actors.map((item) => item.id),
      ['Z', 'A'],
    );
    assert.equal(sqlite.state.dyn_hash, json.state.dyn_hash);

    const repository = await createDynRepository(store, ID);
    assert.equal(repository.backend, 'sqlite');
  } finally {
    await cleanup(dir);
  }
});

test('SQLite transactions are atomic, optimistic and idempotent', async () => {
  const { dir, store } = await seeded();
  try {
    await migrateDynToSqlite(store, ID);
    const repository = await createDynRepository(store, ID);

    const first = await repository.apply(
      [update('Z', [3, 3], 1), update('A', [4, 4], 1)],
      { expected_rev: 1, now: 1000 },
    );
    assert.equal(first.rev, 2);
    assert.equal(first.actors.find((item) => item.id === 'Z')?.version, 2);
    assert.equal(first.actors.find((item) => item.id === 'A')?.version, 2);

    await assert.rejects(
      () =>
        repository.apply(
          [update('Z', [5, 5], 2), update('A', [6, 6], 1)],
          { expected_rev: 2, now: 1001 },
        ),
      isConflict,
    );
    const afterConflict = await repository.load();
    assert.ok(afterConflict);
    assert.equal(afterConflict.state.rev, 2);
    assert.deepEqual(afterConflict.state.actors.find((item) => item.id === 'Z')?.pos, [3, 3]);
    assert.deepEqual(afterConflict.state.actors.find((item) => item.id === 'A')?.pos, [4, 4]);

    const conflicts = await listSqliteDynConflicts(store, ID);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.actor_id, 'A');
    assert.equal(conflicts[0]?.operation, 'update');
    assert.equal(conflicts[0]?.expected_rev, 2);
    assert.equal(conflicts[0]?.expected_version, 2);

    const key = 'trade-1';
    const applied = await repository.apply(
      [update('Z', [7, 7], 2)],
      { expected_rev: 2, now: 1002, idempotency_key: key },
    );
    const replayed = await repository.apply(
      [update('Z', [7, 7], 2)],
      { expected_rev: 2, now: 9999, idempotency_key: key },
    );
    assert.equal(replayed.rev, applied.rev);
    assert.equal(replayed.dyn_hash, applied.dyn_hash);

    await assert.rejects(
      () =>
        repository.apply(
          [update('Z', [8, 8], 2)],
          { expected_rev: 3, now: 1003, idempotency_key: key },
        ),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'ERR_DYN_IDEMPOTENCY_MISMATCH',
    );
  } finally {
    await cleanup(dir);
  }
});

test('single-process concurrent writes use optimistic versions', async () => {
  const { dir, store } = await seeded();
  try {
    await migrateDynToSqlite(store, ID);
    const repository = await createDynRepository(store, ID);

    const results = await Promise.allSettled([
      repository.apply([update('Z', [3, 3], 1)], { now: 2000 }),
      repository.apply([update('Z', [4, 4], 1)], { now: 2001 }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(
      rejected[0]?.status === 'rejected' && isConflict(rejected[0].reason),
    );
    const after = await repository.load();
    assert.ok(after);
    assert.equal(after.state.rev, 2);
    assert.equal(after.state.actors.find((item) => item.id === 'Z')?.version, 2);
  } finally {
    await cleanup(dir);
  }
});

test('SQLite cross-process writes produce exactly one winner', async () => {
  const { dir, store } = await seeded();
  try {
    await migrateDynToSqlite(store, ID);
    const base = ['dyn', 'move', ID, 'Z', '3,3'];
    const options = ['--expected-version', '1', '--expected-rev', '1', '--out', dir];
    const [first, second] = await Promise.all([
      runCli([...base, ...options]),
      runCli([...base, ...options]),
    ]);
    const codes = [first.code, second.code].sort();
    assert.deepEqual(codes, [0, 1]);
    const loser = first.code === 0 ? second : first;
    assert.match(loser.stderr, /ERR_DYN_CONFLICT/);

    const repository = await createDynRepository(store, ID);
    const after = await repository.load();
    assert.ok(after);
    assert.equal(after.state.rev, 2);
    assert.equal(after.state.actors.find((item) => item.id === 'Z')?.version, 2);
  } finally {
    await cleanup(dir);
  }
});

test('SQLite archive snapshots state and can clear the active match', async () => {
  const { dir, store } = await seeded();
  try {
    await migrateDynToSqlite(store, ID);
    const repository = await createDynRepository(store, ID);
    const updated = await repository.apply([update('Z', [3, 3], 1)], { now: 4000 });

    const snapshot = await archiveSqliteDynState(store, ID, { reason: 'match end' });
    assert.equal(snapshot.rev, updated.rev);
    assert.equal(snapshot.actors, 2);
    assert.equal(snapshot.cleared, false);
    assert.equal(snapshot.dyn_hash, updated.dyn_hash);
    assert.ok(await repository.load());

    const cleared = await archiveSqliteDynState(store, ID, {
      clear: true,
      reason: 'match end',
    });
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.archive_id > snapshot.archive_id, true);
    assert.equal(await repository.load(), undefined);
  } finally {
    await cleanup(dir);
  }
});

test('dyn export switches back to JSON without changing dyn_hash', async () => {
  const { dir, store } = await seeded();
  try {
    await migrateDynToSqlite(store, ID);
    const repository = await createDynRepository(store, ID);
    const before = await repository.apply([update('A', [5, 5], 1)], { now: 3000 });
    const report = await exportDynToJson(store, ID);
    assert.equal(report.from, 'sqlite');
    assert.equal(report.to, 'json');
    assert.equal(report.dyn_hash, before.dyn_hash);
    assert.equal(await resolveDynBackend(store, ID), 'json');

    const json = await loadDynState(store, ID);
    assert.ok(json);
    assert.equal(json.state.dyn_hash, before.dyn_hash);
    assert.deepEqual(
      json.state.actors.map((item) => item.id),
      ['Z', 'A'],
    );
  } finally {
    await cleanup(dir);
  }
});
