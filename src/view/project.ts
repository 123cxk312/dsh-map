import { gridToIso, isGridType } from '../map/coord.ts';
import type { BaseMap, Pos } from '../map/types.ts';
import type { RenderViewId, ViewProfile } from './types.ts';

export type CellShape =
  | { readonly kind: 'rect'; readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  | { readonly kind: 'polygon'; readonly points: readonly Pos[] };

export interface ViewProjectionOptions {
  readonly view?: RenderViewId;
  /** Pixels per canonical tile. */
  readonly scale?: number;
  readonly padding?: number;
}

export interface ViewProjection {
  readonly profile: ViewProfile;
  readonly width: number;
  readonly height: number;
  /** Cell center for grid views; continuous point for world views. */
  point(p: Pos): Pos;
  /** Continuous canonical point, without the half-tile center offset. */
  vertex(p: Pos): Pos;
  /** Terrain cell outline. */
  cell(p: Pos): CellShape;
  unproject(s: Pos): Pos;
}

const SQRT3 = Math.sqrt(3);

function round3(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Infer the default renderer from the map's canonical coordinate and profile. */
export function resolveViewId(base: BaseMap): RenderViewId {
  if (base.profile.view === 'grid_fp' || base.profile.perspective === 'first_person') return 'grid_fp';
  if (base.profile.view === 'point_click' || base.profile.perspective === 'point_click') {
    return 'point_click';
  }
  if (base.coord.type === 'hex2d' || base.profile.movement === 'hex') return 'hex';
  if (base.coord.type === 'isometric2d' || base.profile.view === 'isometric') return 'isometric';
  if (base.profile.view === 'side_view' || base.profile.movement === 'platformer') return 'side_view';
  return 'top_down';
}

export function createViewProjection(
  base: BaseMap,
  options: ViewProjectionOptions = {},
): ViewProjection {
  const view = options.view ?? resolveViewId(base);
  const scale = positive(options.scale, 8);
  const padding = options.padding !== undefined && Number.isFinite(options.padding) && options.padding >= 0
    ? options.padding
    : 8;
  const [cellsWide, cellsHigh] = base.coord.size;
  const widthCells = Math.max(1, Number.isFinite(cellsWide) ? cellsWide : 1);
  const heightCells = Math.max(1, Number.isFinite(cellsHigh) ? cellsHigh : 1);

  /** Graph/node maps place rooms by content bounds, not by a tile grid. */
  const graphBounds = (): { min: Pos; max: Pos } => {
    const points: Pos[] = [];
    for (const region of base.layers.regions ?? []) points.push(...region.polygon);
    const groups = [
      base.entities.spawns,
      base.entities.slots,
      base.entities.resources,
      base.entities.objectives,
      base.entities.pois,
      base.entities.hotspots,
      base.entities.hazards,
      base.entities.portals,
      base.entities.platforms,
      base.entities.pipes,
    ] as ReadonlyArray<ReadonlyArray<{ pos: Pos }> | undefined>;
    for (const group of groups) {
      for (const entity of group ?? []) points.push(entity.pos);
    }
    if (points.length === 0) {
      return { min: [0, 0], max: [widthCells, heightCells] };
    }
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const [x, y] of points) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    return { min: [minX, minY], max: [maxX, maxY] };
  };

  const tileW = view === 'isometric' ? scale * 2 : view === 'hex' ? scale * 2 : scale;
  const tileH = view === 'isometric' ? scale : view === 'hex' ? SQRT3 * scale : scale;
  const graph = view === 'point_click' ? graphBounds() : undefined;
  const graphWidth = graph === undefined ? 0 : Math.max(1, graph.max[0] - graph.min[0] + 1);
  const graphHeight = graph === undefined ? 0 : Math.max(1, graph.max[1] - graph.min[1] + 1);

  let minX = 0;
  let maxX = widthCells * scale;
  let minY = 0;
  let maxY = heightCells * scale;

  if (view === 'isometric') {
    minX = -((heightCells - 1) * tileW) / 2 - tileW / 2;
    maxX = ((widthCells - 1) * tileW) / 2 + tileW / 2;
    minY = -tileH / 2;
    maxY = ((widthCells + heightCells - 2) * tileH) / 2 + tileH / 2;
  } else if (view === 'hex') {
    minX = -scale;
    maxX = 1.5 * scale * (widthCells - 1) + scale;
    minY = -tileH / 2;
    maxY = SQRT3 * scale * (heightCells - 1 + 0.5) + tileH / 2;
  } else if (graph !== undefined) {
    minX = graph.min[0] * scale;
    maxX = (graph.max[0] + 1) * scale;
    minY = graph.min[1] * scale;
    maxY = (graph.max[1] + 1) * scale;
  }

  const origin: Pos = [round3(padding - minX), round3(padding - minY)];
  const width = Math.ceil(maxX - minX + padding * 2);
  const height = Math.ceil(maxY - minY + padding * 2);
  const grid = isGridType(base.coord.type);

  const point = (p: Pos): Pos => {
    if (view === 'isometric') {
      const [x, y] = gridToIso(p, tileW, tileH);
      return [round3(origin[0] + x), round3(origin[1] + y)];
    }
    if (view === 'hex') {
      const x = 1.5 * scale * p[0];
      const y = SQRT3 * scale * (p[1] + 0.5 * (Math.floor(p[0]) & 1));
      return [round3(origin[0] + x), round3(origin[1] + y)];
    }
    if (view === 'point_click' && graph !== undefined) {
      return [
        round3(origin[0] + (p[0] + 0.5) * scale),
        round3(origin[1] + (p[1] + 0.5) * scale),
      ];
    }
    if (view === 'side_view' || view === 'grid_fp' || !grid) {
      return [round3(origin[0] + p[0] * scale), round3(origin[1] + p[1] * scale)];
    }
    return [
      round3(origin[0] + (p[0] + 0.5) * scale),
      round3(origin[1] + (p[1] + 0.5) * scale),
    ];
  };

  const vertex = (p: Pos): Pos => {
    if (view === 'isometric') {
      const [x, y] = gridToIso(p, tileW, tileH);
      return [round3(origin[0] + x), round3(origin[1] + y)];
    }
    if (view === 'hex') return point(p);
    if (view === 'point_click' && graph !== undefined) {
      return [round3(origin[0] + p[0] * scale), round3(origin[1] + p[1] * scale)];
    }
    return [round3(origin[0] + p[0] * scale), round3(origin[1] + p[1] * scale)];
  };

  const cell = (p: Pos): CellShape => {
    const [cx, cy] = point(p);
    if (view === 'isometric') {
      return {
        kind: 'polygon',
        points: [
          [cx, round3(cy - tileH / 2)],
          [round3(cx + tileW / 2), cy],
          [cx, round3(cy + tileH / 2)],
          [round3(cx - tileW / 2), cy],
        ],
      };
    }
    if (view === 'hex') {
      const points: Pos[] = [];
      for (let index = 0; index < 6; index++) {
        const angle = (Math.PI / 3) * index;
        points.push([
          round3(cx + scale * Math.cos(angle)),
          round3(cy + scale * Math.sin(angle)),
        ]);
      }
      return { kind: 'polygon', points };
    }
    const [x, y] = vertex(p);
    return { kind: 'rect', x, y, width: scale, height: scale };
  };

  const unproject = (s: Pos): Pos => {
    const dx = s[0] - origin[0];
    const dy = s[1] - origin[1];
    if (view === 'isometric') {
      return [round3(dx / tileW + dy / tileH), round3(dy / tileH - dx / tileW)];
    }
    if (view === 'hex') {
      const q = ((2 / 3) * dx) / scale;
      const r = ((-1 / 3) * dx + (SQRT3 / 3) * dy) / scale;
      const col = Math.round(q);
      return [col, round3(r + (col - (col & 1)) / 2)];
    }
    if (view === 'point_click' && graph !== undefined) {
      return [
        round3(dx / scale - 0.5),
        round3(dy / scale - 0.5),
      ];
    }
    if (view === 'side_view' || view === 'grid_fp' || !grid) {
      return [round3(dx / scale), round3(dy / scale)];
    }
    return [round3(dx / scale - 0.5), round3(dy / scale - 0.5)];
  };

  const profile: ViewProfile = {
    id: view,
    projection:
      view === 'isometric'
        ? 'isometric'
        : view === 'hex'
          ? 'hexagonal'
          : view === 'side_view'
            ? 'side'
            : view === 'grid_fp'
              ? 'grid'
              : view === 'point_click'
                ? 'graph'
                : 'orthographic',
    scale,
    tile: { width: round3(tileW), height: round3(tileH) },
    origin,
    padding,
    background: view === 'side_view' ? '#5c94fc' : view === 'grid_fp' ? '#0b0b0b' : '#2b2b2b',
    ySort: view === 'isometric' || view === 'side_view',
  };

  return { profile, width, height, point, vertex, cell, unproject };
}
