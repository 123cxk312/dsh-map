export type HashString = `sha256:${string}`;

export type HashKind =
  | 'base'
  | 'geometry'
  | 'visual'
  | 'files'
  | 'deps'
  | 'effective'
  | 'freeze'
  | 'sealed'
  | 'edge'
  | 'seam'
  | 'asset'
  | 'dyn'
  | 'runtime'
  | 'set'
  | 'manifest';

export type DependencyKind = 'map' | 'asset' | 'profile' | 'schema';
export type DependencyMode = 'base' | 'visual' | 'asset' | 'effective';

export interface DependencyRef {
  readonly kind: DependencyKind;
  readonly id: string;
  readonly hash: HashString;
  readonly mode: DependencyMode;
  readonly optional?: boolean;
}

export interface AssetRef {
  readonly id: string;
  readonly kind?: string;
  readonly hash?: HashString;
}

export type EdgeSideName = 'north' | 'south' | 'east' | 'west' | 'custom';

export interface EdgeSide {
  readonly map_id: string;
  readonly side: EdgeSideName;
  readonly offset: [number, number];
  readonly overlap: number;
  /** Number of cells along the edge; omitted means the full side. */
  readonly length?: number;
}

export interface EdgeTransform {
  readonly scale: [number, number];
  readonly rotate: 0 | 90 | 180 | 270;
  readonly flip_x: boolean;
  readonly flip_y: boolean;
  readonly translate: [number, number];
}

export interface EdgeSpec {
  readonly id: string;
  readonly a: EdgeSide;
  readonly b: EdgeSide;
  readonly transform: EdgeTransform;
  readonly match: 'exact' | 'compatible';
}

export interface HashParts {
  readonly base: HashString;
  readonly geometry: HashString;
  readonly visual: HashString | null;
  readonly files: HashString;
  readonly deps: HashString | null;
  readonly effective: HashString;
  readonly freeze: HashString | null;
  readonly sealed: HashString | null;
}

export interface AssetMeta {
  readonly id: string;
  readonly kind: string;
  readonly version?: number;
  readonly tags?: readonly string[];
}

export interface DynSpriteRef {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly hash: HashString;
}

export interface DynActorSource {
  readonly kind?: 'detected' | 'seed';
  readonly coords?: 'tile' | 'screen';
  readonly pixel?: [number, number];
  readonly tile?: [number, number];
  readonly frame?: number;
  readonly path?: string;
}

export type DynSchema = 'dsh-map/dyn/1' | 'dsh-map/dyn/2';

export type DynActorKind =
  | 'player'
  | 'npc'
  | 'enemy'
  | 'ally'
  | 'obstacle'
  | 'resource'
  | 'item'
  | 'event'
  | 'hazard';

export type DynActorState = 'current' | 'last_known' | 'inferred' | 'conflict' | 'dead';
export type DynFactSource = 'vision' | 'import' | 'manual' | 'inferred';
export type DynScope = 'match' | 'save' | 'session';

export interface DynActor {
  readonly id: string;
  readonly kind: DynActorKind;
  readonly pos: [number, number];
  readonly sprite?: DynSpriteRef;
  /**
   * dyn/1 geometry provenance (object). New dyn/2 writes use `origin` instead;
   * the union keeps legacy dyn/1 payloads readable without rewriting them.
   */
  readonly source?: DynActorSource | DynFactSource;
  /** dyn/2 geometry provenance. */
  readonly origin?: DynActorSource;
  readonly zone?: string;
  readonly state?: DynActorState;
  readonly owner?: string;
  readonly observed_at?: number;
  readonly last_seen?: number;
  readonly updated_at?: number;
  readonly conf?: number;
  readonly ttl?: number;
  readonly scope?: DynScope;
  readonly version?: number;
  readonly blocking?: boolean;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/** Persisted runtime state. Never enters base_hash, visual_hash, files_hash or set_hash. */
export interface DynState {
  readonly schema: DynSchema;
  readonly map_id: string;
  readonly base_hash: HashString;
  readonly rev: number;
  readonly tick?: number;
  readonly actors: readonly DynActor[];
  readonly changes: readonly unknown[];
  readonly dyn_hash?: HashString;
}

export interface DynSnapshot {
  readonly schema: DynSchema;
  readonly map_id: string;
  readonly base_hash: HashString;
  readonly rev: number;
  readonly tick?: number;
  readonly actors?: readonly DynActor[];
  readonly changes: readonly unknown[];
  readonly layers?: Readonly<Record<string, Uint8Array>>;
}
