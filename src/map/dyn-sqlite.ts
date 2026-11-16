import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../core/hash/canonical.ts';
import type { DynActor, DynState, HashString } from '../core/hash/types.ts';
import {
  applyDynUpdates,
  dynFactIssues,
  type ApplyDynOptions,
  type DynUpdate,
} from './dyn-facts.ts';
import { appendLog } from './log-store.ts';
import {
  DYN_BACKEND_FILE,
  DYN_SCHEMA,
  DYN_SCHEMA_V1,
  DynError,
  computeDynHash,
  dynBackendPath,
  dynDir,
  dynSqlitePath,
  loadDynAssets,
  loadJsonDynState,
  logDynConflict,
  resolveDynBackend,
  writeDynAssets,
  writeJsonDynState,
  type DynBundle,
} from './dyn-store.ts';
import type { MapStore } from './store.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dyn_meta (
  map_id TEXT PRIMARY KEY,
  schema TEXT NOT NULL,
  base_hash TEXT NOT NULL,
  rev INTEGER NOT NULL,
  tick INTEGER,
  changes_json TEXT NOT NULL,
  dyn_hash TEXT,
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS dyn_actor (
  map_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  ord INTEGER NOT NULL,
  kind TEXT NOT NULL,
  pos_x REAL NOT NULL,
  pos_y REAL NOT NULL,
  version INTEGER NOT NULL,
  state TEXT,
  conf REAL,
  ttl REAL,
  blocking INTEGER NOT NULL DEFAULT 0,
  actor_json TEXT NOT NULL,
  PRIMARY KEY (map_id, actor_id),
  FOREIGN KEY (map_id) REFERENCES dyn_meta(map_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS dyn_actor_order ON dyn_actor(map_id, ord);

CREATE TABLE IF NOT EXISTS dyn_idempotency (
  map_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at REAL NOT NULL,
  PRIMARY KEY (map_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS dyn_conflicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  map_id TEXT NOT NULL,
  actor_id TEXT,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  path TEXT,
  expected_rev INTEGER,
  expected_version INTEGER,
  operation TEXT,
  created_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS dyn_conflicts_map_time ON dyn_conflicts(map_id, created_at);

CREATE TABLE IF NOT EXISTS dyn_archive (
  archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
  map_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  base_hash TEXT NOT NULL,
  dyn_hash TEXT,
  actors INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  reason TEXT,
  archived_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS dyn_archive_map_time ON dyn_archive(map_id, archived_at);
`;

interface MetaRow {
  readonly schema: string;
  readonly base_hash: string;
  readonly rev: number;
  readonly tick: number | null;
  readonly changes_json: string;
  readonly dyn_hash: string | null;
}

interface ActorRow {
  readonly actor_json: string;
}

interface IdempotencyRow {
  readonly request_json: string;
  readonly result_json: string;
}

export interface DynConflictRecord {
  readonly id: number;
  readonly actor_id: string | null;
  readonly code: string;
  readonly message: string;
  readonly path: string | null;
  readonly expected_rev: number | null;
  readonly expected_version: number | null;
  readonly operation: string | null;
  readonly created_at: number;
}

export interface DynArchiveOptions {
  /** Remove the active actors/meta after taking the snapshot. */
  readonly clear?: boolean;
  readonly reason?: string;
}

export interface DynArchiveReport {
  readonly map_id: string;
  readonly archive_id: number;
  readonly rev: number;
  readonly actors: number;
  readonly dyn_hash: HashString | null;
  readonly cleared: boolean;
  readonly archived_at: number;
}

export interface DynStoreMigrationReport {
  readonly map_id: string;
  readonly from: 'json' | 'sqlite';
  readonly to: 'json' | 'sqlite';
  readonly rev: number;
  readonly actors: number;
  readonly dyn_hash: HashString | null;
  readonly backend_file: string;
}

const writeQueues = new Map<string, Promise<void>>();

function enqueue<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const task = previous.then(run, run);
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  writeQueues.set(key, tail);
  return task.finally(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  });
}

function configure(db: DatabaseSync, writable: boolean): void {
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  if (writable) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
  }
  // No `query_only` here on purpose. It was meant to stop a read from writing, but
  // measuring showed it does not: in WAL mode a read-only open still creates
  // `-wal`/`-shm` with `query_only` set. The guarantee comes from `immutable=1` in
  // `openRead`, and a pragma that does not buy the guarantee would only mislead the
  // next reader.
}

async function openRead(store: MapStore, id: string): Promise<DatabaseSync | undefined> {
  const path = dynSqlitePath(store, id);
  if (!(await store.safeFs.exists({ path, mode: 'stat', purpose: 'map' }))) return undefined;
  const resolved = await store.safeFs.resolve({ path, mode: 'read', purpose: 'map' });
  // Reading must not leave `-wal`/`-shm` behind. In WAL mode neither
  // `readOnly: true` nor `PRAGMA query_only` prevents SQLite from creating them —
  // measured: both still produce the sidecars. The only open that touches nothing
  // is `immutable=1`, which tells SQLite the file cannot change underneath it.
  //
  // Two-step, because the claim has to be true before it is made:
  //
  // 1. Try `immutable=1`. On a store whose DYN files are not being written while
  //    this process reads — the normal case, and the only case the read path
  //    supports, since `MapStore` is single-writer per map — no sidecar is
  //    created and no lock is taken.
  // 2. If SQLite refuses (a writer holds the database, or the file changed), fall
  //    back to a plain read-only open. A visible read beats an invisible failure;
  //    the sidecar is the lesser problem and the caller still gets the data.
  const immutable = openImmutable(resolved.realPath);
  const db = immutable ?? new DatabaseSync(resolved.realPath, { readOnly: true });
  configure(db, false);
  return db;
}

/** Open with `immutable=1`, or return undefined when SQLite will not allow it. */
function openImmutable(path: string): DatabaseSync | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(`file:${path.replace(/\\/g, '/')}?immutable=1`, {
      readOnly: true,
    });
    // Force a read so an unreadable/raced file fails here, inside the try.
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    return db;
  } catch {
    // A handle opened before the failure still holds the file; leaving it open
    // makes the caller's cleanup fail with EBUSY on Windows.
    try {
      db?.close();
    } catch {
      // Already unusable; nothing to release.
    }
    return undefined;
  }
}

async function openWrite(store: MapStore, id: string): Promise<DatabaseSync> {
  await store.safeFs.mkdir({ path: dynDir(store, id), mode: 'write', purpose: 'map' });
  const resolved = await store.safeFs.resolve({
    path: dynSqlitePath(store, id),
    mode: 'write',
    purpose: 'map',
  });
  const db = new DatabaseSync(resolved.realPath);
  configure(db, true);
  db.exec(SCHEMA_SQL);
  return db;
}

function begin(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
}

function commit(db: DatabaseSync): void {
  db.exec('COMMIT');
}

function rollback(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // The transaction may already have been rolled back by SQLite.
  }
}

function parseJson<T>(value: string, path: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new DynError('DYN_INVALID', `${path} is not valid JSON`);
  }
}

interface SqliteConflictContext {
  readonly expected_rev?: number;
  readonly expected_version?: number;
  readonly operation?: string;
}

/**
 * Persist a conflict row after the transaction has been rolled back.
 * The conflict itself must be reported even if this insert fails.
 */
function recordSqliteConflict(
  db: DatabaseSync,
  mapId: string,
  error: unknown,
  context: SqliteConflictContext = {},
): void {
  const code = (error as { code?: unknown }).code;
  if (code !== 'ERR_DYN_CONFLICT') return;
  const path =
    typeof (error as { path?: unknown }).path === 'string'
      ? (error as { path: string }).path
      : null;
  const captured = path === null ? undefined : /^dyn\.([^.]+)/.exec(path)?.[1];
  const actor = captured === undefined || captured === 'rev' ? null : captured;
  try {
    db.prepare(
      `INSERT INTO dyn_conflicts
        (map_id, actor_id, code, message, path, expected_rev, expected_version, operation, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      mapId,
      actor,
      'ERR_DYN_CONFLICT',
      error instanceof Error ? error.message : String(error),
      path,
      context.expected_rev ?? null,
      context.expected_version ?? null,
      context.operation ?? null,
      Date.now() / 1000,
    );
  } catch {
    // Reporting the conflict must not mask the original transaction error.
  }
}

function readState(db: DatabaseSync, mapId: string): DynState | undefined {
  const meta = db
    .prepare(
      'SELECT schema, base_hash, rev, tick, changes_json, dyn_hash FROM dyn_meta WHERE map_id = ?',
    )
    .get(mapId) as unknown as MetaRow | undefined;
  if (meta === undefined) return undefined;
  if (meta.schema !== DYN_SCHEMA && meta.schema !== DYN_SCHEMA_V1) {
    throw new DynError('DYN_INVALID', `dyn.sqlite schema must be ${DYN_SCHEMA} or ${DYN_SCHEMA_V1}`);
  }
  const rows = db
    .prepare('SELECT actor_json FROM dyn_actor WHERE map_id = ? ORDER BY ord ASC')
    .all(mapId) as unknown as ActorRow[];
  const actors = rows.map((row, index) =>
    parseJson<DynActor>(row.actor_json, `dyn.sqlite actors[${index}]`),
  );
  const changes = parseJson<unknown[]>(meta.changes_json, 'dyn.sqlite changes_json');
  if (!Array.isArray(changes)) {
    throw new DynError('DYN_INVALID', 'dyn.sqlite changes_json must be an array');
  }
  const state: DynState = {
    schema: meta.schema as DynState['schema'],
    map_id: mapId,
    base_hash: meta.base_hash as HashString,
    rev: Number(meta.rev),
    ...(meta.tick === null ? {} : { tick: Number(meta.tick) }),
    actors,
    changes,
    ...(meta.dyn_hash === null ? {} : { dyn_hash: meta.dyn_hash as HashString }),
  };
  const issues = dynFactIssues(state);
  if (issues.length > 0) {
    throw new DynError('DYN_INVALID', `${issues[0]!.path}: ${issues[0]!.message}`);
  }
  return state;
}

function writeState(db: DatabaseSync, state: DynState, now: number): void {
  db.prepare(
    `INSERT INTO dyn_meta
      (map_id, schema, base_hash, rev, tick, changes_json, dyn_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(map_id) DO UPDATE SET
       schema = excluded.schema,
       base_hash = excluded.base_hash,
       rev = excluded.rev,
       tick = excluded.tick,
       changes_json = excluded.changes_json,
       dyn_hash = excluded.dyn_hash,
       updated_at = excluded.updated_at`,
  ).run(
    state.map_id,
    state.schema,
    state.base_hash,
    state.rev,
    state.tick ?? null,
    JSON.stringify(state.changes),
    state.dyn_hash ?? null,
    now,
  );

  db.prepare('DELETE FROM dyn_actor WHERE map_id = ?').run(state.map_id);
  const insert = db.prepare(
    `INSERT INTO dyn_actor
      (map_id, actor_id, ord, kind, pos_x, pos_y, version, state, conf, ttl, blocking, actor_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  state.actors.forEach((actor, ord) => {
    insert.run(
      state.map_id,
      actor.id,
      ord,
      actor.kind,
      actor.pos[0],
      actor.pos[1],
      actor.version ?? 1,
      actor.state ?? 'current',
      actor.conf ?? null,
      actor.ttl ?? null,
      actor.blocking === true ? 1 : 0,
      JSON.stringify(actor),
    );
  });
}

function withHash(
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
): DynState {
  const withoutHash: DynState = {
    schema: state.schema,
    map_id: state.map_id,
    base_hash: state.base_hash,
    rev: state.rev,
    ...(state.tick === undefined ? {} : { tick: state.tick }),
    actors: state.actors,
    changes: state.changes,
  };
  return {
    ...withoutHash,
    dyn_hash: computeDynHash({ state: withoutHash, assets }),
  };
}

export async function loadSqliteDynState(
  store: MapStore,
  id: string,
): Promise<DynBundle | undefined> {
  const db = await openRead(store, id);
  if (db === undefined) return undefined;
  try {
    db.exec('BEGIN');
    const state = readState(db, id);
    db.exec('COMMIT');
    if (state === undefined) return undefined;
    const assets = await loadDynAssets(store, id, state);
    const bundle: DynBundle = { state, assets };
    if (state.dyn_hash !== undefined) {
      const actual = computeDynHash(bundle);
      if (actual !== state.dyn_hash) {
        throw new DynError(
          'DYN_HASH_MISMATCH',
          `dyn hash ${actual} does not match ${state.dyn_hash}`,
        );
      }
    }
    return bundle;
  } catch (error) {
    rollback(db);
    throw error;
  } finally {
    db.close();
  }
}

async function writeSqliteDynStateUnlocked(
  store: MapStore,
  id: string,
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
  options: { expectedRev?: number } = {},
): Promise<DynState> {
  if (state.map_id !== id) {
    throw new DynError('DYN_INVALID', `dyn map_id ${state.map_id} does not match ${id}`);
  }
  const factIssues = dynFactIssues(state);
  if (factIssues.length > 0) {
    throw new DynError(
      'ERR_DYN_INVALID',
      `${factIssues[0]!.path}: ${factIssues[0]!.message}`,
    );
  }
  const normalizedAssets = await writeDynAssets(store, id, assets);
  const next = withHash(state, normalizedAssets);
  const now = Date.now() / 1000;
  const db = await openWrite(store, id);
  try {
    begin(db);
    if (options.expectedRev !== undefined) {
      const meta = db
        .prepare('SELECT rev FROM dyn_meta WHERE map_id = ?')
        .get(id) as unknown as { rev: number } | undefined;
      if (meta === undefined || Number(meta.rev) !== options.expectedRev) {
        const conflict = new DynError(
          'ERR_DYN_CONFLICT',
          `expected dyn rev ${options.expectedRev}, found ${meta === undefined ? 'none' : meta.rev}`,
        );
        rollback(db);
        recordSqliteConflict(db, id, conflict, {
          expected_rev: options.expectedRev,
          operation: 'write',
        });
        await logDynConflict(store, id, conflict, {
          expected_rev: options.expectedRev,
          operation: 'write',
        });
        throw conflict;
      }
    }
    writeState(db, next, now);
    commit(db);
    return next;
  } catch (error) {
    rollback(db);
    throw error;
  } finally {
    db.close();
  }
}

export function writeSqliteDynState(
  store: MapStore,
  id: string,
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
  options: { expectedRev?: number } = {},
): Promise<DynState> {
  return enqueue(`${store.dirFor(id)}:dyn-sqlite`, () =>
    writeSqliteDynStateUnlocked(store, id, state, assets, options),
  );
}

function requestJson(updates: readonly DynUpdate[], options: ApplyDynOptions): string {
  return canonicalJson({
    updates,
    expected_rev: options.expected_rev ?? null,
    source: options.source ?? null,
  });
}

async function applySqliteDynUpdatesUnlocked(
  store: MapStore,
  id: string,
  updates: readonly DynUpdate[],
  options: ApplyDynOptions = {},
): Promise<DynState> {
  const key = options.idempotency_key;
  if (key !== undefined && key.length === 0) {
    throw new DynError('ERR_DYN_INVALID', 'idempotency_key must be a non-empty string');
  }
  const request = requestJson(updates, options);
  const now = options.now ?? Date.now() / 1000;
  const db = await openWrite(store, id);
  try {
    begin(db);
    if (key !== undefined) {
      const saved = db
        .prepare(
          'SELECT request_json, result_json FROM dyn_idempotency WHERE map_id = ? AND idempotency_key = ?',
        )
        .get(id, key) as unknown as IdempotencyRow | undefined;
      if (saved !== undefined) {
        if (saved.request_json !== request) {
          throw new DynError(
            'ERR_DYN_IDEMPOTENCY_MISMATCH',
            `idempotency key ${key} was used for a different transaction`,
          );
        }
        const result = parseJson<DynState>(saved.result_json, 'dyn_idempotency.result_json');
        commit(db);
        return result;
      }
    }

    const state = readState(db, id);
    if (state === undefined) {
      throw new DynError('DYN_NOT_FOUND', `no dyn state for ${id}`);
    }
    const assets = await loadDynAssets(store, id, state);
    let next: DynState;
    try {
      next = applyDynUpdates(state, updates, options);
    } catch (error) {
      rollback(db);
      const first = updates[0];
      const context: SqliteConflictContext = {
        ...(options.expected_rev === undefined
          ? {}
          : { expected_rev: options.expected_rev }),
        ...(first?.expected_version === undefined
          ? {}
          : { expected_version: first.expected_version }),
        ...(first?.op === undefined ? {} : { operation: first.op }),
      };
      recordSqliteConflict(db, id, error, context);
      await logDynConflict(store, id, error, context);
      throw error;
    }
    const written = withHash(next, assets);
    writeState(db, written, now);
    if (key !== undefined) {
      db.prepare(
        `INSERT INTO dyn_idempotency
          (map_id, idempotency_key, request_json, result_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(id, key, request, JSON.stringify(written), now);
    }
    commit(db);
    return written;
  } catch (error) {
    rollback(db);
    throw error;
  } finally {
    db.close();
  }
}

export function applySqliteDynUpdates(
  store: MapStore,
  id: string,
  updates: readonly DynUpdate[],
  options: ApplyDynOptions = {},
): Promise<DynState> {
  return enqueue(`${store.dirFor(id)}:dyn-sqlite`, () =>
    applySqliteDynUpdatesUnlocked(store, id, updates, options),
  );
}

export async function listSqliteDynConflicts(
  store: MapStore,
  id: string,
  limit = 50,
): Promise<DynConflictRecord[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new DynError('ERR_DYN_INVALID', 'conflict limit must be an integer in 1..1000');
  }
  const db = await openRead(store, id);
  if (db === undefined) return [];
  try {
    const rows = db
      .prepare(
        `SELECT id, actor_id, code, message, path, expected_rev, expected_version, operation, created_at
           FROM dyn_conflicts
          WHERE map_id = ?
          ORDER BY id DESC
          LIMIT ?`,
      )
      .all(id, limit) as unknown as Array<{
      id: number;
      actor_id: string | null;
      code: string;
      message: string;
      path: string | null;
      expected_rev: number | null;
      expected_version: number | null;
      operation: string | null;
      created_at: number;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      actor_id: row.actor_id,
      code: row.code,
      message: row.message,
      path: row.path,
      expected_rev: row.expected_rev === null ? null : Number(row.expected_rev),
      expected_version:
        row.expected_version === null ? null : Number(row.expected_version),
      operation: row.operation,
      created_at: Number(row.created_at),
    }));
  } finally {
    db.close();
  }
}

/**
 * Snapshot the current DYN state into dyn_archive. `clear` additionally
 * removes the active actors/meta, which is appropriate when a match ends.
 */
export async function archiveSqliteDynState(
  store: MapStore,
  id: string,
  options: DynArchiveOptions = {},
): Promise<DynArchiveReport> {
  if ((await resolveDynBackend(store, id)) !== 'sqlite') {
    throw new DynError(
      'DYN_BACKEND_INVALID',
      'dyn archive requires the sqlite backend; run dyn migrate --to sqlite first',
    );
  }
  const now = Date.now() / 1000;
  const db = await openWrite(store, id);
  let state: DynState | undefined;
  let archiveId = 0;
  try {
    begin(db);
    state = readState(db, id);
    if (state === undefined) {
      throw new DynError('DYN_NOT_FOUND', `no dyn state for ${id}`);
    }
    const result = db
      .prepare(
        `INSERT INTO dyn_archive
          (map_id, rev, base_hash, dyn_hash, actors, state_json, reason, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        state.rev,
        state.base_hash,
        state.dyn_hash ?? null,
        state.actors.length,
        JSON.stringify(state),
        options.reason ?? null,
        now,
      );
    archiveId = Number(result.lastInsertRowid);
    if (options.clear === true) {
      db.prepare('DELETE FROM dyn_actor WHERE map_id = ?').run(id);
      db.prepare('DELETE FROM dyn_meta WHERE map_id = ?').run(id);
    }
    commit(db);
  } catch (error) {
    rollback(db);
    throw error;
  } finally {
    db.close();
  }
  if (state === undefined) {
    throw new DynError('DYN_NOT_FOUND', `no dyn state for ${id}`);
  }
  const report: DynArchiveReport = {
    map_id: id,
    archive_id: archiveId,
    rev: state.rev,
    actors: state.actors.length,
    dyn_hash: state.dyn_hash ?? null,
    cleared: options.clear === true,
    archived_at: now,
  };
  try {
    await appendLog(store, id, {
      type: 'action_result',
      source: 'system',
      payload: {
        action: 'dyn_archive',
        archive_id: report.archive_id,
        rev: report.rev,
        actors: report.actors,
        dyn_hash: report.dyn_hash,
        cleared: report.cleared,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
      },
    });
  } catch {
    // The archive snapshot is already durable; LOG is best-effort.
  }
  return report;
}

export async function writeDynBackendMarker(
  store: MapStore,
  id: string,
  backend: 'json' | 'sqlite',
): Promise<void> {
  await store.safeFs.mkdir({ path: dynDir(store, id), mode: 'write', purpose: 'map' });
  await store.safeFs.writeFileAtomic(
    { path: dynBackendPath(store, id), mode: 'write', purpose: 'map' },
    `${JSON.stringify({ backend }, null, 2)}\n`,
  );
}

export async function migrateDynToSqlite(
  store: MapStore,
  id: string,
): Promise<DynStoreMigrationReport> {
  if ((await resolveDynBackend(store, id)) === 'sqlite') {
    const existing = await loadSqliteDynState(store, id);
    if (existing === undefined) {
      throw new DynError('DYN_BACKEND_MISSING', `dyn.sqlite is missing for ${id}`);
    }
    return {
      map_id: id,
      from: 'sqlite',
      to: 'sqlite',
      rev: existing.state.rev,
      actors: existing.state.actors.length,
      dyn_hash: existing.state.dyn_hash ?? null,
      backend_file: `dyn/${DYN_BACKEND_FILE}`,
    };
  }
  const json = await loadJsonDynState(store, id);
  if (json === undefined) {
    const existing = await loadSqliteDynState(store, id);
    if (existing === undefined) {
      throw new DynError('DYN_NOT_FOUND', `no dyn state for ${id}`);
    }
    await writeDynBackendMarker(store, id, 'sqlite');
    return {
      map_id: id,
      from: 'sqlite',
      to: 'sqlite',
      rev: existing.state.rev,
      actors: existing.state.actors.length,
      dyn_hash: existing.state.dyn_hash ?? null,
      backend_file: `dyn/${DYN_BACKEND_FILE}`,
    };
  }
  const written = await writeSqliteDynState(store, id, json.state, json.assets);
  const loaded = await loadSqliteDynState(store, id);
  if (loaded === undefined) {
    throw new DynError('DYN_MIGRATION_FAILED', `dyn.sqlite was not readable for ${id}`);
  }
  if (
    json.state.dyn_hash !== undefined &&
    loaded.state.dyn_hash !== json.state.dyn_hash
  ) {
    throw new DynError(
      'DYN_MIGRATION_MISMATCH',
      `dyn hash changed during migration: ${json.state.dyn_hash} -> ${loaded.state.dyn_hash ?? 'none'}`,
    );
  }
  const actorsMatch =
    json.state.actors.length === loaded.state.actors.length &&
    json.state.actors.every((actor, index) => actor.id === loaded.state.actors[index]?.id);
  if (!actorsMatch) {
    throw new DynError('DYN_MIGRATION_MISMATCH', 'dyn actor order changed during migration');
  }
  await writeDynBackendMarker(store, id, 'sqlite');
  return {
    map_id: id,
    from: 'json',
    to: 'sqlite',
    rev: written.rev,
    actors: written.actors.length,
    dyn_hash: written.dyn_hash ?? null,
    backend_file: `dyn/${DYN_BACKEND_FILE}`,
  };
}

export async function exportDynToJson(
  store: MapStore,
  id: string,
): Promise<DynStoreMigrationReport> {
  if ((await resolveDynBackend(store, id)) === 'json') {
    const json = await loadJsonDynState(store, id);
    if (json === undefined) {
      throw new DynError('DYN_NOT_FOUND', `no dyn state for ${id}`);
    }
    await writeDynBackendMarker(store, id, 'json');
    return {
      map_id: id,
      from: 'json',
      to: 'json',
      rev: json.state.rev,
      actors: json.state.actors.length,
      dyn_hash: json.state.dyn_hash ?? null,
      backend_file: `dyn/${DYN_BACKEND_FILE}`,
    };
  }
  const sqlite = await loadSqliteDynState(store, id);
  if (sqlite === undefined) {
    const json = await loadJsonDynState(store, id);
    if (json === undefined) {
      throw new DynError('DYN_NOT_FOUND', `no dyn state for ${id}`);
    }
    await writeDynBackendMarker(store, id, 'json');
    return {
      map_id: id,
      from: 'json',
      to: 'json',
      rev: json.state.rev,
      actors: json.state.actors.length,
      dyn_hash: json.state.dyn_hash ?? null,
      backend_file: `dyn/${DYN_BACKEND_FILE}`,
    };
  }
  const written = await writeJsonDynState(store, id, sqlite.state, sqlite.assets);
  if (
    sqlite.state.dyn_hash !== undefined &&
    written.dyn_hash !== sqlite.state.dyn_hash
  ) {
    throw new DynError(
      'DYN_MIGRATION_MISMATCH',
      `dyn hash changed during export: ${sqlite.state.dyn_hash} -> ${written.dyn_hash ?? 'none'}`,
    );
  }
  await writeDynBackendMarker(store, id, 'json');
  return {
    map_id: id,
    from: 'sqlite',
    to: 'json',
    rev: written.rev,
    actors: written.actors.length,
    dyn_hash: written.dyn_hash ?? null,
    backend_file: `dyn/${DYN_BACKEND_FILE}`,
  };
}
