import type { BaseMap } from '../map/types.ts';

export type TileLabel = 'empty' | 'solid' | 'pipe' | 'hill' | 'cloud' | 'coin' | 'player' | 'unknown';

export interface CropSpec {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TileSize {
  width: number;
  height: number;
}

export interface OriginSpec {
  x: number;
  y: number;
}

export interface VisionConfig {
  crop: CropSpec;
  tile: TileSize;
  origin: OriginSpec;
  fps: number;
  hudRows: number;
  height: number;
  minConfidence: number;
  maxShiftTiles: number;
  jumpHeight: number;
  jumpDistance: number;
}

export interface ColorFractions {
  blue: number;
  brown: number;
  brightGreen: number;
  darkGreen: number;
  white: number;
  yellow: number;
  red: number;
  black: number;
}

export interface TileObservation {
  label: TileLabel;
  confidence: number;
  fractions: ColorFractions;
}

export interface TileStat {
  label: TileLabel;
  confidence: number;
  total: number;
  counts: Partial<Record<TileLabel, number>>;
}

export interface VisionSummary {
  video: string;
  frames: number;
  width: number;
  height: number;
  solidTiles: number;
  unknownTiles: number;
  platforms: number;
  pipes: number;
  jumpLinks: number;
  minShift: number;
  maxShift: number;
  uncertainShifts: number;
  flagpole: { x: number; y: number; detected: boolean } | null;
  labels: Partial<Record<TileLabel, number>>;
  crop: CropSpec;
  tile: TileSize;
  origin: OriginSpec;
  fps: number;
}

export interface VisionResult {
  base: BaseMap;
  solid: Uint8Array;
  stats: Map<string, TileStat>;
  summary: VisionSummary;
}
