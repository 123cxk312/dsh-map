import type { MapStore } from '../map/store.ts';
import { renderCard } from '../card/index.ts';
import type { VarContext } from '../map/var.ts';
import { parseVarContext } from '../map/var.ts';
import { loadWorldSnapshot, worldPlayerRef } from '../map/world.ts';
import { MapIndex } from '../query/index.ts';
import type { RenderViewId } from '../view/types.ts';
import type { ToolConfig, ToolDefinition, ToolExec, ToolResult } from './definitions.ts';
import { OUTPUT_SCHEMA, renderResult } from './definitions.ts';
import { handleImage } from './image.ts';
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

const MAP_OPS = ['status', 'list', 'card', 'near', 'search', 'where', 'build'] as const;
const CARD_VIEWS: readonly RenderViewId[] = [
  'top_down',
  'isometric',
  'hex',
  'side_view',
  'grid_fp',
  'point_click',
];

function contextArg(input: Record<string, unknown>): VarContext | undefined {
  return input.context === undefined ? undefined : parseVarContext(input.context);
}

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

async function statusMap(
  store: MapStore,
  mapId: string,
  context?: VarContext,
): Promise<ToolResult> {
  const snapshot = await loadWorldSnapshot(store, mapId, {
    ...(context === undefined ? {} : { context }),
  });
  const base = snapshot.base;
  const dynText =
    snapshot.dyn === undefined
      ? ' | dyn none'
      : ` | dyn rev=${snapshot.dyn.state.rev} player=${snapshot.player?.actor.id ?? 'none'}@${snapshot.player?.actor.pos.join(',') ?? 'n/a'} actors=${snapshot.summary.actors}`;
  return {
    text: `MAP ${base.id} v${base.version} ${base.meta.status} ${base.coord.size[0]}x${base.coord.size[1]} ${base.profile.movement}${dynText}`,
    meta: {
      map_id: base.id,
      version: base.version,
      status: base.meta.status,
      size: base.coord.size,
      hash: base.hash,
      ...(snapshot.var_set_hash === undefined ? {} : { var_set_hash: snapshot.var_set_hash }),
      movement: base.profile.movement,
      perspective: base.profile.perspective,
      dyn:
        snapshot.dyn === undefined
          ? null
          : {
              rev: snapshot.dyn.state.rev,
              dyn_hash: snapshot.dyn.state.dyn_hash ?? null,
              players: snapshot.summary.players,
              actors: snapshot.summary.actors,
              active: snapshot.summary.active,
              last_known: snapshot.summary.last_known,
              expired: snapshot.summary.expired,
              player:
                snapshot.player === undefined
                  ? null
                  : {
                      id: snapshot.player.actor.id,
                      pos: snapshot.player.actor.pos,
                      state: snapshot.player.state,
                      conf: snapshot.player.conf,
                    },
            },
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
  context?: VarContext,
): Promise<ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const scope = stringArg(input.scope) ?? 'brief';
  if (scope !== 'brief' && scope !== 'full' && scope !== 'region') {
    return errorResult('BAD_REQUEST', `unknown card scope: ${scope}`, 'map({op:"card", scope:"brief"})');
  }
  const snapshot = await loadWorldSnapshot(store, mapId, {
    ...(context === undefined ? {} : { context }),
  });
  // Default the focus to the player (or the first spawn) so a card read without an explicit point still sorts
  // by "near me". `worldPlayerRef` returns an id, not a position: `renderCard` then resolves it to both a point
  // and a label, which is what makes `focus=C1` show up instead of `focus=(1,1)`.
  const focus = pointArg(input.focus) ?? worldPlayerRef(snapshot);
  const regionId = stringArg(input.region);
  const view = stringArg(input.view);
  if (view !== undefined && !CARD_VIEWS.includes(view as RenderViewId)) {
    return errorResult(
      'BAD_REQUEST',
      `unknown card view: ${view}`,
      'map({op:"card", view:"' + CARD_VIEWS.join('|') + '"})',
    );
  }
  const text = renderCard(snapshot.map, {
    scope,
    ...(focus === undefined ? {} : { focus }),
    ...(regionId === undefined ? {} : { regionId }),
    ...(view === undefined ? {} : { view: view as RenderViewId }),
    ...(snapshot.dyn === undefined
      ? {}
      : {
          dyn: {
            rev: snapshot.dyn.state.rev,
            ...(snapshot.dyn.state.dyn_hash === undefined
              ? {}
              : { dyn_hash: snapshot.dyn.state.dyn_hash }),
            facts: snapshot.facts,
          },
        }),
  });
  return {
    text,
    meta: {
      map_id: snapshot.base.id,
      version: snapshot.base.version,
      hash: snapshot.base.hash,
      scope,
      ...(snapshot.dyn === undefined
        ? { dyn_hash: null }
        : { dyn_hash: snapshot.dyn.state.dyn_hash ?? null }),
    },
  };
}

async function near(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const at = pointArg(input.at);
  if (at === undefined) return errorResult('BAD_REQUEST', 'at is required', 'map({op:"near", at:"P1", radius:8})');
  const radius = numberArg(input.radius) ?? 8;
  if (radius < 0) return errorResult('BAD_REQUEST', 'radius must be non-negative');
  const k = integerArg(input.k) ?? 5;
  if (k < 1) return errorResult('BAD_REQUEST', 'k must be a positive integer');
  const snapshot = await loadWorldSnapshot(store, mapId, {
    ...(context === undefined ? {} : { context }),
  });
  const index = new MapIndex(snapshot.map, { dyn: snapshot.facts });
  const resolved = index.resolve(at);
  const results = index.near(at, radius, stringArrayArg(input.kinds), k);
  const lines = results.map((entity) => {
    const name = entity.name === undefined ? '' : ` "${entity.name}"`;
    const runtime = entity.dyn === true ? ` [${entity.state ?? 'current'} conf=${(entity.conf ?? 1).toFixed(2)}]` : '';
    return `${entity.id} ${entity.kind}${name} (${entity.pos[0]},${entity.pos[1]}) d=${entity.distance.toFixed(1)}${runtime}`;
  });
  return {
    text: `NEAR ${snapshot.base.id} ${resolved.label} r=${radius}\n${lines.join('\n')}`,
    meta: {
      map_id: snapshot.base.id,
      at: resolved.pos,
      results: results.map((entity) => ({
        id: entity.id,
        group: entity.group,
        kind: entity.kind,
        ...(entity.name === undefined ? {} : { name: entity.name }),
        pos: entity.pos,
        distance: entity.distance,
        ...(entity.dyn === true
          ? {
              dyn: true,
              state: entity.state,
              conf: entity.conf,
              ...(entity.blocking === true ? { blocking: true } : {}),
            }
          : {}),
      })),
    },
  };
}

async function search(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const query = stringArg(input.q);
  if (query === undefined) return errorResult('BAD_REQUEST', 'q is required', 'map({op:"search", q:"shop"})');
  const k = integerArg(input.k) ?? 5;
  if (k < 1) return errorResult('BAD_REQUEST', 'k must be a positive integer');
  const snapshot = await loadWorldSnapshot(store, mapId, {
    ...(context === undefined ? {} : { context }),
  });
  const results = new MapIndex(snapshot.map, { dyn: snapshot.facts }).search(query, k);
  const lines = results.map((entity) => {
    const name = entity.name === undefined ? '' : ` "${entity.name}"`;
    const kind = entity.kind === entity.group ? '' : ` ${entity.kind}`;
    const runtime = entity.dyn === true ? ` [${entity.state ?? 'current'}]` : '';
    return `${entity.id} ${entity.group}${kind}${name} (${entity.pos[0]},${entity.pos[1]})${runtime}`;
  });
  return {
    text: `SEARCH ${snapshot.base.id} "${query}"\n${lines.join('\n')}`,
    meta: {
      map_id: snapshot.base.id,
      query,
      results: results.map((entity) => ({
        id: entity.id,
        group: entity.group,
        kind: entity.kind,
        ...(entity.name === undefined ? {} : { name: entity.name }),
        pos: entity.pos,
        ...(entity.dyn === true ? { dyn: true, state: entity.state, conf: entity.conf } : {}),
      })),
    },
  };
}

async function where(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const at = pointArg(input.at);
  if (at === undefined) return errorResult('BAD_REQUEST', 'at is required', 'map({op:"where", at:"P1"})');
  const snapshot = await loadWorldSnapshot(store, mapId, {
    ...(context === undefined ? {} : { context }),
  });
  const resolved = new MapIndex(snapshot.map, { dyn: snapshot.facts }).resolve(at);
  const kind = resolved.entity === undefined ? '' : ` kind=${resolved.entity.kind}`;
  const runtime =
    resolved.entity?.dyn === true ? ` dyn=${resolved.entity.state ?? 'current'}` : '';
  const coord = `(${resolved.pos[0]},${resolved.pos[1]})`;
  const label =
    resolved.entity !== undefined
      ? `${resolved.label} `
      : resolved.label === coord
        ? ''
        : `${resolved.label} cell=`;
  return {
    text: `AT ${label}${coord} map=${snapshot.base.id}${kind}${runtime}`,
    meta: {
      map_id: snapshot.base.id,
      label: resolved.label,
      pos: resolved.pos,
      ...(resolved.entity === undefined
        ? {}
        : {
            id: resolved.entity.id,
            group: resolved.entity.group,
            kind: resolved.entity.kind,
            ...(resolved.entity.synthetic === true ? { synthetic: true } : {}),
            ...(resolved.entity.dyn === true
              ? { dyn: true, state: resolved.entity.state, conf: resolved.entity.conf }
              : {}),
          }),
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
    const context = contextArg(input);
    if (op === 'list') return await listMaps(store);
    if (op === 'status') {
      const requested = stringArg(input.map_id);
      if (requested === undefined && config.defaultMap !== undefined) {
        const mapId = await resolveMapId(store, undefined, config);
        if (!isToolResult(mapId)) return await statusMap(store, mapId, context);
      }
      if (requested === undefined) return await listMaps(store);
      const mapId = await resolveMapId(store, requested, config);
      if (isToolResult(mapId)) return mapId;
      return await statusMap(store, mapId, context);
    }
    if (op === 'card') return await card(store, config, input, context);
    if (op === 'near') return await near(store, config, input, context);
    if (op === 'search') return await search(store, config, input, context);
    if (op === 'where') return await where(store, config, input, context);
    if (op === 'build') return await handleImage({ ...input, op: 'build' }, store, config, exec);
    return errorResult('BAD_REQUEST', `unknown map op: ${op}`, `map({op:"${MAP_OPS[0]}"})`);
  } catch (error) {
    return toErrorResult(error);
  }
}

export function createMapDefinition(store: MapStore, config: ToolConfig = {}): ToolDefinition {
  return {
    name: 'map',
    description:
      'Query the external 2D map database as a BASE+VAR+DYN WorldSnapshot. Ops: status|list|card|near|search|where|build. Prefer card(brief) and near; never request the whole map. Returns short text plus structured meta.',
    parameters: {
      op: {
        type: 'string',
        required: true,
        enum: [...MAP_OPS],
        description: 'status (current map or list), list, card (Map Card), near, search, where, build (screenshots).',
      },
      map_id: { type: 'string', description: 'Map id. Omitted when the store has exactly one map.' },
      scope: { type: 'string', enum: ['brief', 'full', 'region'], description: 'Card scope.' },
      focus: { type: 'string', description: 'Entity id or "x,y" used to order card entries.' },
      region: { type: 'string', description: 'Region id for scope=region.' },
      view: {
        type: 'string',
        enum: [...CARD_VIEWS],
        description: 'Card VIEW line override: top_down|isometric|hex|side_view|grid_fp|point_click.',
      },
      at: { type: 'string', description: 'Entity id or "x,y".' },
      radius: { type: 'number', description: 'Near radius in tiles. Default 8.' },
      kinds: { type: 'array', items: { type: 'string' }, description: 'Filter by kind/group.' },
      k: { type: 'integer', description: 'Maximum results. Default 5.' },
      q: { type: 'string', description: 'Search id, name or kind.' },
      input_dir: { type: 'string', description: 'op=build: screenshot directory.' },
      pattern: { type: 'string', description: 'op=build: glob for screenshot filenames. Default *.png.' },
      stitched: { type: 'string', description: 'op=build: pre-stitched image path.' },
      name: { type: 'string', description: 'op=build: map display name.' },
      game: { type: 'string', description: 'op=build: stable game id.' },
      game_name: { type: 'string', description: 'op=build: human-readable game name.' },
      tile: { type: 'string', description: 'op=build: tile size in pixels or auto.' },
      characters: {
        type: 'string',
        description:
          'op=build: character seeds "C1:player:7,6" (tile) or "C2:npc:screen:510,447".',
      },
      no_characters: { type: 'boolean', description: 'op=build: disable character detection.' },
      max_shift: { type: 'number', description: 'op=build: maximum screenshot shift in pixels.' },
      no_crop: { type: 'boolean', description: 'op=build: keep the full stitched canvas.' },
      dedup: { type: 'number', description: 'op=build: perceptual dedup percent (0 or 50-100).' },
      source_scale: { type: 'number', description: 'op=build: source pixel scale.' },
      context: {
        type: 'object',
        additionalProperties: true,
        description: 'Optional VAR context: {quests, save, flags}. Activates BASE+VAR+DYN WorldSnapshot reads.',
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    execute: (args, exec) => handleMap(args, store, config, exec),
  };
}
