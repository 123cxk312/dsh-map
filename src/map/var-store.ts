import { join } from 'node:path';
import type { HashString } from '../core/hash/index.ts';
import {
  assertNoVarConflicts,
  parseVarPatch,
  selectActiveVars,
  VAR_SCHEMA,
  VarError,
  type VarContext,
  type VarPatch,
  type VarSet,
} from './var.ts';
import type { MapStore } from './store.ts';

export const VAR_DIR = 'var';
const VAR_ID = /^[a-z0-9][a-z0-9_.-]*$/;

export function varDir(store: MapStore, mapId: string): string {
  return join(store.dirFor(mapId), VAR_DIR);
}

export function varPath(store: MapStore, mapId: string, varId: string): string {
  if (!VAR_ID.test(varId)) {
    throw new VarError('ERR_VAR_INVALID', 'var_id', `invalid VAR id: ${varId}`);
  }
  return join(varDir(store, mapId), `${varId}.json`);
}

export async function listVarIds(store: MapStore, mapId: string): Promise<string[]> {
  const dir = varDir(store, mapId);
  if (!(await store.safeFs.exists({ path: dir, mode: 'stat', purpose: 'map' }))) {
    return [];
  }
  const entries = await store.safeFs.readdir({ path: dir, mode: 'list', purpose: 'map' });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name.slice(0, -'.json'.length))
    .filter((id) => VAR_ID.test(id))
    .sort();
}

export async function loadVar(
  store: MapStore,
  mapId: string,
  varId: string,
): Promise<VarPatch> {
  const path = varPath(store, mapId, varId);
  const raw = await store.safeFs.tryReadFile({ path, mode: 'read', purpose: 'map' });
  if (raw === undefined) {
    throw new VarError('ERR_VAR_NOT_FOUND', varId, `VAR not found: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new VarError('ERR_VAR_INVALID', varId, 'VAR is not valid JSON');
  }
  const patch = parseVarPatch(parsed, mapId);
  if (patch.var_id !== varId) {
    throw new VarError(
      'ERR_VAR_INVALID',
      varId,
      `var_id ${patch.var_id} does not match filename ${varId}`,
    );
  }
  return patch;
}

export async function loadAllVars(store: MapStore, mapId: string): Promise<VarPatch[]> {
  const ids = await listVarIds(store, mapId);
  const patches: VarPatch[] = [];
  for (const id of ids) patches.push(await loadVar(store, mapId, id));
  return patches;
}

export async function loadActiveVarSet(
  store: MapStore,
  mapId: string,
  context: VarContext = {},
): Promise<VarSet> {
  const patches = await loadAllVars(store, mapId);
  const active = selectActiveVars(mapId, patches, context);
  assertNoVarConflicts(active.vars);
  return active;
}

export async function writeVar(store: MapStore, patch: VarPatch): Promise<string> {
  const normalized = parseVarPatch(patch, patch.map_id);
  const dir = varDir(store, normalized.map_id);
  await store.safeFs.mkdir({ path: dir, mode: 'write', purpose: 'map' });
  const path = varPath(store, normalized.map_id, normalized.var_id);
  await store.safeFs.writeFileAtomic(
    { path, mode: 'write', purpose: 'map' },
    `${JSON.stringify(normalized, null, 2)}\n`,
  );
  return path;
}

export async function varSetAt(
  store: MapStore,
  mapId: string,
  context: VarContext = {},
): Promise<{ set: VarSet; hash: HashString }> {
  const set = await loadActiveVarSet(store, mapId, context);
  return { set, hash: set.var_set_hash };
}

export { VAR_SCHEMA };
