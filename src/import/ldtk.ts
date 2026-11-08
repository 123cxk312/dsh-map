import type { Poi, Pos, Spawn } from '../map/types.ts';
import { attachBinaryLayers, clampPoint, createBase } from './common.ts';
import type { ImportOptions, ImportResult } from './common.ts';

export interface LdtkOptions extends ImportOptions {
  walkableMode?: 'solid' | 'open';
  levelId?: string;
}

type Rec = Record<string, unknown>;

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function layerIdentifier(layer: Rec): string {
  return typeof layer.__identifier === 'string' ? layer.__identifier : '';
}

function pickLevel(levels: Rec[], levelId: string | undefined): Rec {
  if (levelId) {
    const found = levels.find((level) => level.identifier === levelId);
    if (!found) throw new Error(`LDtk level ${levelId} not found`);
    return found;
  }
  const first = levels[0];
  if (!first) throw new Error('LDtk file has no levels');
  return first;
}

function pickIntGrid(layers: Rec[], mode: 'solid' | 'open' | undefined): { layer: Rec; mode: 'solid' | 'open' } {
  const intGrids = layers.filter((layer) => layer.__type === 'IntGrid');
  if (intGrids.length === 0) throw new Error('LDtk level has no IntGrid layer');
  const solid = intGrids.find((layer) => /collision|wall|solid|blocked/i.test(layerIdentifier(layer)));
  const open = intGrids.find((layer) => /walkable|floor|ground|nav|path|terrain/i.test(layerIdentifier(layer)));
  if (mode === 'solid') return { layer: solid ?? intGrids[0]!, mode: 'solid' };
  if (mode === 'open') return { layer: open ?? intGrids[0]!, mode: 'open' };
  if (solid) return { layer: solid, mode: 'solid' };
  return { layer: open ?? intGrids[0]!, mode: 'open' };
}

function entityFields(entity: Rec): Rec {
  const fields: Rec = {};
  for (const field of asArray(entity.fieldInstances as Rec | Rec[])) {
    const key = field.__identifier;
    if (typeof key === 'string') fields[key] = field.__value;
  }
  return fields;
}

function entityName(entity: Rec): string | undefined {
  const fields = entityFields(entity);
  for (const key of ['name', 'Name', 'displayName', 'title']) {
    const value = fields[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function collectEntities(layers: Rec[], width: number, height: number, gridSize: number): {
  spawns: Spawn[];
  pois: Poi[];
} {
  const spawns: Spawn[] = [];
  const pois: Poi[] = [];
  let spawnIndex = 1;
  let poiIndex = 1;

  for (const layer of layers) {
    if (layer.__type !== 'Entities') continue;
    for (const entity of asArray(layer.entityInstances as Rec | Rec[])) {
      const identifier = typeof entity.__identifier === 'string' ? entity.__identifier : 'poi';
      const grid = entity.__grid ?? entity.grid;
      let pos: Pos | undefined;
      if (Array.isArray(grid) && grid.length === 2 && grid.every((value) => typeof value === 'number')) {
        pos = [Number(grid[0]), Number(grid[1])];
      } else {
        const px = entity.px;
        if (Array.isArray(px) && px.length === 2) {
          pos = [Math.floor(Number(px[0]) / gridSize), Math.floor(Number(px[1]) / gridSize)];
        }
      }
      if (!pos) continue;
      pos = clampPoint(pos, width, height);
      const name = entityName(entity);
      const isSpawn = /spawn|player|start/i.test(identifier) || (name !== undefined && /spawn|player|start/i.test(name));
      if (isSpawn) {
        spawns.push({ id: `S${spawnIndex++}`, pos });
      } else {
        const poi: Poi = { id: `P${poiIndex++}`, pos, kind: identifier };
        if (name) poi.name = name;
        pois.push(poi);
      }
    }
  }
  return { spawns, pois };
}

export function importLdtk(text: string, options: LdtkOptions): ImportResult {
  let doc: Rec;
  try {
    doc = JSON.parse(text) as Rec;
  } catch (error) {
    throw new Error(`invalid LDtk JSON: ${(error as Error).message}`);
  }
  const levels = asArray(doc.levels as Rec | Rec[]);
  const level = pickLevel(levels, options.levelId);
  const layers = asArray(level.layerInstances as Rec | Rec[]);
  const warnings: string[] = [];

  const { layer, mode } = pickIntGrid(layers, options.walkableMode);
  const width = num(layer.__cWid) ?? num(layer.cWid) ?? 0;
  const height = num(layer.__cHei) ?? num(layer.cHei) ?? 0;
  const gridSize = num(layer.__gridSize) ?? num(layer.gridSize) ?? num(level.gridSize) ?? 16;
  if (width <= 0 || height <= 0) throw new Error('LDtk IntGrid layer has invalid dimensions');

  const raw = layer.intGridCsv;
  if (!Array.isArray(raw) || raw.length !== width * height) {
    throw new Error(`LDtk intGridCsv length does not match ${width}x${height}`);
  }
  const walkable = new Uint8Array(width * height);
  for (let i = 0; i < raw.length; i++) {
    const solid = Number(raw[i]) !== 0;
    walkable[i] = mode === 'solid' ? (solid ? 0 : 1) : solid ? 1 : 0;
  }

  const base = createBase(width, height, options);
  attachBinaryLayers(base, { walkable });
  const entities = collectEntities(layers, width, height, gridSize);
  if (entities.spawns.length > 0) base.entities.spawns = entities.spawns;
  if (entities.pois.length > 0) base.entities.pois = entities.pois;
  const levelName = typeof level.identifier === 'string' ? level.identifier : undefined;
  if (levelName) base.ext = { ldtk_level: levelName };
  if (layers.filter((item) => item.__type === 'IntGrid').length > 1) {
    warnings.push('LDtk has multiple IntGrid layers, using one');
  }

  return { base, walkable, warnings };
}
