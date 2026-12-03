import type { AssetRef, DependencyRef } from '../core/hash/types.ts';
import type { VisualManifest } from '../image/types.ts';

export const SCHEMA_ID = 'dsh-map/1';

export interface Issue {
  path: string;
  message: string;
  level: 'error' | 'warning';
}

export type CoordType =
  | 'grid2d'
  | 'world2d'
  | 'isometric2d'
  | 'hex2d'
  | 'graph2d'
  | 'lane2d'
  | 'normalized2d';

export type Perspective =
  | 'top_down'
  | 'isometric'
  | 'side_view'
  | 'sandbox'
  | 'first_person'
  | 'point_click'
  | 'lane';

export type Movement = 'grid4' | 'grid8' | 'free2d' | 'platformer' | 'hex' | 'graph' | 'lane';

export type Interaction = 'proximity' | 'raycast' | 'mouse' | 'graph';

export type ViewKind = 'top_down' | 'isometric' | 'side_view' | 'grid_fp' | 'point_click';

export type MapStatus = 'draft' | 'completed';

export type SourceKind = 'manual' | 'import' | 'vision' | 'ai' | 'hybrid';

export interface EntityAudit {
  source: SourceKind;
  confidence: number;
  version: number;
  evidence?: string;
}

export interface AuditedEntity {
  audit?: EntityAudit;
}

export type Pos = [number, number];

export interface MapProfile {
  perspective: Perspective;
  movement: Movement;
  gravity: boolean;
  abilities: string[];
  interaction: Interaction;
  view: ViewKind;
  canonical: CoordType;
}

export interface ChunkSpec {
  size: [number, number];
  count: [number, number];
}

export interface Calibration {
  type: 'affine2d' | 'homography3x3' | 'none';
  matrix: number[];
  rmse: number;
  method?: 'grid' | 'manual' | 'vision';
}

export interface CoordSpec {
  type: CoordType;
  unit: string;
  size: [number, number];
  origin: Pos;
  screen?: Pos;
  calibration?: Calibration;
}

export interface LayerRef {
  format: 'bitboard' | 'rle' | 'json';
  path: string;
  chunked?: boolean;
  stride?: number;
  legend?: string[];
}

export interface Region extends AuditedEntity {
  id: string;
  name: string;
  polygon: Pos[];
  tags?: string[];
}

export interface Spawn extends AuditedEntity {
  id: string;
  pos: Pos;
  lane?: string;
  interval?: number;
}

export interface Slot extends AuditedEntity {
  id: string;
  pos: Pos;
  build?: string[];
}

export interface Resource extends AuditedEntity {
  id: string;
  pos: Pos;
  kind: string;
  amount?: number;
}

export interface Objective extends AuditedEntity {
  id: string;
  pos: Pos;
  kind: string;
  hp?: number;
  name?: string;
}

export interface Poi extends AuditedEntity {
  id: string;
  pos: Pos;
  kind: string;
  name?: string;
  open?: string;
}

export interface Hotspot extends AuditedEntity {
  id: string;
  pos: Pos;
  kind?: string;
  shape?: { type: 'rect'; x: number; y: number; w: number; h: number };
  verbs?: string[];
  requires?: unknown[];
  result?: unknown;
  view?: string;
  confidence?: number;
}

export interface Platform extends AuditedEntity {
  id: string;
  pos: Pos;
  size: [number, number];
  one_way?: boolean;
  kind?: string;
}

export interface Pipe extends AuditedEntity {
  id: string;
  pos: Pos;
  size?: [number, number];
  direction?: 'up' | 'down' | 'left' | 'right';
  target?: string;
}

export interface PortalTarget {
  readonly map_id: string;
  readonly portal_id: string;
}

export interface Portal extends AuditedEntity {
  readonly id: string;
  readonly pos: Pos;
  readonly size?: [number, number];
  readonly kind?: string;
  /** Same-map shortcut target (portal id). */
  readonly target?: string;
  /** Cross-map target; floors are just linked maps, so no floor_id exists. */
  readonly to?: PortalTarget;
  /** Traversal cost in tiles; defaults to 1. */
  readonly cost?: number;
  /** Condition that must hold before the portal can be used. */
  readonly req?: {
    readonly quest?: string;
    readonly state?: 'not_started' | 'in_progress' | 'done' | 'failed';
    readonly save?: string;
    readonly flag?: string;
    readonly eq?: boolean;
  };
  readonly one_way?: boolean;
}

export interface JumpLink extends AuditedEntity {
  from: string;
  to: string;
  type: 'jump' | 'drop' | 'dash' | 'wall_jump' | 'climb' | 'glide' | 'grapple';
  dx: number;
  dy: number;
  maxJumpHeight?: number;
  maxJumpDistance?: number;
  duration?: number;
  clearance?: number;
  requires?: string[];
  one_way?: boolean;
  confidence?: number;
  source?: string;
  observed_at?: number;
}

export interface Lane extends AuditedEntity {
  id: string;
  waypoints?: Pos[];
  width?: number;
  direction?: 'forward' | 'backward' | 'both';
}

export interface Entities {
  spawns?: Spawn[];
  slots?: Slot[];
  resources?: Resource[];
  objectives?: Objective[];
  pois?: Poi[];
  hotspots?: Hotspot[];
  jump_links?: JumpLink[];
  lanes?: Lane[];
  hazards?: Array<{ id: string; pos: Pos; kind?: string }>;
  platforms?: Platform[];
  pipes?: Pipe[];
  portals?: Portal[];
}

export interface Choke extends AuditedEntity {
  id: string;
  pos: Pos;
  width?: number;
}

export interface NamedRoute extends AuditedEntity {
  id: string;
  from: string;
  to: string;
  landmarks?: string[];
  time?: number;
  risk?: number;
}

export interface RegionAdjacency {
  a: string;
  b: string;
  chokes?: string[];
}

/** `derived.distances`: node ids plus a square matrix of costs (null = unreachable). */
export interface DistanceMatrix {
  nodes: string[];
  matrix: Array<Array<number | null>>;
}

export interface Derived {
  chokes?: Choke[];
  distances?: DistanceMatrix;
  routes?: NamedRoute[];
  region_adjacency?: RegionAdjacency[];
}

/**
 * How a freeze was authorised.
 *
 * Enumerated on purpose: `completed_by` is free-form and four CLI paths all default to "mapforge",
 * so it cannot tell a reviewed freeze from a flag. Excluded from the content hash because all of
 * `meta` is. `null` means "never frozen".
 */
export type FreezeAuthorization = 'human-settings' | 'cli-explicit' | 'cli-pipeline' | 'library';

export interface BaseMeta {
  status: MapStatus;
  source: SourceKind;
  confidence: number;
  verified_at?: string;
  author?: string;
  completed_at?: string | null;
  completed_by?: string | null;
  freeze_hash?: string | null;
  hash_profile?: string;
  visual_hash?: string | null;
  /** Which channel authorised the freeze. Set by the host/CLI, never by an RPC parameter. */
  freeze_authorization?: FreezeAuthorization | null;
  /**
   * Hash of the version this draft was rolled back from.
   *
   * Written only by `rollback`; cleared by `save` so an ordinary edit never inherits a stale parent. It lives in
   * `meta`, and `core/hash/base.ts` deletes `meta` wholesale, so it cannot enter the content hash.
   */
  parent_version?: string | null;
}

export interface BaseRules {
  fog: boolean;
  team_size: number;
  build_grid: number;
  movement: Movement;
  corner_cutting: boolean;
  gravity: boolean;
  abilities?: string[];
  interaction?: Interaction;
}

export interface BaseLayers {
  walkable?: LayerRef;
  solid?: LayerRef | null;
  terrain?: LayerRef;
  liquids?: LayerRef | null;
  one_way?: LayerRef | null;
  ladders?: LayerRef | null;
  regions?: Region[];
  graph?: { nodes: string; edges: string } | null;
  interaction?: { hotspots: string } | null;
  lane?: LayerRef | null;
}

export interface BaseMap {
  schema: typeof SCHEMA_ID;
  id: string;
  game: string;
  name: string;
  version: number;
  hash: string;
  profile: MapProfile;
  chunk: ChunkSpec;
  coord: CoordSpec;
  layers: BaseLayers;
  entities: Entities;
  rules: BaseRules;
  derived?: Derived;
  meta: BaseMeta;
  ext?: Record<string, unknown>;
  /** Cross-map hard/weak references; hashed by deps_hash, not base_hash. */
  dependencies?: DependencyRef[];
  /** Public tile/resource references; hashed by deps_hash, not base_hash. */
  assets?: AssetRef[];
}

export interface BinaryLayers {
  walkable?: Uint8Array;
  solid?: Uint8Array;
  terrain?: Uint8Array;
  /**
   * Tiles a character can climb on.
   *
   * A ladder tile is also walkable: the build path sets both bits, so ordinary
   * grid pathfinding already traverses ladders without any planner change. This
   * layer exists so the tile can be *identified* — for rendering, for the answer
   * text ("via ladder"), and for a future one-way rule.
   */
  ladders?: Uint8Array;
}

export interface LoadedMap {
  base: BaseMap;
  walkable?: Uint8Array;
  solid?: Uint8Array;
  terrain?: Uint8Array;
  /** Ladder tiles; a subset of `walkable` in every map this release writes. */
  ladders?: Uint8Array;
  hash_profile?: string;
  visual_hash?: string | null;
  files_hash?: string | null;
  visual?: { manifest: VisualManifest; binary: Buffer };
}

export interface MapSummary {
  id: string;
  name: string;
  game: string;
  version: number;
  status: MapStatus;
  size: Pos;
  path: string;
}
