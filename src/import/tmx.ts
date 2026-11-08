import { gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';
import type { Poi, Pos, Spawn } from '../map/types.ts';
import { attachBinaryLayers, clampPoint, createBase } from './common.ts';
import type { ImportOptions, ImportResult } from './common.ts';

export interface TmxOptions extends ImportOptions {
  walkableMode?: 'solid' | 'open';
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function layerName(layer: Rec): string {
  return typeof layer['@_name'] === 'string' ? layer['@_name'] : '';
}

function parseCsv(text: string, expected: number): number[] {
  const values = text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map(Number);
  if (values.length !== expected) {
    throw new Error(`layer CSV has ${values.length} tiles, expected ${expected}`);
  }
  if (values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error('layer CSV contains invalid tile ids');
  }
  return values;
}

function decodeData(data: unknown, width: number, height: number, name: string): number[] {
  const expected = width * height;
  if (typeof data === 'string' || typeof data === 'number') return parseCsv(String(data), expected);
  if (!isRecord(data)) throw new Error(`layer ${name}: missing data`);

  const encoding = data['@_encoding'];
  const compression = data['@_compression'];
  const text = data['#text'] === undefined ? '' : String(data['#text']);

  if (encoding === 'csv' || (encoding === undefined && text.includes(','))) {
    return parseCsv(text, expected);
  }
  if (encoding === 'base64') {
    let buffer = Buffer.from(text, 'base64');
    if (compression === 'zlib') buffer = inflateSync(buffer);
    else if (compression === 'gzip') buffer = gunzipSync(buffer);
    else if (compression === 'zstd') buffer = zstdDecompressSync(buffer);
    else if (compression !== undefined) {
      throw new Error(`layer ${name}: unsupported compression ${String(compression)}`);
    }
    if (buffer.length !== expected * 4) {
      throw new Error(`layer ${name}: decoded ${buffer.length} bytes, expected ${expected * 4}`);
    }
    const gids = new Array<number>(expected);
    for (let i = 0; i < expected; i++) gids[i] = buffer.readUInt32LE(i * 4) & 0x1fffffff;
    return gids;
  }
  if (data.tile !== undefined) {
    const gids = new Array<number>(expected).fill(0);
    for (const tile of asArray(data.tile as Rec | Rec[])) {
      const x = Number(tile['@_x']);
      const y = Number(tile['@_y']);
      const gid = Number(tile['@_gid'] ?? 0);
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
        throw new Error(`layer ${name}: tile coordinate out of bounds`);
      }
      gids[y * width + x] = gid & 0x1fffffff;
    }
    return gids;
  }
  throw new Error(`layer ${name}: unsupported data encoding`);
}

function pickLayer(layers: Rec[], mode: 'solid' | 'open' | undefined): { layer: Rec; mode: 'solid' | 'open' } {
  if (layers.length === 0) throw new Error('TMX has no tile layers');
  const solid = layers.find((layer) => /collision|wall|solid|blocked/i.test(layerName(layer)));
  const open = layers.find((layer) => /walkable|floor|ground|nav|path|terrain/i.test(layerName(layer)));
  if (mode === 'solid') return { layer: solid ?? layers[0]!, mode: 'solid' };
  if (mode === 'open') return { layer: open ?? layers[0]!, mode: 'open' };
  if (solid) return { layer: solid, mode: 'solid' };
  return { layer: open ?? layers[0]!, mode: 'open' };
}

function collectObjects(map: Rec, width: number, height: number, tileWidth: number, tileHeight: number): {
  spawns: Spawn[];
  pois: Poi[];
  warnings: string[];
} {
  const spawns: Spawn[] = [];
  const pois: Poi[] = [];
  const warnings: string[] = [];
  let spawnIndex = 1;
  let poiIndex = 1;

  for (const group of asArray(map.objectgroup as Rec | Rec[])) {
    for (const object of asArray(group.object as Rec | Rec[])) {
      if (object['@_gid'] !== undefined) continue;
      const x = Number(object['@_x'] ?? 0);
      const y = Number(object['@_y'] ?? 0);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        warnings.push(`object ${String(object['@_name'] ?? object['@_id'])} has invalid coordinates`);
        continue;
      }
      const pos: Pos = clampPoint([Math.floor(x / tileWidth), Math.floor(y / tileHeight)], width, height);
      const kind = String(object['@_type'] ?? object['@_class'] ?? 'poi');
      const name = typeof object['@_name'] === 'string' ? object['@_name'] : undefined;
      const isSpawn = /spawn|player|start/i.test(kind) || (name !== undefined && /spawn|player|start/i.test(name));
      if (isSpawn) {
        spawns.push({ id: `S${spawnIndex++}`, pos });
      } else {
        const poi: Poi = { id: `P${poiIndex++}`, pos, kind: kind || 'poi' };
        if (name) poi.name = name;
        pois.push(poi);
      }
    }
  }
  return { spawns, pois, warnings };
}

export function importTmx(text: string, options: TmxOptions): ImportResult {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    trimValues: true,
    isArray: (name) => name === 'layer' || name === 'objectgroup' || name === 'object' || name === 'tile',
  });
  const doc = parser.parse(text) as Rec;
  const map = doc.map as Rec | undefined;
  if (!map) throw new Error('TMX has no <map> root');

  const width = Number(map['@_width']);
  const height = Number(map['@_height']);
  const tileWidth = Number(map['@_tilewidth']);
  const tileHeight = Number(map['@_tileheight']);
  if (![width, height, tileWidth, tileHeight].every((value) => Number.isInteger(value) && value > 0)) {
    throw new Error('TMX map must have positive integer width/height/tilewidth/tileheight');
  }
  if (map['@_infinite'] === '1' || map['@_infinite'] === 'true') {
    throw new Error('infinite TMX maps are not supported');
  }

  const layers = asArray(map.layer as Rec | Rec[]).filter((layer) => layer.data !== undefined);
  const warnings: string[] = [];
  if (layers.length > 1) warnings.push(`TMX has ${layers.length} tile layers, using one`);
  const { layer, mode } = pickLayer(layers, options.walkableMode);
  const layerWidth = Number(layer['@_width'] ?? width);
  const layerHeight = Number(layer['@_height'] ?? height);
  if (layerWidth !== width || layerHeight !== height) {
    throw new Error(`layer ${layerName(layer)} size ${layerWidth}x${layerHeight} does not match map ${width}x${height}`);
  }

  const gids = decodeData(layer.data, width, height, layerName(layer));
  const walkable = new Uint8Array(width * height);
  for (let i = 0; i < gids.length; i++) {
    const solid = gids[i] !== 0;
    walkable[i] = mode === 'solid' ? (solid ? 0 : 1) : solid ? 1 : 0;
  }

  const base = createBase(width, height, options);
  attachBinaryLayers(base, { walkable });
  const objects = collectObjects(map, width, height, tileWidth, tileHeight);
  if (objects.spawns.length > 0) base.entities.spawns = objects.spawns;
  if (objects.pois.length > 0) base.entities.pois = objects.pois;
  warnings.push(...objects.warnings);

  return { base, walkable, warnings };
}
