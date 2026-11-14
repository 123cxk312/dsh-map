import type { Pos } from '../map/types.ts';

/** Renderer-facing view ids. Canonical map coordinates stay unchanged. */
export const RENDER_VIEW_IDS = [
  'top_down',
  'isometric',
  'hex',
  'side_view',
  'grid_fp',
  'point_click',
] as const;

export type RenderViewId = (typeof RENDER_VIEW_IDS)[number];

export type FrameLayer =
  | 'terrain'
  | 'regions'
  | 'entities'
  | 'route'
  | 'dyn'
  | 'labels'
  | 'hud';

export interface ViewProfile {
  readonly id: RenderViewId;
  readonly projection: 'orthographic' | 'isometric' | 'hexagonal' | 'side' | 'grid' | 'graph';
  readonly scale: number;
  /** Screen-space tile size in pixels. */
  readonly tile: { readonly width: number; readonly height: number };
  /** Translation applied after projection so all geometry is inside the frame. */
  readonly origin: [number, number];
  readonly padding: number;
  readonly background: string;
  /** Back-to-front ordering hint for actors. */
  readonly ySort: boolean;
}

export interface FrameStyle {
  readonly fill?: string;
  readonly stroke?: string;
  readonly strokeWidth?: number;
  readonly opacity?: number;
  readonly dash?: string;
}

export interface FrameRect extends FrameStyle {
  readonly kind: 'rect';
  readonly layer: FrameLayer;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FramePolygon extends FrameStyle {
  readonly kind: 'polygon';
  readonly layer: FrameLayer;
  readonly points: readonly Pos[];
}

export interface FrameCircle extends FrameStyle {
  readonly kind: 'circle';
  readonly layer: FrameLayer;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
}

export interface FramePolyline extends FrameStyle {
  readonly kind: 'polyline';
  readonly layer: FrameLayer;
  readonly points: readonly Pos[];
  readonly stroke: string;
  readonly strokeWidth: number;
}

export interface FrameText {
  readonly kind: 'text';
  readonly layer: FrameLayer;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly size: number;
  readonly fill: string;
  readonly stroke?: string;
  readonly strokeWidth?: number;
  readonly anchor?: 'start' | 'middle' | 'end';
  readonly opacity?: number;
}

export type FramePrimitive =
  | FrameRect
  | FramePolygon
  | FrameCircle
  | FramePolyline
  | FrameText;

export interface RenderFrameStats {
  readonly terrain: number;
  readonly regions: number;
  readonly entities: number;
  readonly dyn: number;
  readonly route: number;
}

export interface RenderFrame {
  readonly map_id: string;
  readonly view: ViewProfile;
  readonly width: number;
  readonly height: number;
  readonly primitives: readonly FramePrimitive[];
  readonly stats: RenderFrameStats;
}
