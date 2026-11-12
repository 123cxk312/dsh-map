import type { MapStore } from '../map/store.ts';
import { buildImageMap, parseCharacterSeeds } from '../image/build.ts';
import type { ToolConfig, ToolDefinition, ToolExec, ToolResult } from './definitions.ts';
import { OUTPUT_SCHEMA, renderResult } from './definitions.ts';
import {
  booleanArg,
  checkAborted,
  errorResult,
  stringArg,
  toErrorResult,
} from './helpers.ts';

const IMAGE_OPS = ['build'] as const;

function parseTileSize(value: unknown): number | 'auto' | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (text === 'auto' || text.length === 0) return 'auto';
  const parsed = Number(text);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

async function build(
  args: Record<string, unknown>,
  store: MapStore,
  exec: ToolExec,
): Promise<ToolResult> {
  checkAborted(exec);
  const mapId = stringArg(args.map_id);
  if (mapId === undefined) {
    return errorResult('BAD_REQUEST', 'map_id is required', 'map({op:"build", map_id:"...", input_dir:"..."})');
  }
  const inputDir = stringArg(args.input_dir);
  const stitched = stringArg(args.stitched);
  if (inputDir === undefined && stitched === undefined) {
    return errorResult('BAD_REQUEST', 'input_dir or stitched is required', 'map({op:"build", map_id:"...", input_dir:"..."})');
  }
  const charactersSpec = stringArg(args.characters);
  const tileSize = parseTileSize(args.tile);
  if (args.tile !== undefined && tileSize === undefined) {
    return errorResult('BAD_REQUEST', 'tile must be auto or a positive integer');
  }
  const result = await buildImageMap({
    id: mapId,
    name: stringArg(args.name) ?? mapId,
    game: stringArg(args.game),
    gameName: stringArg(args.game_name),
    inputDir,
    pattern: stringArg(args.pattern) ?? '*.png',
    stitchedPath: stitched,
    tileSize,
    characters: booleanArg(args.no_characters) === true ? false : true,
    characterSeeds: parseCharacterSeeds(charactersSpec),
    outDir: store.root,
    maxShift: typeof args.max_shift === 'number' ? args.max_shift : undefined,
    cropToContent: booleanArg(args.no_crop) === true ? false : true,
    dedupPercent: typeof args.dedup === 'number' ? args.dedup : undefined,
    sourceScale: typeof args.source_scale === 'number' ? args.source_scale : undefined,
    signal: exec.signal,
    safeFs: store.safeFs,
    context: exec,
  }).finally(() => {
    if (exec.callId !== undefined) store.safeFs.release(exec.callId);
  });
  const characters = result.base.entities.pois?.map((poi) => `${poi.id} ${poi.kind} (${poi.pos[0]},${poi.pos[1]})`) ?? [];
  const player = result.dyn?.actors.find((actor) => actor.kind === 'player');
  const text = [
    `BUILT ${result.base.id} v${result.base.version} ${result.base.coord.size[0]}x${result.base.coord.size[1]}`,
    `IMAGE ${result.manifest.renders.withCharacters}`,
    `TILE ${result.manifest.tileSize} origin=${result.manifest.origin[0]},${result.manifest.origin[1]}`,
    `CALIBRATION ${result.base.coord.calibration?.type ?? 'none'} screen=${result.base.coord.screen?.join('x') ?? 'none'} rmse=${result.base.coord.calibration?.rmse ?? 0}`,
    `FILLED ${result.manifest.coverage.canvas.toFixed(3)} CONTENT ${result.manifest.coverage.content.toFixed(3)} WALKABLE ${result.manifest.coverage.walkable.toFixed(3)}`,
    `TEXTURES ${result.manifest.uniqueTextures ?? '?'}/${result.manifest.rawTextures ?? '?'} merged=${result.manifest.mergedTextures ?? 0} audit=${result.manifest.dedupAuditPairs ?? 0}`,
    `CROP ${result.manifest.sourceBounds?.join(',') ?? 'none'}`,
    characters.length > 0 ? `CHARACTERS ${characters.join('; ')}` : 'CHARACTERS none',
    player === undefined
      ? 'PLAYER none'
      : `PLAYER ${player.id} (${player.pos[0]},${player.pos[1]}) dyn=${result.dyn?.dyn_hash ?? 'none'}`,
    `TIME ${Math.round(result.timings.total ?? 0)}ms`,
    ...result.warnings.map((warning) => `W ${warning}`),
  ].join('\n');
  return {
    text,
    meta: {
      code: 'OK',
      map_id: result.base.id,
      version: result.base.version,
      image_path: `${result.base.id}/${result.manifest.renders.withCharacters}`,
      visual_json: `${result.base.id}/visual.json`,
      visual_bin: `${result.base.id}/visual.bin`,
      visual_png: `${result.base.id}/visual.png`,
      tile_size: result.manifest.tileSize,
      origin: result.manifest.origin,
      screen: result.base.coord.screen,
      calibration: result.base.coord.calibration,
      coverage: result.manifest.coverage,
      content_coverage: result.manifest.coverage.content,
      walkable_coverage: result.manifest.coverage.walkable,
      source_bounds: result.manifest.sourceBounds,
      raw_textures: result.manifest.rawTextures,
      unique_textures: result.manifest.uniqueTextures,
      merged_textures: result.manifest.mergedTextures,
      dedup_audit_pairs: result.manifest.dedupAuditPairs,
      characters: result.manifest.characters.map((record) => ({
        id: record.id,
        kind: record.kind,
        pos: record.pos,
        coord_source: record.source?.kind === 'seed' ? (record.source.coords ?? 'tile') : 'detected',
        pixel: record.source?.pixel,
      })),
      player:
        player === undefined
          ? null
          : {
              id: player.id,
              kind: player.kind,
              pos: player.pos,
              sprite: player.sprite?.file ?? null,
            },
      dyn_hash: result.dyn?.dyn_hash ?? null,
      timings: result.timings,
    },
  };
}

export async function handleImage(
  args: unknown,
  store: MapStore,
  _config: ToolConfig = {},
  exec: ToolExec = {},
): Promise<ToolResult> {
  const input = (args !== null && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const op = stringArg(input.op) ?? 'build';
  try {
    checkAborted(exec);
    if (op === 'build') return await build(input, store, exec);
    return errorResult('BAD_REQUEST', `unknown image op: ${op}`, `map({op:"${IMAGE_OPS[0]}"})`);
  } catch (error) {
    return toErrorResult(error);
  }
}

export function createImageDefinition(store: MapStore, config: ToolConfig = {}): ToolDefinition {
  // Retained only for callers that still construct the standalone definition;
  // the plugin registers `map` / `nav` and routes op:"build" to handleImage.
  return {
    name: 'map',
    description:
      'Build a structured 2D map and images from screenshots. Ops: build. Generates base.json + walkable.bin + visual.json + visual.bin + visual.png + map.characters.png (terrain and characters).',
    parameters: {
      op: {
        type: 'string',
        required: true,
        enum: [...IMAGE_OPS],
        description: 'build.',
      },
      map_id: { type: 'string', description: 'Target map id, e.g. rpg_dungeon_2.' },
      input_dir: { type: 'string', description: 'Screenshot directory. Omit when using stitched.' },
      pattern: { type: 'string', description: 'Glob for screenshot filenames. Default *.png.' },
      stitched: { type: 'string', description: 'Optional pre-stitched image path.' },
      name: { type: 'string', description: 'Map display name. Defaults to map_id.' },
      game: { type: 'string', description: 'Stable game id, e.g. rpg_maker_vxace_dungeon.' },
      game_name: { type: 'string', description: 'Human-readable game name.' },
      tile: { type: 'string', description: 'Tile size in pixels or auto. Default auto.' },
      characters: {
        type: 'string',
        description:
          'Optional character seeds: "C1:player:7,6" (tile) or "C2:npc:screen:510,447" (canvas pixels).',
      },
      no_characters: { type: 'boolean', description: 'Disable character detection.' },
      max_shift: { type: 'number', description: 'Maximum screenshot shift in pixels. Default 960.' },
      no_crop: { type: 'boolean', description: 'Keep the full stitched canvas instead of cropping to content bounds.' },
      dedup: {
        type: 'number',
        description:
          'Perceptual dedup similarity percent (0 or 50-100). Default 95; 0 disables perceptual merging.',
      },
      source_scale: { type: 'number', description: 'Source pixel scale, e.g. 2 for a 2x-scaled game window.' },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    execute: (args, exec) => handleImage(args, store, config, exec),
  };
}
