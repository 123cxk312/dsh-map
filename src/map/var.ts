import { hashCanonical, type HashString } from '../core/hash/index.ts';

export const VAR_SCHEMA = 'dsh-map/var/1' as const;

export type VarScope = 'quest' | 'save';
export type QuestState = 'not_started' | 'in_progress' | 'done' | 'failed';
export type VarSource = 'ai' | 'human' | 'import';
export type VarEntityGroup =
  | 'spawns'
  | 'slots'
  | 'resources'
  | 'objectives'
  | 'pois'
  | 'hotspots'
  | 'hazards'
  | 'platforms'
  | 'pipes'
  | 'portals';

export interface VarContext {
  readonly quests?: Readonly<Record<string, QuestState>>;
  readonly save?: string;
  readonly flags?: Readonly<Record<string, boolean>>;
}

export type VarWhen =
  | { readonly all: readonly VarWhen[] }
  | { readonly any: readonly VarWhen[] }
  | { readonly not: VarWhen }
  | { readonly quest: string; readonly state: QuestState }
  | { readonly save: string }
  | { readonly flag: string; readonly eq?: boolean };

export type VarTileLayer = 'walkable' | 'terrain';
export type VarTileValue = string | number;

export interface VarTileDiff {
  readonly x: number;
  readonly y: number;
  /** Inferred from from/to when omitted. */
  readonly layer?: VarTileLayer;
  readonly from?: VarTileValue;
  readonly to: VarTileValue;
}

export interface VarChunkDiff {
  readonly cx: number;
  readonly cy: number;
  readonly tiles: readonly VarTileDiff[];
}

export interface VarEntityPatch {
  readonly op: 'add' | 'remove' | 'update';
  readonly group?: VarEntityGroup;
  readonly id: string;
  readonly entity?: Record<string, unknown>;
}

export interface VarPortalPatch {
  readonly op: 'add' | 'remove' | 'update' | 'enable' | 'disable';
  readonly id: string;
  readonly entity?: Record<string, unknown>;
}

export interface VarRegionPatch {
  readonly op: 'add' | 'remove' | 'update';
  readonly id: string;
  readonly region?: Record<string, unknown>;
}

export interface VarPatch {
  readonly schema: typeof VAR_SCHEMA;
  readonly var_id: string;
  readonly map_id: string;
  readonly scope: VarScope;
  readonly priority: number;
  readonly when: VarWhen;
  readonly chunks: readonly VarChunkDiff[];
  readonly entities: readonly VarEntityPatch[];
  readonly portals: readonly VarPortalPatch[];
  readonly regions: readonly VarRegionPatch[];
  readonly meta: {
    readonly source: VarSource;
    readonly confidence: number;
    readonly version: number;
    readonly reason?: string;
  };
}

export interface VarSet {
  readonly map_id: string;
  readonly context: VarContext;
  readonly vars: readonly VarPatch[];
  readonly var_set_hash: HashString;
}

export class VarError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(code: string, path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'VarError';
    this.code = code;
    this.path = path;
  }
}

const VAR_ID = /^[a-z0-9][a-z0-9_.-]*$/;
const MAP_ID = /^[a-z0-9][a-z0-9_]*$/;
const QUEST_STATES = new Set<QuestState>(['not_started', 'in_progress', 'done', 'failed']);
const SCOPES = new Set<VarScope>(['quest', 'save']);
const SOURCES = new Set<VarSource>(['ai', 'human', 'import']);
const GROUPS = new Set<VarEntityGroup>([
  'spawns',
  'slots',
  'resources',
  'objectives',
  'pois',
  'hotspots',
  'hazards',
  'platforms',
  'pipes',
  'portals',
]);
const TERRAIN_VALUES = new Set(['void', 'floor', 'wall', '0', '1', '2']);
const WALKABLE_VALUES = new Set(['blocked', 'walkable', '0', '1']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new VarError('ERR_VAR_INVALID', path, message);
}

function integer(value: unknown, path: string, min = 0): number {
  if (!Number.isInteger(value) || (value as number) < min) {
    fail(path, `expected integer >= ${min}`);
  }
  return value as number;
}

function stringValue(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(path, 'expected non-empty string');
  }
  return value;
}

function parseWhen(value: unknown, path: string): VarWhen {
  if (!isRecord(value)) fail(path, 'when must be an object');
  const keys = Object.keys(value);
  if (keys.length === 0) fail(path, 'when must not be empty');
  const key = keys[0]!;
  if (key === 'all' || key === 'any' || key === 'not' || key === 'save') {
    if (keys.length !== 1) fail(path, 'when must have exactly one operator');
  }
  if (key === 'all' || key === 'any') {
    const list = value[key];
    if (!Array.isArray(list) || list.length === 0) fail(`${path}.${key}`, 'expected non-empty array');
    const parsed = list.map((item, index) => parseWhen(item, `${path}.${key}[${index}]`));
    return key === 'all' ? { all: parsed } : { any: parsed };
  }
  if (key === 'not') {
    return { not: parseWhen(value.not, `${path}.not`) };
  }
  if (key === 'quest') {
    if (keys.some((item) => item !== 'quest' && item !== 'state')) fail(path, 'quest condition only allows quest/state');
    const quest = stringValue(value.quest, `${path}.quest`);
    if (typeof value.state !== 'string' || !QUEST_STATES.has(value.state as QuestState)) {
      fail(`${path}.state`, 'expected not_started|in_progress|done|failed');
    }
    return { quest, state: value.state as QuestState };
  }
  if (key === 'save') {
    return { save: stringValue(value.save, `${path}.save`) };
  }
  if (key === 'flag') {
    if (keys.some((item) => item !== 'flag' && item !== 'eq')) fail(path, 'flag condition only allows flag/eq');
    if (value.eq !== undefined && typeof value.eq !== 'boolean') fail(`${path}.eq`, 'expected boolean');
    return {
      flag: stringValue(value.flag, `${path}.flag`),
      ...(value.eq === undefined ? {} : { eq: value.eq }),
    };
  }
  fail(path, `unknown when operator ${key}`);
}

function parseTileValue(
  value: unknown,
  layer: VarTileLayer,
  path: string,
): number {
  if (typeof value === 'number') {
    const max = layer === 'terrain' ? 2 : 1;
    if (!Number.isInteger(value) || value < 0 || value > max) {
      fail(path, `expected integer 0..${max}`);
    }
    return value;
  }
  if (typeof value !== 'string') fail(path, 'expected string or integer');
  if (layer === 'terrain') {
    const mapped: Record<string, number> = { void: 0, floor: 1, wall: 2 };
    if (value in mapped) return mapped[value]!;
    const numeric = Number(value);
    if (!Number.isInteger(numeric) || numeric < 0 || numeric > 2) {
      fail(path, 'expected void|floor|wall|0|1|2');
    }
    return numeric;
  }
  const mapped: Record<string, number> = { blocked: 0, walkable: 1 };
  if (value in mapped) return mapped[value]!;
  if (value !== '0' && value !== '1') fail(path, 'expected blocked|walkable|0|1');
  return Number(value);
}

function inferTileLayer(tile: Record<string, unknown>, path: string): VarTileLayer {
  if (tile.layer !== undefined) {
    if (tile.layer !== 'walkable' && tile.layer !== 'terrain') {
      fail(`${path}.layer`, 'expected walkable|terrain');
    }
    return tile.layer;
  }
  const values = [tile.from, tile.to].filter((value) => value !== undefined);
  const allTerrain = values.every(
    (value) => (typeof value === 'number' && value >= 0 && value <= 2) || TERRAIN_VALUES.has(String(value)),
  );
  const allWalkable = values.every(
    (value) => (typeof value === 'number' && value >= 0 && value <= 1) || WALKABLE_VALUES.has(String(value)),
  );
  if (allTerrain && !allWalkable) return 'terrain';
  if (allWalkable && !allTerrain) return 'walkable';
  fail(path, 'cannot infer tile layer; set layer explicitly');
}

function parseTileDiff(value: unknown, path: string): VarTileDiff {
  if (!isRecord(value)) fail(path, 'tile must be an object');
  const x = integer(value.x, `${path}.x`);
  const y = integer(value.y, `${path}.y`);
  if (x > 63 || y > 63) fail(path, 'tile coordinates must be local to a 64x64 chunk');
  const layer = inferTileLayer(value, path);
  const to = parseTileValue(value.to, layer, `${path}.to`);
  const from = value.from === undefined ? undefined : parseTileValue(value.from, layer, `${path}.from`);
  return { x, y, layer, ...(from === undefined ? {} : { from }), to };
}

function parseEntityGroup(value: unknown, path: string): VarEntityGroup {
  if (value === undefined) return 'pois';
  if (typeof value !== 'string' || !GROUPS.has(value as VarEntityGroup)) {
    fail(path, 'expected a known entity group');
  }
  return value as VarEntityGroup;
}

function parseEntity(
  value: unknown,
  id: string,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) fail(path, 'entity must be an object');
  if (value.id !== undefined && value.id !== id) fail(`${path}.id`, `entity id must match ${id}`);
  return { ...value, id };
}

function parseEntityPatch(value: unknown, path: string): VarEntityPatch {
  if (!isRecord(value)) fail(path, 'entity patch must be an object');
  const op = value.op;
  if (op !== 'add' && op !== 'remove' && op !== 'update') {
    fail(`${path}.op`, 'expected add|remove|update');
  }
  const id = stringValue(value.id, `${path}.id`);
  const group = parseEntityGroup(value.group, `${path}.group`);
  const entity =
    op === 'remove' ? undefined : parseEntity(value.entity, id, `${path}.entity`);
  return { op, group, id, ...(entity === undefined ? {} : { entity }) };
}

function parsePortalPatch(value: unknown, path: string): VarPortalPatch {
  if (!isRecord(value)) fail(path, 'portal patch must be an object');
  const op = value.op;
  if (op !== 'add' && op !== 'remove' && op !== 'update' && op !== 'enable' && op !== 'disable') {
    fail(`${path}.op`, 'expected add|remove|update|enable|disable');
  }
  const id = stringValue(value.id, `${path}.id`);
  const needsEntity = op === 'add' || op === 'update';
  const entity = needsEntity ? parseEntity(value.entity, id, `${path}.entity`) : undefined;
  if (op === 'enable' && value.entity !== undefined) {
    parseEntity(value.entity, id, `${path}.entity`);
  }
  return { op, id, ...(entity === undefined ? {} : { entity }) };
}

function parseRegionPatch(value: unknown, path: string): VarRegionPatch {
  if (!isRecord(value)) fail(path, 'region patch must be an object');
  const op = value.op;
  if (op !== 'add' && op !== 'remove' && op !== 'update') {
    fail(`${path}.op`, 'expected add|remove|update');
  }
  const id = stringValue(value.id, `${path}.id`);
  const region =
    op === 'remove' ? undefined : parseEntity(value.region, id, `${path}.region`);
  return { op, id, ...(region === undefined ? {} : { region }) };
}

export function parseVarPatch(value: unknown, expectedMapId?: string): VarPatch {
  if (!isRecord(value)) fail('$', 'VAR must be an object');
  if (value.schema !== VAR_SCHEMA) fail('schema', `expected ${VAR_SCHEMA}`);
  const varId = stringValue(value.var_id, 'var_id');
  if (!VAR_ID.test(varId)) fail('var_id', 'must match ^[a-z0-9][a-z0-9_.-]*$');
  const mapId = stringValue(value.map_id, 'map_id');
  if (!MAP_ID.test(mapId)) fail('map_id', 'must match ^[a-z0-9][a-z0-9_]*$');
  if (expectedMapId !== undefined && mapId !== expectedMapId) {
    fail('map_id', `does not match ${expectedMapId}`);
  }
  if (typeof value.scope !== 'string' || !SCOPES.has(value.scope as VarScope)) {
    fail('scope', 'first VAR version supports quest|save');
  }
  const priority = integer(value.priority, 'priority');
  const when = parseWhen(value.when, 'when');
  const chunksRaw = value.chunks ?? [];
  if (!Array.isArray(chunksRaw)) fail('chunks', 'expected array');
  const chunks: VarChunkDiff[] = chunksRaw.map((chunk, index) => {
    const path = `chunks[${index}]`;
    if (!isRecord(chunk)) fail(path, 'chunk must be an object');
    const cx = integer(chunk.cx, `${path}.cx`);
    const cy = integer(chunk.cy, `${path}.cy`);
    if (!Array.isArray(chunk.tiles) || chunk.tiles.length === 0) {
      fail(`${path}.tiles`, 'expected non-empty array');
    }
    return {
      cx,
      cy,
      tiles: chunk.tiles.map((tile, tileIndex) =>
        parseTileDiff(tile, `${path}.tiles[${tileIndex}]`),
      ),
    };
  });
  const entitiesRaw = value.entities ?? [];
  if (!Array.isArray(entitiesRaw)) fail('entities', 'expected array');
  const entities = entitiesRaw.map((item, index) =>
    parseEntityPatch(item, `entities[${index}]`),
  );
  const portalsRaw = value.portals ?? [];
  if (!Array.isArray(portalsRaw)) fail('portals', 'expected array');
  const portals = portalsRaw.map((item, index) =>
    parsePortalPatch(item, `portals[${index}]`),
  );
  const regionsRaw = value.regions ?? [];
  if (!Array.isArray(regionsRaw)) fail('regions', 'expected array');
  const regions = regionsRaw.map((item, index) =>
    parseRegionPatch(item, `regions[${index}]`),
  );
  if (!isRecord(value.meta)) fail('meta', 'meta must be an object');
  const meta = value.meta;
  if (typeof meta.source !== 'string' || !SOURCES.has(meta.source as VarSource)) {
    fail('meta.source', 'expected ai|human|import');
  }
  if (typeof meta.confidence !== 'number' || meta.confidence < 0 || meta.confidence > 1) {
    fail('meta.confidence', 'expected number 0..1');
  }
  const version = integer(meta.version, 'meta.version', 1);
  if (meta.reason !== undefined && typeof meta.reason !== 'string') {
    fail('meta.reason', 'expected string');
  }
  return {
    schema: VAR_SCHEMA,
    var_id: varId,
    map_id: mapId,
    scope: value.scope as VarScope,
    priority,
    when,
    chunks,
    entities,
    portals,
    regions,
    meta: {
      source: meta.source as VarSource,
      confidence: meta.confidence,
      version,
      ...(meta.reason === undefined ? {} : { reason: meta.reason }),
    },
  };
}

export function parseVarContext(value: unknown): VarContext {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) fail('context', 'expected object');
  const quests: Record<string, QuestState> = {};
  if (value.quests !== undefined) {
    if (!isRecord(value.quests)) fail('context.quests', 'expected object');
    for (const [id, state] of Object.entries(value.quests)) {
      if (typeof state !== 'string' || !QUEST_STATES.has(state as QuestState)) {
        fail(`context.quests.${id}`, 'expected not_started|in_progress|done|failed');
      }
      quests[id] = state as QuestState;
    }
  }
  const flags: Record<string, boolean> = {};
  if (value.flags !== undefined) {
    if (!isRecord(value.flags)) fail('context.flags', 'expected object');
    for (const [id, state] of Object.entries(value.flags)) {
      if (typeof state !== 'boolean') fail(`context.flags.${id}`, 'expected boolean');
      flags[id] = state;
    }
  }
  if (value.save !== undefined && (typeof value.save !== 'string' || value.save.length === 0)) {
    fail('context.save', 'expected non-empty string');
  }
  return {
    ...(Object.keys(quests).length === 0 ? {} : { quests }),
    ...(Object.keys(flags).length === 0 ? {} : { flags }),
    ...(value.save === undefined ? {} : { save: value.save }),
  };
}

export function evaluateWhen(when: VarWhen, context: VarContext): boolean {
  if ('all' in when) return when.all.every((item) => evaluateWhen(item, context));
  if ('any' in when) return when.any.some((item) => evaluateWhen(item, context));
  if ('not' in when) return !evaluateWhen(when.not, context);
  if ('quest' in when) return context.quests?.[when.quest] === when.state;
  if ('save' in when) return context.save === when.save;
  if ('flag' in when) return context.flags?.[when.flag] === (when.eq ?? true);
  return false;
}

function compareVar(a: VarPatch, b: VarPatch): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.var_id < b.var_id ? -1 : a.var_id > b.var_id ? 1 : 0;
}

export function selectActiveVars(
  mapId: string,
  patches: readonly VarPatch[],
  context: VarContext = {},
): VarSet {
  const vars = patches
    .filter((patch) => patch.map_id === mapId && evaluateWhen(patch.when, context))
    .sort(compareVar);
  return {
    map_id: mapId,
    context,
    vars,
    var_set_hash: varSetHash(mapId, vars),
  };
}

export function varSetHash(mapId: string, vars: readonly VarPatch[]): HashString {
  const projection = {
    schema: 'dsh-map/var-set/1',
    map_id: mapId,
    vars: [...vars].sort(compareVar).map((patch) => ({
      var_id: patch.var_id,
      scope: patch.scope,
      priority: patch.priority,
      when: patch.when,
      chunks: [...patch.chunks]
        .sort((a, b) => (a.cx !== b.cx ? a.cx - b.cx : a.cy - b.cy))
        .map((chunk) => ({
          cx: chunk.cx,
          cy: chunk.cy,
          tiles: [...chunk.tiles].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y)),
        })),
      entities: [...patch.entities].sort((a, b) => {
        const groupA = a.group ?? 'pois';
        const groupB = b.group ?? 'pois';
        return groupA !== groupB ? (groupA < groupB ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      }),
      portals: [...patch.portals].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      regions: [...patch.regions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      version: patch.meta.version,
    })),
  };
  return hashCanonical('dsh-map/var-set/1', projection);
}

export function assertNoVarConflicts(vars: readonly VarPatch[]): void {
  const seen = new Map<string, string>();
  const claim = (key: string, varId: string): void => {
    const previous = seen.get(key);
    if (previous !== undefined) {
      throw new VarError(
        'ERR_VAR_CONFLICT',
        key,
        `touched by both ${previous} and ${varId}`,
      );
    }
    seen.set(key, varId);
  };
  for (const patch of vars) {
    for (const chunk of patch.chunks) {
      for (const tile of chunk.tiles) {
        claim(
          `chunk:${chunk.cx}:${chunk.cy}:tile:${tile.layer ?? 'unknown'}:${tile.x}:${tile.y}`,
          patch.var_id,
        );
      }
    }
    for (const entity of patch.entities) {
      const group = entity.group ?? 'pois';
      claim(group === 'portals' ? `portal:${entity.id}` : `entity:${group}:${entity.id}`, patch.var_id);
    }
    for (const portal of patch.portals) claim(`portal:${portal.id}`, patch.var_id);
    for (const region of patch.regions) claim(`region:${region.id}`, patch.var_id);
  }
}
