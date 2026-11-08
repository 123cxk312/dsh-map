import type { MapStore } from '../map/store.ts';
import { renderCard } from '../card/index.ts';
import { MapIndex } from '../query/index.ts';
import type { ToolConfig, ToolDefinition, ToolExec, ToolResult } from './definitions.ts';
import { OUTPUT_SCHEMA, renderResult } from './definitions.ts';
import {
  checkAborted,
  errorResult,
  integerArg,
  isToolResult,
  numberArg,
  pointArg,
  resolveMapId,
  stringArg,
  stringArrayArg,
  toErrorResult,
} from './helpers.ts';

const MAP_OPS = ['status', 'list', 'card', 'near', 'search', 'where'] as const;

async function listMaps(store: MapStore): Promise<ToolResult> {
  const listed = await store.listWithStatus();
  const maps = listed.maps;
  if (maps.length === 0) {
    if (listed.degraded) {
      return errorResult(
        listed.error?.code ?? 'MAP_STORE_DEGRADED',
        listed.error?.message ?? 'map store is degraded',
      );
    }
    return errorResult('NO_MAPS', 'map store is empty', 'map({op:"list"})');
  }
  const lines = maps.map(
    (map) => `${map.id} v${map.version} ${map.status} ${map.size[0]}x${map.size[1]} ${map.name}`,
  );
  return {
    text: `MAPS ${maps.length}${listed.degraded ? ' DEGRADED' : ''}\n${lines.join('\n')}`,
    meta: {
      maps: maps.map((map) => ({
        id: map.id,
        name: map.name,
        game: map.game,
        version: map.version,
        status: map.status,
        size: map.size,
      })),
      ...(listed.degraded
        ? { degraded: true, error: listed.error ?? null }
        : {}),
    },
  };
}

async function statusMap(store: MapStore, mapId: string): Promise<ToolResult> {
  const loaded = await store.load(mapId);
  const base = loaded.base;
  return {
    text: `MAP ${base.id} v${base.version} ${base.meta.status} ${base.coord.size[0]}x${base.coord.size[1]} ${base.profile.movement}`,
    meta: {
      map_id: base.id,
      version: base.version,
      status: base.meta.status,
      size: base.coord.size,
      hash: base.hash,
      movement: base.profile.movement,
      perspective: base.profile.perspective,
      coord: {
        type: base.coord.type,
        unit: base.coord.unit,
        size: base.coord.size,
        origin: base.coord.origin,
        ...(base.coord.screen === undefined ? {} : { screen: base.coord.screen }),
        ...(base.coord.calibration === undefined
          ? {}
          : {
              calibration: {
                type: base.coord.calibration.type,
                rmse: base.coord.calibration.rmse,
                matrix: base.coord.calibration.matrix,
              },
            }),
      },
    },
  };
}

async function card(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const scope = stringArg(input.scope) ?? 'brief';
  if (scope !== 'brief' && scope !== 'full' && scope !== 'region') {
    return errorResult('BAD_REQUEST', `unknown card scope: ${scope}`, 'map({op:"card", scope:"brief"})');
  }
  const loaded = await store.load(mapId);
  const focus = pointArg(input.focus);
  const regionId = stringArg(input.region);
  const text = renderCard(loaded, {
    scope,
    ...(focus === undefined ? {} : { focus }),
    ...(regionId === undefined ? {} : { regionId }),
  });
  return {
    text,
    meta: { map_id: loaded.base.id, version: loaded.base.version, hash: loaded.base.hash, scope },
  };
}

async function near(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const at = pointArg(input.at);
  if (at === undefined) return errorResult('BAD_REQUEST', 'at is required', 'map({op:"near", at:"P1", radius:8})');
  const radius = numberArg(input.radius) ?? 8;
  if (radius < 0) return errorResult('BAD_REQUEST', 'radius must be non-negative');
  const k = integerArg(input.k) ?? 5;
  if (k < 1) return errorResult('BAD_REQUEST', 'k must be a positive integer');
  const loaded = await store.load(mapId);
  const index = new MapIndex(loaded);
  const resolved = index.resolve(at);
  const results = index.near(at, radius, stringArrayArg(input.kinds), k);
  const lines = results.map((entity) => {
    const name = entity.name === undefined ? '' : ` "${entity.name}"`;
    return `${entity.id} ${entity.kind}${name} (${entity.pos[0]},${entity.pos[1]}) d=${entity.distance.toFixed(1)}`;
  });
  return {
    text: `NEAR ${loaded.base.id} ${resolved.label} r=${radius}\n${lines.join('\n')}`,
    meta: {
      map_id: loaded.base.id,
      at: resolved.pos,
      results: results.map((entity) => ({
        id: entity.id,
        group: entity.group,
        kind: entity.kind,
        name: entity.name,
        pos: entity.pos,
        distance: entity.distance,
      })),
    },
  };
}

async function search(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const query = stringArg(input.q);
  if (query === undefined) return errorResult('BAD_REQUEST', 'q is required', 'map({op:"search", q:"shop"})');
  const k = integerArg(input.k) ?? 5;
  if (k < 1) return errorResult('BAD_REQUEST', 'k must be a positive integer');
  const loaded = await store.load(mapId);
  const results = new MapIndex(loaded).search(query, k);
  const lines = results.map((entity) => {
    const name = entity.name === undefined ? '' : ` "${entity.name}"`;
    const kind = entity.kind === entity.group ? '' : ` ${entity.kind}`;
    return `${entity.id} ${entity.group}${kind}${name} (${entity.pos[0]},${entity.pos[1]})`;
  });
  return {
    text: `SEARCH ${loaded.base.id} "${query}"\n${lines.join('\n')}`,
    meta: {
      map_id: loaded.base.id,
      query,
      results: results.map((entity) => ({
        id: entity.id,
        group: entity.group,
        kind: entity.kind,
        name: entity.name,
        pos: entity.pos,
      })),
    },
  };
}

async function where(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const at = pointArg(input.at);
  if (at === undefined) return errorResult('BAD_REQUEST', 'at is required', 'map({op:"where", at:"P1"})');
  const loaded = await store.load(mapId);
  const resolved = new MapIndex(loaded).resolve(at);
  const kind = resolved.entity === undefined ? '' : ` kind=${resolved.entity.kind}`;
  const coord = `(${resolved.pos[0]},${resolved.pos[1]})`;
  const label = resolved.label === coord ? '' : `${resolved.label} `;
  return {
    text: `AT ${label}${coord} map=${loaded.base.id}${kind}`,
    meta: {
      map_id: loaded.base.id,
      label: resolved.label,
      pos: resolved.pos,
      ...(resolved.entity === undefined
        ? {}
        : { id: resolved.entity.id, group: resolved.entity.group, kind: resolved.entity.kind }),
    },
  };
}

export async function handleMap(
  args: unknown,
  store: MapStore,
  config: ToolConfig = {},
  exec: ToolExec = {},
): Promise<ToolResult> {
  checkAborted(exec);
  const input = (args !== null && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const scopedStore = store.withContext(exec);
  const op = stringArg(input.op) ?? 'status';
  try {
    store = scopedStore;
    if (op === 'list') return await listMaps(store);
    if (op === 'status') {
      const requested = stringArg(input.map_id);
      if (requested === undefined && config.defaultMap !== undefined) {
        const mapId = await resolveMapId(store, undefined, config);
        if (!isToolResult(mapId)) return await statusMap(store, mapId);
      }
      if (requested === undefined) return await listMaps(store);
      const mapId = await resolveMapId(store, requested, config);
      if (isToolResult(mapId)) return mapId;
      return await statusMap(store, mapId);
    }
    if (op === 'card') return await card(store, config, input);
    if (op === 'near') return await near(store, config, input);
    if (op === 'search') return await search(store, config, input);
    if (op === 'where') return await where(store, config, input);
    return errorResult('BAD_REQUEST', `unknown map op: ${op}`, `map({op:"${MAP_OPS[0]}"})`);
  } catch (error) {
    return toErrorResult(error);
  }
}

export function createMapDefinition(store: MapStore, config: ToolConfig = {}): ToolDefinition {
  return {
    name: 'map',
    description:
      'Query the external 2D map database. Ops: status|list|card|near|search|where. Prefer card(brief) and near; never request the whole map. Returns short text plus structured meta.',
    parameters: {
      op: {
        type: 'string',
        required: true,
        enum: [...MAP_OPS],
        description: 'status (current map or list), list, card (Map Card), near, search, where.',
      },
      map_id: { type: 'string', description: 'Map id. Omitted when the store has exactly one map.' },
      scope: { type: 'string', enum: ['brief', 'full', 'region'], description: 'Card scope.' },
      focus: { type: 'string', description: 'Entity id or "x,y" used to order card entries.' },
      region: { type: 'string', description: 'Region id for scope=region.' },
      at: { type: 'string', description: 'Entity id or "x,y".' },
      radius: { type: 'number', description: 'Near radius in tiles. Default 8.' },
      kinds: { type: 'array', items: { type: 'string' }, description: 'Filter by kind/group.' },
      k: { type: 'integer', description: 'Maximum results. Default 5.' },
      q: { type: 'string', description: 'Search id, name or kind.' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    execute: (args, exec) => handleMap(args, store, config, exec),
  };
}
