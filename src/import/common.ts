import { bitboardStride } from '../map/bitboard.ts';
import { defaultProfile } from '../map/profile.ts';
import type { BaseMap, BinaryLayers, Entities, MapProfile, Pos, Region, SourceKind } from '../map/types.ts';
import { SCHEMA_ID } from '../map/types.ts';

export interface ImportOptions {
  id: string;
  name: string;
  game?: string;
  profile?: MapProfile;
  source?: SourceKind;
  confidence?: number;
}

export interface ImportResult {
  base: BaseMap;
  walkable?: Uint8Array;
  solid?: Uint8Array;
  terrain?: Uint8Array;
  warnings: string[];
}

const GAME_ID = /^[a-z0-9][a-z0-9_.-]*$/;

export function createBase(width: number, height: number, options: ImportOptions): BaseMap {
  const profile = options.profile ?? defaultProfile('grid2d');
  const game = options.game !== undefined && GAME_ID.test(options.game) ? options.game : 'unknown_game';
  return {
    schema: SCHEMA_ID,
    id: options.id,
    game,
    name: options.name,
    version: 1,
    hash: '',
    profile,
    chunk: {
      size: [64, 64],
      count: [Math.ceil(width / 64), Math.ceil(height / 64)],
    },
    coord: {
      type: profile.canonical,
      unit: 'tile',
      size: [width, height],
      origin: [0, 0],
      calibration: { type: 'none', matrix: [], rmse: 0, method: 'manual' },
    },
    layers: {},
    entities: {},
    rules: {
      fog: false,
      team_size: 1,
      build_grid: 1,
      movement: profile.movement,
      corner_cutting: false,
      gravity: profile.gravity,
      abilities: profile.abilities,
      interaction: profile.interaction,
    },
    meta: {
      status: 'draft',
      source: options.source ?? 'import',
      confidence: options.confidence ?? 0.9,
      verified_at: new Date().toISOString(),
      author: 'mapforge',
    },
    ext: {
      game: {
        name: options.game ?? game,
      },
    },
  };
}

export function attachBinaryLayers(base: BaseMap, layers: BinaryLayers): void {
  if (layers.walkable) {
    base.layers.walkable = {
      format: 'bitboard',
      path: 'chunks',
      chunked: true,
      stride: bitboardStride(base.chunk.size[0]),
    };
  }
  if (layers.solid) {
    base.layers.solid = {
      format: 'bitboard',
      path: 'chunks',
      chunked: true,
      stride: bitboardStride(base.chunk.size[0]),
    };
  }
  if (layers.terrain) {
    base.layers.terrain = { format: 'rle', path: 'chunks', chunked: true };
  }
  if (layers.ladders) {
    base.layers.ladders = {
      format: 'bitboard',
      path: 'chunks',
      chunked: true,
      stride: bitboardStride(base.chunk.size[0]),
    };
  }
}

export function parseBooleanGrid(
  rows: unknown,
  width: number,
  height: number,
  warnings: string[],
): Uint8Array {
  if (!Array.isArray(rows)) throw new Error('walkable must be an array of rows');
  if (rows.length !== height) {
    throw new Error(`walkable row count ${rows.length} does not match height ${height}`);
  }
  const out = new Uint8Array(width * height);
  rows.forEach((row, y) => {
    if (typeof row === 'string') {
      if (row.length !== width) {
        throw new Error(`walkable row ${y} length ${row.length} does not match width ${width}`);
      }
      for (let x = 0; x < width; x++) {
        const ch = row[x]!;
        if (ch === '1' || ch === '.' || ch === ' ') out[y * width + x] = 1;
        else if (ch === '0' || ch === '#' || ch === 'X' || ch === 'x') out[y * width + x] = 0;
        else {
          warnings.push(`row ${y} column ${x}: unknown tile '${ch}' treated as wall`);
          out[y * width + x] = 0;
        }
      }
      return;
    }
    if (Array.isArray(row)) {
      if (row.length !== width) {
        throw new Error(`walkable row ${y} length ${row.length} does not match width ${width}`);
      }
      row.forEach((value, x) => {
        if (value === 1 || value === '1' || value === true || value === '.') out[y * width + x] = 1;
        else if (value === 0 || value === '0' || value === false || value === '#') out[y * width + x] = 0;
        else {
          warnings.push(`row ${y} column ${x}: unknown tile '${String(value)}' treated as wall`);
          out[y * width + x] = 0;
        }
      });
      return;
    }
    throw new Error(`walkable row ${y} must be a string or array`);
  });
  return out;
}

export function clampPoint(point: Pos, width: number, height: number): Pos {
  return [
    Math.min(width - 1, Math.max(0, Math.trunc(point[0]))),
    Math.min(height - 1, Math.max(0, Math.trunc(point[1]))),
  ];
}

export function normalizeEntities(
  input: Partial<Entities> | undefined,
  prefix: { spawns: string; pois: string },
): { entities: Entities; warnings: string[] } {
  const warnings: string[] = [];
  const entities: Entities = {};
  let spawnIndex = 1;
  let poiIndex = 1;
  const seen = new Set<string>();

  const assignId = (entity: { id?: string }, fallbackPrefix: string, fallbackIndex: () => number): string => {
    let id = typeof entity.id === 'string' ? entity.id : '';
    if (!/^[A-Z][A-Z0-9_]*$/.test(id)) {
      const next = fallbackIndex();
      id = `${fallbackPrefix}${next}`;
      warnings.push(`entity missing valid id, assigned ${id}`);
    }
    if (seen.has(id)) {
      const next = fallbackIndex();
      const replacement = `${fallbackPrefix}${next}`;
      warnings.push(`duplicate entity id ${id}, renamed to ${replacement}`);
      id = replacement;
    }
    seen.add(id);
    return id;
  };

  if (input?.spawns) {
    entities.spawns = input.spawns.map((spawn) => {
      const id = assignId(spawn, prefix.spawns, () => spawnIndex++);
      return { ...spawn, id };
    });
  }
  if (input?.pois) {
    entities.pois = input.pois.map((poi) => {
      const id = assignId(poi, prefix.pois, () => poiIndex++);
      return { ...poi, id, kind: poi.kind ?? 'poi' };
    });
  }
  for (const key of ['slots', 'resources', 'objectives', 'hotspots', 'lanes', 'jump_links', 'hazards'] as const) {
    if (input?.[key] !== undefined) {
      (entities as Record<string, unknown>)[key] = input[key];
    }
  }
  return { entities, warnings };
}

export function normalizeRegions(regions: Region[] | undefined, width: number, height: number): Region[] | undefined {
  if (!regions) return undefined;
  return regions.map((region, index) => ({
    ...region,
    id: region.id ?? `R${index + 1}`,
    polygon: region.polygon.map((point) => clampPoint(point, width, height)),
  }));
}
