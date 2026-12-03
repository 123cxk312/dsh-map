import type { DynFactView } from '../map/dyn-facts.ts';
import type { LoadedMap, Pos } from '../map/types.ts';
import { createViewProjection, resolveViewId } from './project.ts';
import type {
  FramePrimitive,
  FrameText,
  RenderFrame,
  RenderFrameStats,
  RenderViewId,
} from './types.ts';

export interface RenderFrameOptions {
  readonly view?: RenderViewId;
  readonly scale?: number;
  readonly padding?: number;
  readonly showIds?: boolean;
  readonly dyn?: readonly DynFactView[];
  readonly route?: readonly Pos[];
  readonly hud?: boolean;
}

const COLORS = {
  floor: '#e9e9e9',
  solid: '#8b4513',
  spawn: '#1a9850',
  poi: '#f08c00',
  objective: '#1c7ed6',
  slot: '#ae3ec9',
  resource: '#0ca678',
  hotspot: '#e8b400',
  choke: '#d6336c',
  portal: '#7048e8',
  hazard: '#c92a2a',
  platform: '#ffd43b',
  pipe: '#00a800',
  route: '#ffffff',
  player: '#00c853',
  enemy: '#e03131',
  ally: '#2f9e44',
  neutral: '#f08c00',
  text: '#ffffff',
  ink: '#000000',
  wall: '#1f1f1f',
  edge: '#6c8ebf',
  region: ['#4dabf7', '#f783ac', '#69db7c', '#ffd43b', '#b197fc', '#ffa94d'],
};

interface Marker {
  readonly id: string;
  readonly pos: Pos;
  readonly color: string;
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortMarkers(markers: Marker[], view: RenderViewId): Marker[] {
  if (view === 'isometric') {
    return [...markers].sort(
      (a, b) => a.pos[0] + a.pos[1] - (b.pos[0] + b.pos[1]) || compareId(a.id, b.id),
    );
  }
  if (view === 'side_view' || view === 'hex' || view === 'grid_fp') {
    return [...markers].sort(
      (a, b) => a.pos[1] - b.pos[1] || a.pos[0] - b.pos[0] || compareId(a.id, b.id),
    );
  }
  return markers;
}

/** Project BASE + DYN + route into a deterministic, serializable frame. */
export function buildRenderFrame(
  loaded: LoadedMap,
  options: RenderFrameOptions = {},
): RenderFrame {
  const base = loaded.base;
  const view = options.view ?? resolveViewId(base);
  const projection = createViewProjection(base, {
    view,
    ...(options.scale === undefined ? {} : { scale: options.scale }),
    ...(options.padding === undefined ? {} : { padding: options.padding }),
  });
  const showIds = options.showIds ?? true;
  const primitives: FramePrimitive[] = [];
  const stats: { -readonly [K in keyof RenderFrameStats]: number } = {
    terrain: 0,
    regions: 0,
    entities: 0,
    dyn: 0,
    route: 0,
  };
  const [widthCells, heightCells] = base.coord.size;
  const w = Math.max(1, widthCells);
  const h = Math.max(1, heightCells);

  const pushCell = (p: Pos, fill: string, opacity?: number): void => {
    const shape = projection.cell(p);
    if (shape.kind === 'rect') {
      primitives.push({
        kind: 'rect',
        layer: 'terrain',
        x: shape.x,
        y: shape.y,
        width: shape.width,
        height: shape.height,
        fill,
        ...(opacity === undefined ? {} : { opacity }),
      });
    } else {
      primitives.push({
        kind: 'polygon',
        layer: 'terrain',
        points: shape.points,
        fill,
        ...(opacity === undefined ? {} : { opacity }),
      });
    }
    stats.terrain += 1;
  };

  const runsSupported = projection.cell([0, 0]).kind === 'rect';

  /**
   * One rectangle covering `[startX, endX)` on row `y`. Only valid when cells project to rectangles; the caller
   * falls back to per-cell primitives otherwise. `stats.terrain` still counts cells, not runs.
   */
  const pushRun = (y: number, startX: number, endX: number, fill: string): void => {
    if (endX <= startX) return;
    const [x0, y0] = projection.vertex([startX, y]);
    const scale = projection.profile.scale;
    primitives.push({
      kind: 'rect',
      layer: 'terrain',
      x: x0,
      y: y0,
      width: (endX - startX) * scale,
      height: scale,
      fill,
    });
    stats.terrain += endX - startX;
  };

  if (view === 'side_view' && loaded.solid !== undefined) {
    for (let y = 0; y < h; y++) {
      if (!runsSupported) {
        for (let x = 0; x < w; x++) {
          if (loaded.solid[y * w + x] === 1) pushCell([x, y], COLORS.solid);
        }
        continue;
      }
      let runStart = -1;
      for (let x = 0; x <= w; x++) {
        const solid = x < w && loaded.solid[y * w + x] === 1;
        if (solid && runStart < 0) runStart = x;
        if (!solid && runStart >= 0) {
          pushRun(y, runStart, x, COLORS.solid);
          runStart = -1;
        }
      }
    }
  } else if (view === 'grid_fp' && loaded.walkable !== undefined) {
    // First-person grid: walls are solid cells; walkable cells stay dark so
    // doors/events/hotspots read as the only bright surfaces.
    for (let y = 0; y < h; y++) {
      if (!runsSupported) {
        for (let x = 0; x < w; x++) {
          if (loaded.walkable[y * w + x] === 1) pushCell([x, y], COLORS.floor);
          else pushCell([x, y], COLORS.wall);
        }
        continue;
      }
      let runStart = 0;
      for (let x = 1; x <= w; x++) {
        const previous = loaded.walkable[y * w + x - 1] === 1;
        // At the row end force a change so the final run is flushed.
        const current = x < w ? loaded.walkable[y * w + x] === 1 : !previous;
        if (current !== previous) {
          pushRun(y, runStart, x, previous ? COLORS.floor : COLORS.wall);
          runStart = x;
        }
      }
    }
  } else if (view === 'point_click') {
    // Graph view: no terrain; rooms are region polygons and edges connect them.
  } else if (loaded.walkable !== undefined) {
    if (view === 'top_down') {
      for (let y = 0; y < h; y++) {
        let runStart = -1;
        for (let x = 0; x <= w; x++) {
          const open = x < w && loaded.walkable[y * w + x] === 1;
          if (open && runStart < 0) runStart = x;
          if (!open && runStart >= 0) {
            const [startX, startY] = projection.vertex([runStart, y]);
            primitives.push({
              kind: 'rect',
              layer: 'terrain',
              x: startX,
              y: startY,
              width: (x - runStart) * projection.profile.scale,
              height: projection.profile.scale,
              fill: COLORS.floor,
            });
            stats.terrain += x - runStart;
            runStart = -1;
          }
        }
      }
    } else {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (loaded.walkable[y * w + x] === 1) pushCell([x, y], COLORS.floor);
        }
      }
    }
  }

  (base.layers.regions ?? []).forEach((region, index) => {
    const color = COLORS.region[index % COLORS.region.length]!;
    const points = region.polygon.map((point) => projection.vertex(point));
    if (points.length < 3) return;
    primitives.push({
      kind: 'polygon',
      layer: 'regions',
      points,
      fill: color,
      opacity: 0.12,
      stroke: color,
      strokeWidth: 1.5,
    });
    const centroid: Pos = [
      points.reduce((sum, point) => sum + point[0], 0) / points.length,
      points.reduce((sum, point) => sum + point[1], 0) / points.length,
    ];
    primitives.push({
      kind: 'text',
      layer: 'labels',
      x: centroid[0],
      y: centroid[1],
      text: region.id,
      size: Math.max(9, projection.profile.scale),
      fill: COLORS.text,
      stroke: COLORS.ink,
      strokeWidth: 2,
      anchor: 'middle',
    });
    stats.regions += 1;
  });

  if (view === 'point_click') {
    // Draw region adjacency as graph edges; rooms remain identifiable by ID.
    const regions = base.layers.regions ?? [];
    const centroids = new Map<string, Pos>();
    for (const region of regions) {
      const points = region.polygon.map((point) => projection.vertex(point));
      if (points.length === 0) continue;
      centroids.set(region.id, [
        points.reduce((sum, point) => sum + point[0], 0) / points.length,
        points.reduce((sum, point) => sum + point[1], 0) / points.length,
      ]);
    }
    for (const edge of base.derived?.region_adjacency ?? []) {
      const from = centroids.get(edge.a);
      const to = centroids.get(edge.b);
      if (from === undefined || to === undefined) continue;
      primitives.push({
        kind: 'polyline',
        layer: 'regions',
        points: [from, to],
        stroke: COLORS.edge,
        strokeWidth: 2,
        dash: '6,4',
      });
    }
  }

  const markers: Marker[] = [];
  for (const spawn of base.entities.spawns ?? []) markers.push({ id: spawn.id, pos: spawn.pos, color: COLORS.spawn });
  for (const objective of base.entities.objectives ?? []) markers.push({ id: objective.id, pos: objective.pos, color: COLORS.objective });
  for (const poi of base.entities.pois ?? []) markers.push({ id: poi.id, pos: poi.pos, color: COLORS.poi });
  for (const slot of base.entities.slots ?? []) markers.push({ id: slot.id, pos: slot.pos, color: COLORS.slot });
  for (const resource of base.entities.resources ?? []) markers.push({ id: resource.id, pos: resource.pos, color: COLORS.resource });
  for (const hotspot of base.entities.hotspots ?? []) markers.push({ id: hotspot.id, pos: hotspot.pos, color: COLORS.hotspot });
  for (const hazard of base.entities.hazards ?? []) markers.push({ id: hazard.id, pos: hazard.pos, color: COLORS.hazard });
  for (const portal of base.entities.portals ?? []) markers.push({ id: portal.id, pos: portal.pos, color: COLORS.portal });
  for (const choke of base.derived?.chokes ?? []) markers.push({ id: choke.id, pos: choke.pos, color: COLORS.choke });

  const markerRadius = Math.max(4, projection.profile.scale * 0.45);
  const labelSize = Math.max(9, projection.profile.scale);
  const pushMarker = (marker: Marker): void => {
    const [cx, cy] = projection.point(marker.pos);
    primitives.push({
      kind: 'circle',
      layer: 'entities',
      cx,
      cy,
      r: markerRadius,
      fill: marker.color,
      stroke: COLORS.ink,
      strokeWidth: 1,
    });
    if (showIds) {
      const text: FrameText = {
        kind: 'text',
        layer: 'labels',
        x: cx + markerRadius + 2,
        y: cy - markerRadius - 2,
        text: marker.id,
        size: labelSize,
        fill: COLORS.text,
        stroke: COLORS.ink,
        strokeWidth: 2,
      };
      primitives.push(text);
    }
    stats.entities += 1;
  };

  if (view === 'side_view') {
    for (const platform of base.entities.platforms ?? []) {
      const [x, y] = projection.vertex(platform.pos);
      primitives.push({
        kind: 'rect',
        layer: 'terrain',
        x,
        y,
        width: platform.size[0] * projection.profile.scale,
        height: platform.size[1] * projection.profile.scale,
        fill: 'none',
        stroke: COLORS.platform,
        strokeWidth: 1.5,
      });
    }
  }

  for (const marker of sortMarkers(markers, view)) pushMarker(marker);

  if (view === 'side_view') {
    for (const pipe of base.entities.pipes ?? []) {
      const [x, y] = projection.vertex(pipe.pos);
      const [pipeW, pipeH] = pipe.size ?? [1, 1];
      primitives.push({
        kind: 'rect',
        layer: 'entities',
        x,
        y,
        width: pipeW * projection.profile.scale,
        height: pipeH * projection.profile.scale,
        fill: COLORS.pipe,
        opacity: 0.65,
      });
    }
  }

  if (view === 'point_click') {
    for (const hotspot of base.entities.hotspots ?? []) {
      if (hotspot.shape === undefined) continue;
      const [x, y] = projection.vertex([hotspot.shape.x, hotspot.shape.y]);
      primitives.push({
        kind: 'rect',
        layer: 'entities',
        x,
        y,
        width: hotspot.shape.w * projection.profile.scale,
        height: hotspot.shape.h * projection.profile.scale,
        fill: 'none',
        stroke: COLORS.hotspot,
        strokeWidth: 1.5,
        dash: '4,3',
      });
    }
  }

  const facts = options.dyn ?? [];
  const factRadius = Math.max(4, projection.profile.scale * 0.5);
  const factOrder = [...facts].sort((a, b) => {
    if (view === 'isometric') {
      return a.actor.pos[0] + a.actor.pos[1] - (b.actor.pos[0] + b.actor.pos[1]) || compareId(a.actor.id, b.actor.id);
    }
    if (view === 'side_view' || view === 'hex' || view === 'grid_fp') {
      return a.actor.pos[1] - b.actor.pos[1] || a.actor.pos[0] - b.actor.pos[0] || compareId(a.actor.id, b.actor.id);
    }
    return compareId(a.actor.id, b.actor.id);
  });
  for (const fact of factOrder) {
    const color =
      fact.actor.kind === 'player'
        ? COLORS.player
        : fact.actor.kind === 'enemy' || fact.actor.kind === 'hazard'
          ? COLORS.enemy
          : fact.actor.kind === 'ally'
            ? COLORS.ally
            : COLORS.neutral;
    const [cx, cy] = projection.point(fact.actor.pos);
    primitives.push({
      kind: 'circle',
      layer: 'dyn',
      cx,
      cy,
      r: factRadius,
      fill: color,
      stroke: COLORS.ink,
      strokeWidth: 1,
    });
    if (showIds) {
      const marker =
        fact.state === 'conflict'
          ? '!'
          : fact.state === 'last_known' || fact.state === 'inferred'
            ? '?'
            : '';
      primitives.push({
        kind: 'text',
        layer: 'labels',
        x: cx + factRadius + 2,
        y: cy - factRadius - 2,
        text: `${fact.actor.id}${marker}`,
        size: labelSize,
        fill: COLORS.text,
        stroke: COLORS.ink,
        strokeWidth: 2,
      });
    }
    stats.dyn += 1;
  }

  if (options.route !== undefined && options.route.length > 1) {
    const points = options.route.map((point) => projection.point(point));
    primitives.push({
      kind: 'polyline',
      layer: 'route',
      points,
      stroke: COLORS.route,
      strokeWidth: Math.max(2, projection.profile.scale * 0.15),
      dash: `${Math.max(4, projection.profile.scale * 0.4)},${Math.max(3, projection.profile.scale * 0.25)}`,
    });
    stats.route = options.route.length;
  }

  if (options.hud !== false) {
    const legend = `${base.id} v${base.version} | ${view} | ${w}x${h} | scale ${projection.profile.scale}px/tile${facts.length > 0 ? ` | dyn ${facts.length}` : ''}`;
    const hudWidth = Math.min(Math.max(0, projection.width - 16), 720);
    primitives.push({
      kind: 'rect',
      layer: 'hud',
      x: 8,
      y: 8,
      width: hudWidth,
      height: 26,
      fill: COLORS.ink,
      opacity: 0.65,
    });
    primitives.push({
      kind: 'text',
      layer: 'hud',
      x: 16,
      y: 26,
      text: legend,
      size: 14,
      fill: COLORS.text,
    });
  }

  return {
    map_id: base.id,
    view: projection.profile,
    width: projection.width,
    height: projection.height,
    primitives,
    stats,
  };
}
