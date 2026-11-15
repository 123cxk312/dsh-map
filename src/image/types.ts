import type { DynState } from '../core/hash/types.ts';
import type { BaseMap, Calibration, Pos } from '../map/types.ts';
import type { AccessContext, SafeFs } from '../security/index.ts';

export interface RgbImage {
  width: number;
  height: number;
  data: Buffer;
}

export interface RgbaImage {
  width: number;
  height: number;
  data: Buffer;
}

export interface StitchFrame {
  path: string;
  width: number;
  height: number;
  rgb: Buffer;
  gray: Uint8Array;
}

export interface Placement {
  index: number;
  x: number;
  y: number;
}

export interface StitchResult {
  width: number;
  height: number;
  rgb: Buffer;
  filled: Uint8Array;
  frames: StitchFrame[];
  placements: Placement[];
  coverage: number;
  timings: Record<string, number>;
}

export interface GridSpec {
  tileSize: number;
  origin: [number, number];
  cols: number;
  rows: number;
  canvas: [number, number];
}

export interface AtlasEntry {
  index: number;
  kind: 'terrain' | 'character';
  rect: [number, number, number, number];
  hash: string;
  terrainKind?: 'floor' | 'wall';
  characterId?: string;
}

export interface CharacterRecord {
  id: string;
  kind: 'player' | 'npc';
  pos: [number, number];
  atlasIndex: number;
  rect: [number, number, number, number];
  draw: [number, number];
  source?: {
    kind?: 'detected' | 'seed';
    coords?: 'tile' | 'screen';
    pixel?: Pos;
    tile?: Pos;
    frame?: number;
    path?: string;
  };
  confidence: number;
}

/** Static visual characters are NPCs only; the player lives in dyn. */
export interface StaticCharacterRecord extends CharacterRecord {
  kind: 'npc';
}

export type VisualSchema = 'dsh-map/visual/2' | 'dsh-map/visual/3';

export interface CharacterSeed {
  id: string;
  kind: 'player' | 'npc';
  pos: [number, number];
  coords?: 'tile' | 'screen';
  pixel?: Pos;
}

export interface VisualManifest {
  schema: VisualSchema;
  canvas: [number, number];
  tileSize: number;
  origin: [number, number];
  grid: [number, number];
  screen?: Pos;
  calibration?: Calibration;
  sourceBounds?: [number, number, number, number];
  contentBounds?: [number, number, number, number];
  rawTextures?: number;
  uniqueTextures?: number;
  mergedTextures?: number;
  dedupAuditPairs?: number;
  atlas: {
    file: 'visual.png';
    width: number;
    height: number;
    terrainCount: number;
    entries: AtlasEntry[];
  };
  binary: {
    file: 'visual.bin';
    terrainOffset: number;
    characterOffset: number;
    characterCount: number;
    terrainCount: number;
  };
  coverage: {
    canvas: number;
    content: number;
    walkable: number;
  };
  characters: CharacterRecord[];
  renders: {
    withCharacters: 'map.characters.png';
  };
  source: {
    kind: 'screenshots' | 'stitched';
    images: string[];
    stitched?: string;
    pixelScale?: number;
    nativeTileSize?: number;
  };
  timings: Record<string, number>;
  warnings: string[];
}

export interface TerrainModel {
  grid: GridSpec;
  tiles: Uint16Array;
  atlas: RgbaImage;
  entries: AtlasEntry[];
  coverage: number;
  contentCoverage: number;
  walkable: Uint8Array;
  confidence: Float32Array;
  kinds: Uint8Array;
  rawTiles: number;
  uniqueTiles: number;
  mergedTiles: number;
  dedupAuditPairs: number;
}

export interface CharacterSprite {
  record: CharacterRecord;
  rgba: RgbaImage;
}

export interface StaticCharacterSprite {
  record: StaticCharacterRecord;
  rgba: RgbaImage;
}

export interface BuildImageOptions {
  id: string;
  name?: string;
  game?: string;
  gameName?: string;
  inputDir?: string;
  pattern?: string;
  images?: string[];
  stitchedPath?: string;
  tileSize?: number | 'auto';
  characters?: boolean;
  characterSeeds?: CharacterSeed[];
  outDir?: string;
  maxShift?: number;
  spawn?: [number, number];
  signal?: AbortSignal;
  cropToContent?: boolean;
  dedupPercent?: number;
  sourceScale?: number;
  safeFs?: SafeFs;
  context?: AccessContext;
  maxImagePixels?: number;
  /**
   * Build entirely in memory and write nothing.
   *
   * `planImport` needs the real grid and tile size to describe the plan, but a
   * plan must not change the map directory: writing it twice — once when the
   * plan is made, once when it is confirmed — also means a plan that is never
   * confirmed leaves a half-built map behind. With `dryRun`, the result carries
   * the candidate base and artifacts and `persisted: false`.
   */
  dryRun?: boolean;
}

export interface BuildImageResult {
  base: BaseMap;
  walkable: Uint8Array;
  manifest: VisualManifest;
  visualBin: Buffer;
  visualPng: Buffer;
  charactersPng: Buffer;
  dyn?: DynState;
  timings: Record<string, number>;
  warnings: string[];
  /** False when `dryRun` was set: nothing was written, the files are candidates. */
  persisted: boolean;
  /**
   * What `base.hash` covers.
   *
   * A candidate hash is the content hash of a *fresh* map with these layers. It
   * matches what `commitImport` writes for a new map id. It does not describe the
   * version of an existing map that a re-import would produce, because that map's
   * version number changes while its content hash depends only on content.
   */
  hash_scope: 'fresh-map-only';
}

export interface RawVisualBinary {
  version: number;
  tileSize: number;
  cols: number;
  rows: number;
  origin: [number, number];
  canvas: [number, number];
  terrainCount: number;
  terrain: Uint16Array;
  characters: Array<{ x: number; y: number; atlasIndex: number; flags: number }>;
}
