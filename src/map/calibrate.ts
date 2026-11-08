import { affineCalibration } from './coord.ts';
import type { BaseMap, Calibration, Pos } from './types.ts';

export interface CalibrationPatch {
  screen?: Pos;
  calibration: Calibration;
}

interface VisualLike {
  canvas?: unknown;
  tileSize?: unknown;
  origin?: unknown;
}

interface VisionLike {
  crop?: unknown;
  tile?: unknown;
  origin?: unknown;
}

function isPos(value: unknown): value is Pos {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1])
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function calibrationFromVisualManifest(
  manifest: VisualLike,
): CalibrationPatch | undefined {
  const canvas = manifest.canvas;
  const origin = manifest.origin;
  const tileSize = positiveNumber(manifest.tileSize);
  if (!isPos(canvas) || !isPos(origin) || tileSize === undefined) return undefined;
  return {
    screen: [canvas[0], canvas[1]],
    calibration: affineCalibration(tileSize, tileSize, [origin[0], origin[1]]),
  };
}

export function calibrationFromVisionSummary(
  summary: VisionLike,
): CalibrationPatch | undefined {
  const crop = record(summary.crop);
  const tile = record(summary.tile);
  const origin = record(summary.origin);
  if (!crop || !tile || !origin) return undefined;
  const width = positiveNumber(crop.width);
  const height = positiveNumber(crop.height);
  const tileWidth = positiveNumber(tile.width);
  const tileHeight = positiveNumber(tile.height);
  const x = finiteNumber(origin.x);
  const y = finiteNumber(origin.y);
  if (
    width === undefined ||
    height === undefined ||
    tileWidth === undefined ||
    tileHeight === undefined ||
    x === undefined ||
    y === undefined
  ) {
    return undefined;
  }
  return {
    screen: [width, height],
    calibration: affineCalibration(tileWidth, tileHeight, [x, y], { method: 'vision' }),
  };
}

export function deriveCalibration(base: BaseMap, visual: unknown): CalibrationPatch {
  const manifest = record(visual);
  if (manifest) {
    const patch = calibrationFromVisualManifest(manifest as VisualLike);
    if (patch) return patch;
  }
  const vision = record(base.ext?.vision);
  if (vision) {
    const patch = calibrationFromVisionSummary(vision as VisionLike);
    if (patch) return patch;
  }
  return {
    calibration: { type: 'none', matrix: [], rmse: 0, method: 'manual' },
  };
}

export function describeCalibration(patch: CalibrationPatch): string {
  const parts = [`type=${patch.calibration.type}`];
  if (patch.screen) parts.push(`screen=${patch.screen[0]}x${patch.screen[1]}`);
  if (patch.calibration.matrix.length > 0) {
    parts.push(`matrix=[${patch.calibration.matrix.join(',')}]`);
  }
  parts.push(`rmse=${patch.calibration.rmse}`);
  return parts.join(' ');
}
