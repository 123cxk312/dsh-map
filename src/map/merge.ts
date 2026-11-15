import { hashCanonical, type HashString } from '../core/hash/index.ts';
import { applyDerived, deriveMap } from './derive.ts';
import { errorsOnly, formatIssues, validateBase } from './validate.ts';
import {
  assertNoVarConflicts,
  VarError,
  varSetHash,
  type VarEntityPatch,
  type VarPortalPatch,
  type VarRegionPatch,
  type VarSet,
  type VarTileDiff,
} from './var.ts';
import type { BaseMap, LoadedMap } from './types.ts';

export interface VarMergedMap extends LoadedMap {
  readonly var_set_hash: HashString;
  readonly active_vars: readonly string[];
  readonly snapshot_hash: HashString;
}

function fail(path: string, message: string): never {
  throw new VarError('ERR_VAR_TARGET', path, message);
}

function tileValue(value: VarTileDiff['to'], layer: 'walkable' | 'terrain'): number {
  if (typeof value === 'number') return value;
  if (layer === 'terrain') {
    const mapped: Record<string, number> = { void: 0, floor: 1, wall: 2 };
    const result = mapped[value] ?? Number(value);
    if (!Number.isInteger(result) || result < 0 || result > 2) {
      fail('tiles.to', `invalid terrain value ${String(value)}`);
    }
    return result;
  }
  const mapped: Record<string, number> = { blocked: 0, walkable: 1 };
  const result = mapped[value] ?? Number(value);
  if (result !== 0 && result !== 1) {
    fail('tiles.to', `invalid walkable value ${String(value)}`);
  }
  return result;
}

function findEntity(list: Array<Record<string, unknown>>, id: string, path: string): number {
  const index = list.findIndex((item) => item.id === id);
  if (index < 0) fail(path, `entity ${id} does not exist`);
  return index;
}

function applyEntityPatch(
  entities: Record<string, Array<Record<string, unknown>>>,
  patch: VarEntityPatch,
): void {
  const group = patch.group ?? 'pois';
  const list = entities[group] ?? [];
  const index = list.findIndex((item) => item.id === patch.id);
  const path = `var:${patch.id}`;
  if (patch.op === 'add') {
    if (index >= 0) fail(path, `entity ${patch.id} already exists in ${group}`);
    if (patch.entity === undefined) fail(path, 'add requires entity');
    list.push(patch.entity);
  } else if (patch.op === 'remove') {
    if (index < 0) fail(path, `entity ${patch.id} does not exist in ${group}`);
    list.splice(index, 1);
  } else {
    if (index < 0) fail(path, `entity ${patch.id} does not exist in ${group}`);
    if (patch.entity === undefined) fail(path, 'update requires entity');
    list[index] = patch.entity;
  }
  entities[group] = list;
}

function applyPortalPatch(
  entities: Record<string, Array<Record<string, unknown>>>,
  patch: VarPortalPatch,
): void {
  const list = entities.portals ?? [];
  const index = list.findIndex((item) => item.id === patch.id);
  const path = `var:portal:${patch.id}`;
  if (patch.op === 'enable') {
    if (index >= 0) return;
    if (patch.entity === undefined) fail(path, 'enable requires an existing portal or entity');
    list.push(patch.entity);
  } else if (patch.op === 'disable' || patch.op === 'remove') {
    if (index < 0) fail(path, `portal ${patch.id} does not exist`);
    list.splice(index, 1);
  } else if (patch.op === 'add') {
    if (index >= 0) fail(path, `portal ${patch.id} already exists`);
    if (patch.entity === undefined) fail(path, 'add requires entity');
    list.push(patch.entity);
  } else {
    if (index < 0) fail(path, `portal ${patch.id} does not exist`);
    if (patch.entity === undefined) fail(path, 'update requires entity');
    list[index] = patch.entity;
  }
  entities.portals = list;
}

function applyRegionPatch(
  regions: Array<Record<string, unknown>>,
  patch: VarRegionPatch,
): void {
  const index = regions.findIndex((item) => item.id === patch.id);
  const path = `var:region:${patch.id}`;
  if (patch.op === 'add') {
    if (index >= 0) fail(path, `region ${patch.id} already exists`);
    if (patch.region === undefined) fail(path, 'add requires region');
    regions.push(patch.region);
  } else if (patch.op === 'remove') {
    if (index < 0) fail(path, `region ${patch.id} does not exist`);
    regions.splice(index, 1);
  } else {
    if (index < 0) fail(path, `region ${patch.id} does not exist`);
    if (patch.region === undefined) fail(path, 'update requires region');
    regions[index] = patch.region;
  }
}

export function mergeVarSet(loaded: LoadedMap, varSet: VarSet): VarMergedMap {
  if (varSet.map_id !== loaded.base.id) {
    fail('map_id', `VAR set ${varSet.map_id} does not match ${loaded.base.id}`);
  }
  if (varSet.var_set_hash !== varSetHash(varSet.map_id, varSet.vars)) {
    fail('var_set_hash', 'VAR set hash does not match its active VAR payload');
  }
  assertNoVarConflicts(varSet.vars);

  const base = structuredClone(loaded.base);
  const entities = structuredClone(loaded.base.entities) as unknown as Record<
    string,
    Array<Record<string, unknown>>
  >;
  const walkable = loaded.walkable === undefined ? undefined : new Uint8Array(loaded.walkable);
  const solid = loaded.solid === undefined ? undefined : new Uint8Array(loaded.solid);
  const terrain = loaded.terrain === undefined ? undefined : new Uint8Array(loaded.terrain);
  const regions = (base.layers.regions ?? []).map((region) => ({ ...region })) as Array<
    Record<string, unknown>
  >;
  const [width, height] = base.coord.size;
  const [chunkWidth, chunkHeight] = base.chunk.size;

  for (const patch of varSet.vars) {
    for (const chunk of patch.chunks) {
      if (chunk.cx >= base.chunk.count[0] || chunk.cy >= base.chunk.count[1]) {
        fail(`var:${patch.var_id}:chunk`, `chunk ${chunk.cx},${chunk.cy} is outside the map`);
      }
      for (const tile of chunk.tiles) {
        const layer = tile.layer;
        if (layer === undefined) {
          fail(`var:${patch.var_id}:tile`, 'tile layer is missing');
        }
        const bytes = layer === 'walkable' ? walkable : terrain;
        if (bytes === undefined) {
          fail(`var:${patch.var_id}:tile`, `map has no ${layer} layer`);
        }
        const x = chunk.cx * chunkWidth + tile.x;
        const y = chunk.cy * chunkHeight + tile.y;
        if (x < 0 || y < 0 || x >= width || y >= height) {
          fail(`var:${patch.var_id}:tile`, `tile ${x},${y} is outside the map`);
        }
        const index = y * width + x;
        const next = tileValue(tile.to, layer);
        if (tile.from !== undefined) {
          const expected = tileValue(tile.from, layer);
          if (bytes[index] !== expected) {
            fail(
              `var:${patch.var_id}:tile:${x},${y}`,
              `expected ${expected}, found ${bytes[index]}`,
            );
          }
        }
        bytes[index] = next;
      }
    }
    for (const entity of patch.entities) applyEntityPatch(entities, entity);
    for (const portal of patch.portals) applyPortalPatch(entities, portal);
    for (const region of patch.regions) applyRegionPatch(regions, region);
  }

  base.entities = entities as unknown as BaseMap['entities'];
  if (regions.length === 0) delete base.layers.regions;
  else base.layers.regions = regions as unknown as NonNullable<BaseMap['layers']['regions']>;

  const derived = deriveMap(
    { ...loaded, base, walkable, solid, terrain },
    base.layers.regions === undefined ? {} : { regionOverrides: base.layers.regions },
  );
  applyDerived(base, derived);

  const issues = errorsOnly(
    validateBase(
      base,
      { walkable, solid, terrain, ...(loaded.ladders === undefined ? {} : { ladders: loaded.ladders }) },
      { checkReachability: false, skipFreezeCheck: true },
    ),
  );
  if (issues.length > 0) {
    throw new VarError('ERR_VAR_TARGET', 'merged', formatIssues(issues));
  }

  return {
    ...loaded,
    base,
    ...(walkable === undefined ? {} : { walkable }),
    ...(solid === undefined ? {} : { solid }),
    ...(terrain === undefined ? {} : { terrain }),
    var_set_hash: varSet.var_set_hash,
    active_vars: varSet.vars.map((patch) => patch.var_id),
    snapshot_hash: hashCanonical('dsh-map/snapshot/1', {
      base_hash: loaded.base.hash,
      var_set_hash: varSet.var_set_hash,
    }),
  };
}
