import type { Entities, MapProfile, Region } from '../map/types.ts';
import {
  attachBinaryLayers,
  createBase,
  normalizeEntities,
  normalizeRegions,
  parseBooleanGrid,
} from './common.ts';
import type { ImportOptions, ImportResult } from './common.ts';

interface JsonMapSpec {
  id?: string;
  name?: string;
  game?: string;
  width?: number;
  height?: number;
  walkable: unknown;
  terrain?: number[];
  profile?: MapProfile;
  entities?: Partial<Entities>;
  regions?: Region[];
  confidence?: number;
  ext?: Record<string, unknown>;
}

function inferSize(rows: unknown): { width: number; height: number } {
  if (!Array.isArray(rows)) throw new Error('JSON map requires walkable rows or width/height');
  const first = rows[0];
  if (typeof first === 'string') return { width: first.length, height: rows.length };
  if (Array.isArray(first)) return { width: first.length, height: rows.length };
  throw new Error('walkable rows must be strings or arrays');
}

export function importJson(text: string, options: ImportOptions): ImportResult {
  const warnings: string[] = [];
  let spec: JsonMapSpec;
  try {
    spec = JSON.parse(text) as JsonMapSpec;
  } catch (error) {
    throw new Error(`invalid JSON: ${(error as Error).message}`);
  }
  if (!spec || typeof spec !== 'object') throw new Error('JSON map must be an object');

  let rows: unknown = spec.walkable;
  if (Array.isArray(rows) && rows.length > 0 && typeof rows[0] === 'number') {
    const flat = rows as number[];
    const width = spec.width;
    const height = spec.height;
    if (!width || !height || width * height !== flat.length) {
      throw new Error('flat walkable requires width/height matching its length');
    }
    rows = Array.from({ length: height }, (_, y) => flat.slice(y * width, (y + 1) * width));
  }

  const inferred = inferSize(rows);
  const width = spec.width ?? inferred.width;
  const height = spec.height ?? inferred.height;
  if (width !== inferred.width || height !== inferred.height) {
    throw new Error(`declared size ${width}x${height} does not match walkable ${inferred.width}x${inferred.height}`);
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('width and height must be positive integers');
  }

  const walkable = parseBooleanGrid(rows, width, height, warnings);
  let terrain: Uint8Array | undefined;
  if (spec.terrain) {
    if (spec.terrain.length !== width * height) {
      throw new Error(`terrain length ${spec.terrain.length} does not match ${width}x${height}`);
    }
    terrain = Uint8Array.from(spec.terrain);
  }

  const profile = spec.profile ?? options.profile;
  const base = createBase(width, height, {
    ...options,
    name: options.name || spec.name || options.id,
    game: options.game ?? spec.game,
    profile,
    confidence: spec.confidence ?? options.confidence,
  });
  attachBinaryLayers(base, { walkable, terrain });

  if (spec.entities) {
    const normalized = normalizeEntities(spec.entities, { spawns: 'S', pois: 'P' });
    base.entities = normalized.entities;
    warnings.push(...normalized.warnings);
  }
  const regions = normalizeRegions(spec.regions, width, height);
  if (regions) base.layers.regions = regions;
  if (spec.ext) base.ext = spec.ext;
  return { base, walkable, terrain, warnings };
}
