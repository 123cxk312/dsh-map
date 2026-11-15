import { join, normalize } from 'node:path';
import {
  hashDyn,
  sha256Bytes,
  type DynSnapshot,
  type DynState,
  type HashString,
} from '../core/hash/index.ts';
import {
  applyDynUpdates,
  dynFactIssues,
  type ApplyDynOptions,
  type DynFactIssue,
  type DynUpdate,
} from './dyn-facts.ts';
import { appendLog } from './log-store.ts';
import type { MapStore } from './store.ts';
import type { BaseMap } from './types.ts';

export const DYN_SCHEMA = 'dsh-map/dyn/2' as const;
export const DYN_SCHEMA_V1 = 'dsh-map/dyn/1' as const;
export const DYN_DIR = 'dyn';
export const DYN_STATE_FILE = 'state.json';
export const DYN_SQLITE_FILE = 'dyn.sqlite';
export const DYN_BACKEND_FILE = 'backend.json';

export type DynBackend = 'json' | 'sqlite';

export class DynError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DynError';
    this.code = code;
  }
}

export interface DynBundle {
  readonly state: DynState;
  readonly assets: Readonly<Record<string, Uint8Array>>;
}

export interface DynIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface DynVerifyReport {
  readonly ok: boolean;
  readonly map_id: string;
  readonly present: boolean;
  readonly dyn_hash: HashString | null;
  readonly base_hash_match: boolean | null;
  readonly actors_checked: number;
  readonly issues: DynIssue[];
}

export function dynDir(store: MapStore, id: string): string {
  return join(store.dirFor(id), DYN_DIR);
}

export function dynStatePath(store: MapStore, id: string): string {
  return join(dynDir(store, id), DYN_STATE_FILE);
}

export function dynSqlitePath(store: MapStore, id: string): string {
  return join(dynDir(store, id), DYN_SQLITE_FILE);
}

export function dynBackendPath(store: MapStore, id: string): string {
  return join(dynDir(store, id), DYN_BACKEND_FILE);
}

/**
 * Resolve the active DYN backend.
 *
 * `dyn/backend.json` is authoritative after a migration. Without it,
 * `state.json` wins when both files exist; a lone `dyn.sqlite` is used for
 * backwards compatibility.
 */
export async function resolveDynBackend(store: MapStore, id: string): Promise<DynBackend> {
  const marker = await store.safeFs.tryReadFile({
    path: dynBackendPath(store, id),
    mode: 'read',
    purpose: 'map',
  });
  if (marker !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(marker.toString('utf8'));
    } catch {
      throw new DynError('DYN_BACKEND_INVALID', `dyn/${DYN_BACKEND_FILE} is not valid JSON`);
    }
    const backend =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { backend?: unknown }).backend
        : undefined;
    if (backend !== 'json' && backend !== 'sqlite') {
      throw new DynError(
        'DYN_BACKEND_INVALID',
        `dyn/${DYN_BACKEND_FILE} backend must be json|sqlite`,
      );
    }
    if (
      backend === 'sqlite' &&
      !(await store.safeFs.exists({
        path: dynSqlitePath(store, id),
        mode: 'stat',
        purpose: 'map',
      }))
    ) {
      throw new DynError('DYN_BACKEND_MISSING', `dyn/${DYN_SQLITE_FILE} is missing`);
    }
    return backend as DynBackend;
  }

  if (
    await store.safeFs.exists({
      path: dynStatePath(store, id),
      mode: 'stat',
      purpose: 'map',
    })
  ) {
    return 'json';
  }
  if (
    await store.safeFs.exists({
      path: dynSqlitePath(store, id),
      mode: 'stat',
      purpose: 'map',
    })
  ) {
    return 'sqlite';
  }
  // Database-first: a brand-new DYN state uses SQLite unless the caller
  // explicitly writes JSON or a legacy state.json already exists.
  return 'sqlite';
}

function assetRelativePath(file: string): string {
  const normalized = normalize(file).replace(/\\/g, '/');
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.startsWith('../') ||
    normalized.includes('/../') ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    throw new DynError('DYN_INVALID_ASSET', `invalid dyn asset path: ${file}`);
  }
  return normalized;
}

export function dynAssetPath(store: MapStore, id: string, file: string): string {
  const relative = assetRelativePath(file);
  return join(dynDir(store, id), ...relative.split('/'));
}

function dynSnapshot(bundle: DynBundle): DynSnapshot {
  return {
    schema: bundle.state.schema,
    map_id: bundle.state.map_id,
    base_hash: bundle.state.base_hash,
    rev: bundle.state.rev,
    ...(bundle.state.tick === undefined ? {} : { tick: bundle.state.tick }),
    actors: bundle.state.actors,
    changes: bundle.state.changes,
    layers: bundle.assets,
  };
}

export function computeDynHash(bundle: DynBundle): HashString {
  return hashDyn(bundle.state.base_hash, dynSnapshot(bundle));
}

function parseDynState(raw: Buffer): DynState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new DynError('DYN_INVALID', 'dyn/state.json is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DynError('DYN_INVALID', 'dyn/state.json must be an object');
  }
  const state = parsed as Partial<DynState>;
  if (state.schema !== DYN_SCHEMA && state.schema !== DYN_SCHEMA_V1) {
    throw new DynError('DYN_INVALID', `dyn schema must be ${DYN_SCHEMA} or ${DYN_SCHEMA_V1}`);
  }
  if (typeof state.map_id !== 'string' || state.map_id.length === 0) {
    throw new DynError('DYN_INVALID', 'dyn map_id must be a non-empty string');
  }
  if (typeof state.base_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(state.base_hash)) {
    throw new DynError('DYN_INVALID', 'dyn base_hash must be sha256:<64 lowercase hex>');
  }
  if (!Number.isInteger(state.rev) || (state.rev ?? 0) < 1) {
    throw new DynError('DYN_INVALID', 'dyn rev must be a positive integer');
  }
  if (!Array.isArray(state.actors)) {
    throw new DynError('DYN_INVALID', 'dyn actors must be an array');
  }
  if (!Array.isArray(state.changes)) {
    throw new DynError('DYN_INVALID', 'dyn changes must be an array');
  }
  for (const [index, actor] of state.actors.entries()) {
    if (actor === null || typeof actor !== 'object' || Array.isArray(actor)) {
      throw new DynError('DYN_INVALID', `dyn actors[${index}] must be an object`);
    }
    if (typeof actor.id !== 'string' || actor.id.length === 0) {
      throw new DynError('DYN_INVALID', `dyn actors[${index}].id must be a non-empty string`);
    }
    if (typeof actor.kind !== 'string') {
      throw new DynError('DYN_INVALID', `dyn actors[${index}].kind must be a string`);
    }
    if (!Array.isArray(actor.pos) || actor.pos.length !== 2) {
      throw new DynError('DYN_INVALID', `dyn actors[${index}].pos must be [x,y]`);
    }
  }
  if (state.dyn_hash !== undefined && !/^sha256:[0-9a-f]{64}$/.test(state.dyn_hash)) {
    throw new DynError('DYN_INVALID', 'dyn_hash must be sha256:<64 lowercase hex>');
  }
  return state as DynState;
}

export async function loadDynAssets(
  store: MapStore,
  id: string,
  state: DynState,
): Promise<Readonly<Record<string, Uint8Array>>> {
  const assets: Record<string, Uint8Array> = {};
  for (const actor of state.actors) {
    if (actor.sprite === undefined) continue;
    const file = assetRelativePath(actor.sprite.file);
    if (assets[file] !== undefined) continue;
    const bytes = await store.safeFs.readFile({
      path: dynAssetPath(store, id, file),
      mode: 'read',
      purpose: 'map',
    });
    if (!Number.isInteger(actor.sprite.width) || actor.sprite.width <= 0) {
      throw new DynError('DYN_INVALID', `${actor.id}: sprite width must be positive`);
    }
    if (!Number.isInteger(actor.sprite.height) || actor.sprite.height <= 0) {
      throw new DynError('DYN_INVALID', `${actor.id}: sprite height must be positive`);
    }
    const actual = sha256Bytes(bytes);
    if (actual !== actor.sprite.hash) {
      throw new DynError(
        'DYN_ASSET_HASH_MISMATCH',
        `${actor.id}: sprite hash ${actual} does not match ${actor.sprite.hash}`,
      );
    }
    assets[file] = bytes;
  }
  return assets;
}

export async function loadJsonDynState(
  store: MapStore,
  id: string,
): Promise<DynBundle | undefined> {
  const path = dynStatePath(store, id);
  const raw = await store.safeFs.tryReadFile({
    path,
    mode: 'read',
    purpose: 'map',
  });
  if (raw === undefined) return undefined;
  const state = parseDynState(raw);
  if (state.map_id !== id) {
    throw new DynError('DYN_INVALID', `dyn map_id ${state.map_id} does not match ${id}`);
  }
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
}

export async function writeDynAssets(
  store: MapStore,
  id: string,
  assets: Readonly<Record<string, Uint8Array>>,
): Promise<Record<string, Uint8Array>> {
  const dir = dynDir(store, id);
  await store.safeFs.mkdir({ path: dir, mode: 'write', purpose: 'map' });
  const normalizedAssets: Record<string, Uint8Array> = {};
  for (const file of Object.keys(assets).sort()) {
    const relative = assetRelativePath(file);
    const bytes = assets[file]!;
    await store.safeFs.writeFileAtomic(
      { path: join(dir, ...relative.split('/')), mode: 'write', purpose: 'map' },
      bytes,
    );
    normalizedAssets[relative] = bytes;
  }
  return normalizedAssets;
}

export async function writeJsonDynState(
  store: MapStore,
  id: string,
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
  options: { expectedRev?: number } = {},
): Promise<DynState> {
  if (options.expectedRev !== undefined) {
    const current = await loadJsonDynState(store, id);
    if (current === undefined || current.state.rev !== options.expectedRev) {
      const conflict = new DynError(
        'ERR_DYN_CONFLICT',
        `expected dyn rev ${options.expectedRev}, found ${current?.state.rev ?? 'none'}`,
      );
      await logDynConflict(store, id, conflict, {
        expected_rev: options.expectedRev,
        operation: 'write',
      });
      throw conflict;
    }
  }
  const factIssues = dynFactIssues(state);
  if (factIssues.length > 0) {
    throw new DynError(
      'ERR_DYN_INVALID',
      `${factIssues[0]!.path}: ${factIssues[0]!.message}`,
    );
  }
  const normalizedAssets = await writeDynAssets(store, id, assets);

  const withoutHash: DynState = {
    schema: state.schema,
    map_id: state.map_id,
    base_hash: state.base_hash,
    rev: state.rev,
    ...(state.tick === undefined ? {} : { tick: state.tick }),
    actors: state.actors,
    changes: state.changes,
  };
  const withHash: DynState = {
    ...withoutHash,
    dyn_hash: computeDynHash({ state: withoutHash, assets: normalizedAssets }),
  };
  await store.safeFs.writeFileAtomic(
    { path: dynStatePath(store, id), mode: 'write', purpose: 'map' },
    `${JSON.stringify(withHash, null, 2)}\n`,
  );
  return withHash;
}

interface DynConflictContext {
  readonly expected_rev?: number;
  readonly expected_version?: number;
  readonly operation?: string;
}

export async function logDynConflict(
  store: MapStore,
  id: string,
  error: unknown,
  context: DynConflictContext = {},
): Promise<void> {
  const code = (error as { code?: unknown }).code;
  if (code !== 'ERR_DYN_CONFLICT') return;
  const path = typeof (error as { path?: unknown }).path === 'string'
    ? (error as { path: string }).path
    : 'dyn.rev';
  const captured = /^dyn\.([^.]+)/.exec(path)?.[1];
  const actor = captured === undefined || captured === 'rev' ? '*' : captured;
  const field = path.includes('.version') ? 'version' : 'rev';
  try {
    await appendLog(store, id, {
      type: 'conflict',
      source: 'system',
      actor: 'dyn',
      payload: {
        entity_id: actor,
        field,
        values: {
          code: 'ERR_DYN_CONFLICT',
          message: error instanceof Error ? error.message : String(error),
          path,
          ...(context.expected_rev === undefined
            ? {}
            : { expected_rev: context.expected_rev }),
          ...(context.expected_version === undefined
            ? {}
            : { expected_version: context.expected_version }),
          ...(context.operation === undefined ? {} : { operation: context.operation }),
        },
      },
    });
  } catch {
    // The conflict itself must still be reported even if the audit append fails.
  }
}

export async function updateJsonDynState(
  store: MapStore,
  id: string,
  updates: readonly DynUpdate[],
  options: ApplyDynOptions = {},
): Promise<DynState> {
  const bundle = await loadJsonDynState(store, id);
  if (bundle === undefined) {
    throw new DynError('DYN_NOT_FOUND', `no dyn/state.json for ${id}`);
  }
  let next: DynState;
  try {
    next = applyDynUpdates(bundle.state, updates, options);
  } catch (error) {
    const first = updates[0];
    await logDynConflict(store, id, error, {
      ...(options.expected_rev === undefined ? {} : { expected_rev: options.expected_rev }),
      ...(first?.expected_version === undefined
        ? {}
        : { expected_version: first.expected_version }),
      ...(first?.op === undefined ? {} : { operation: first.op }),
    });
    throw error;
  }
  return writeJsonDynState(store, id, next, bundle.assets, {
    expectedRev: bundle.state.rev,
  });
}

export async function loadDynState(
  store: MapStore,
  id: string,
): Promise<DynBundle | undefined> {
  if ((await resolveDynBackend(store, id)) === 'sqlite') {
    const { loadSqliteDynState } = await import('./dyn-sqlite.ts');
    return loadSqliteDynState(store, id);
  }
  return loadJsonDynState(store, id);
}

/**
 * What a map's DYN backend actually is, without pretending an error is absence.
 *
 * `loadDynState` returns `undefined` only when no DYN file exists; a corrupt
 * backend, header, or asset throws. Callers that want to show health — the
 * settings page, validation — need to keep those apart: `.catch(() => undefined)`
 * made a broken `dyn.sqlite` look like a map with no DYN data at all.
 */
export type DynProbe =
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly bundle: DynBundle }
  | { readonly status: 'error'; readonly error: string };

/**
 * Probe one map's DYN state.
 *
 * @param store - owning store.
 * @param id - map id.
 * @returns `missing`, `ok` with the bundle, or `error` with the message.
 */
export async function probeDynState(store: MapStore, id: string): Promise<DynProbe> {
  try {
    const bundle = await loadDynState(store, id);
    return bundle === undefined ? { status: 'missing' } : { status: 'ok', bundle };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error) };
  }
}

export async function writeDynState(
  store: MapStore,
  id: string,
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
  options: { expectedRev?: number; backend?: DynBackend } = {},
): Promise<DynState> {
  const { backend: requested, ...writeOptions } = options;
  const backend = requested ?? (await resolveDynBackend(store, id));
  if (backend === 'sqlite') {
    const { writeDynBackendMarker, writeSqliteDynState } = await import('./dyn-sqlite.ts');
    const written = await writeSqliteDynState(store, id, state, assets, writeOptions);
    if (requested !== undefined) await writeDynBackendMarker(store, id, 'sqlite');
    return written;
  }
  const written = await writeJsonDynState(store, id, state, assets, writeOptions);
  if (requested !== undefined) {
    const { writeDynBackendMarker } = await import('./dyn-sqlite.ts');
    await writeDynBackendMarker(store, id, 'json');
  }
  return written;
}

export async function updateDynState(
  store: MapStore,
  id: string,
  updates: readonly DynUpdate[],
  options: ApplyDynOptions = {},
): Promise<DynState> {
  if ((await resolveDynBackend(store, id)) === 'sqlite') {
    const { applySqliteDynUpdates } = await import('./dyn-sqlite.ts');
    return applySqliteDynUpdates(store, id, updates, options);
  }
  return updateJsonDynState(store, id, updates, options);
}

/** B-23 scope: static/dyn boundary and asset binding, not fact semantics. */
export function dynBoundaryIssues(
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
  base: BaseMap,
): DynIssue[] {
  const issues: DynIssue[] = [];
  if (state.dyn_hash === undefined) {
    issues.push({
      code: 'DYN_HASH_MISSING',
      path: 'dyn.dyn_hash',
      message: 'dyn state must carry dyn_hash; rewrite it with mapforge dyn migrate/verify',
    });
  }
  if (state.map_id !== base.id) {
    issues.push({
      code: 'DYN_MAP_MISMATCH',
      path: 'dyn.map_id',
      message: `dyn map_id ${state.map_id} does not match ${base.id}`,
    });
  }
  if (state.base_hash !== base.hash) {
    issues.push({
      code: 'DYN_BASE_HASH_MISMATCH',
      path: 'dyn.base_hash',
      message: `dyn base_hash ${state.base_hash} does not match ${base.hash}`,
    });
  }
  let players = 0;
  for (const [index, actor] of state.actors.entries()) {
    const path = `dyn.actors[${index}]`;
    if (actor.kind === 'player') players++;
    if (actor.sprite !== undefined) {
      const file = assetRelativePath(actor.sprite.file);
      if (assets[file] === undefined) {
        issues.push({
          code: 'DYN_ASSET_MISSING',
          path: `${path}.sprite.file`,
          message: `dyn asset ${file} was not loaded`,
        });
      }
    }
  }
  if (players === 0) {
    issues.push({
      code: 'DYN_PLAYER_MISSING',
      path: 'dyn.actors',
      message: 'dyn must contain one player actor',
    });
  } else if (players > 1) {
    issues.push({
      code: 'DYN_MULTIPLE_PLAYERS',
      path: 'dyn.actors',
      message: `dyn contains ${players} player actors`,
    });
  }
  return issues;
}

/** B-25 scope: fact kind/state/conf/ttl/timestamps/ids/bounds/walkability. */
export function dynStateFactIssues(
  state: DynState,
  base: BaseMap,
  walkable?: Uint8Array,
): DynIssue[] {
  return dynFactIssues(state, base, walkable).map((item: DynFactIssue) => ({
    code: item.code,
    path: item.path,
    message: item.message,
  }));
}

/** Combined report used by `dyn verify`; B-23 and B-25 stay separate. */
export function dynStateIssues(
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
  base: BaseMap,
  walkable?: Uint8Array,
): DynIssue[] {
  return [
    ...dynBoundaryIssues(state, assets, base),
    ...dynStateFactIssues(state, base, walkable),
  ];
}

export async function verifyDyn(
  store: MapStore,
  id: string,
  loaded?: { base: BaseMap; walkable?: Uint8Array },
): Promise<DynVerifyReport> {
  const bundle = await loadDynState(store, id);
  if (bundle === undefined) {
    return {
      ok: true,
      map_id: id,
      present: false,
      dyn_hash: null,
      base_hash_match: null,
      actors_checked: 0,
      issues: [],
    };
  }
  const map = loaded ?? (await store.load(id));
  const issues = dynStateIssues(bundle.state, bundle.assets, map.base, map.walkable);
  const dynHash = computeDynHash(bundle);
  return {
    ok: issues.length === 0,
    map_id: id,
    present: true,
    dyn_hash: dynHash,
    base_hash_match: bundle.state.base_hash === map.base.hash,
    actors_checked: bundle.state.actors.length,
    issues,
  };
}

/**
 * Re-hash a dyn state after the base hash changed (e.g. rehash or migration).
 * This is intentionally separate from static rehash: dyn never enters set_hash.
 */
export async function rebindDynState(store: MapStore, id: string, baseHash: HashString): Promise<DynState | undefined> {
  const bundle = await loadDynState(store, id);
  if (bundle === undefined) return undefined;
  return writeDynState(
    store,
    id,
    { ...bundle.state, base_hash: baseHash, rev: bundle.state.rev + 1, dyn_hash: undefined },
    bundle.assets,
  );
}
