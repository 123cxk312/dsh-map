import { join, normalize, sep } from 'node:path';
import {
  hashDyn,
  sha256Bytes,
  type DynSnapshot,
  type DynState,
  type HashString,
} from '../core/hash/index.ts';
import type { MapStore } from './store.ts';
import type { BaseMap, Issue } from './types.ts';

export const DYN_SCHEMA = 'dsh-map/dyn/1' as const;
export const DYN_DIR = 'dyn';
export const DYN_STATE_FILE = 'state.json';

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
    schema: DYN_SCHEMA,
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
  if (state.schema !== DYN_SCHEMA) {
    throw new DynError('DYN_INVALID', `dyn schema must be ${DYN_SCHEMA}`);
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
  if (state.dyn_hash !== undefined && !/^sha256:[0-9a-f]{64}$/.test(state.dyn_hash)) {
    throw new DynError('DYN_INVALID', 'dyn_hash must be sha256:<64 lowercase hex>');
  }
  return state as DynState;
}

export async function loadDynState(store: MapStore, id: string): Promise<DynBundle | undefined> {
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

export async function writeDynState(
  store: MapStore,
  id: string,
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
): Promise<DynState> {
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

  const withoutHash: DynState = {
    schema: DYN_SCHEMA,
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

export function dynStateIssues(
  state: DynState,
  assets: Readonly<Record<string, Uint8Array>>,
  base: BaseMap,
  walkable?: Uint8Array,
): DynIssue[] {
  const issues: DynIssue[] = [];
  const [width, height] = base.coord.size;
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

  const ids = new Set<string>();
  let players = 0;
  for (const [index, actor] of state.actors.entries()) {
    const path = `dyn.actors[${index}]`;
    if (ids.has(actor.id)) {
      issues.push({ code: 'DYN_DUPLICATE_ACTOR', path: `${path}.id`, message: `duplicate actor id ${actor.id}` });
    }
    ids.add(actor.id);
    if (actor.kind !== 'player' && actor.kind !== 'npc') {
      issues.push({ code: 'DYN_INVALID_ACTOR', path: `${path}.kind`, message: `invalid actor kind ${String(actor.kind)}` });
    }
    if (actor.kind === 'player') players++;
    const [x, y] = actor.pos;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
      issues.push({
        code: 'DYN_ACTOR_OUT_OF_BOUNDS',
        path: `${path}.pos`,
        message: `actor ${actor.id} at ${x},${y} is outside ${width}x${height}`,
      });
      continue;
    }
    if (walkable !== undefined && walkable[y * width + x] !== 1) {
      issues.push({
        code: 'DYN_ACTOR_NOT_WALKABLE',
        path: `${path}.pos`,
        message: `actor ${actor.id} at ${x},${y} is not walkable`,
      });
    }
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
    issues.push({ code: 'DYN_PLAYER_MISSING', path: 'dyn.actors', message: 'dyn must contain one player actor' });
  } else if (players > 1) {
    issues.push({ code: 'DYN_MULTIPLE_PLAYERS', path: 'dyn.actors', message: `dyn contains ${players} player actors` });
  }
  return issues;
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
