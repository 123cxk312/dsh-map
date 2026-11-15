import { basename } from 'node:path';
import type { BaseMap } from '../map/types.ts';
import { DEFAULT_SECURITY_LIMITS } from '../security/index.ts';
import type { AccessContext, SafeFs } from '../security/index.ts';
import { TileAccumulator } from './accumulate.ts';
import { classifyTile } from './classify.ts';
import { columnProfile, estimateShift } from './align.ts';
import { buildVisionMap, flagpoleFromPosition } from './build.ts';
import { readFrames } from './ffmpeg.ts';
import type { TileLabel, TileStat, VisionConfig, VisionResult, VisionSummary } from './types.ts';

export interface VisionOptions {
  id: string;
  name: string;
  game?: string;
  ffmpeg?: string;
  signal?: AbortSignal;
  overrides?: Record<string, TileLabel>;
  onProgress?: (frames: number) => void;
  safeFs?: SafeFs;
  context?: AccessContext;
  maxFrames?: number;
  maxDurationSec?: number;
  allowUnsafeFallback?: boolean;
}

function detectFlagpole(
  frames: Array<{ frame: Buffer; offset: number }>,
  config: VisionConfig,
  frameWidth: number,
  frameHeight: number,
): number | undefined {
  let bestX: number | undefined;
  let bestRun = 0;
  for (const { frame, offset } of frames) {
    const yStart = Math.max(0, config.origin.y + config.hudRows * config.tile.height);
    const yEnd = Math.min(frameHeight, config.origin.y + (config.height - 2) * config.tile.height);
    for (let x = 0; x < frameWidth; x++) {
      let greenCount = 0;
      for (let y = yStart; y < yEnd; y++) {
        const index = (y * frameWidth + x) * 3;
        const r = frame[index]!;
        const g = frame[index + 1]!;
        const b = frame[index + 2]!;
        if (g > 110 && g - r > 30 && g - b > 20) greenCount++;
      }
      if (greenCount > bestRun && greenCount >= config.tile.height * 3) {
        bestRun = greenCount;
        bestX = Math.round((x + offset - config.origin.x) / config.tile.width);
      }
    }
  }
  return bestX;
}

export async function buildVisionMapFromVideo(
  video: string,
  config: VisionConfig,
  options: VisionOptions,
): Promise<VisionResult> {
  const frameWidth = config.crop.width;
  const frameHeight = config.crop.height;
  const accumulator = new TileAccumulator();
  const recent: Array<{ frame: Buffer; offset: number }> = [];
  let previousProfile: Float32Array | undefined;
  let offset = 0;
  let frames = 0;
  let minShift = Number.POSITIVE_INFINITY;
  let maxShift = 0;
  let uncertainShifts = 0;

  for await (const frame of readFrames(video, config, {
    ...(options.ffmpeg === undefined ? {} : { ffmpeg: options.ffmpeg }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.safeFs === undefined ? {} : { safeFs: options.safeFs }),
    ...(options.context === undefined ? {} : { context: options.context }),
    maxFrames: options.maxFrames ?? DEFAULT_SECURITY_LIMITS.maxVideoFrames,
    maxDurationSec: options.maxDurationSec ?? DEFAULT_SECURITY_LIMITS.maxVideoDurationSec,
    ...(options.allowUnsafeFallback === undefined
      ? {}
      : { allowUnsafeFallback: options.allowUnsafeFallback }),
  })) {
    const profile = columnProfile(frame, frameWidth, frameHeight, config);
    if (previousProfile !== undefined) {
      const estimate = estimateShift(previousProfile, profile, config);
      offset += estimate.shift;
      minShift = Math.min(minShift, estimate.shift);
      maxShift = Math.max(maxShift, estimate.shift);
      if (estimate.uncertain) uncertainShifts++;
    }
    previousProfile = profile;

    const gxStart = Math.ceil((offset - config.origin.x) / config.tile.width);
    const gxEnd = Math.floor(
      (offset + frameWidth - config.origin.x - config.tile.width) / config.tile.width,
    );
    for (let row = config.hudRows; row < config.height; row++) {
      const screenY = config.origin.y + row * config.tile.height;
      if (screenY >= frameHeight) break;
      const sampleHeight = Math.min(config.tile.height, frameHeight - screenY);
      if (sampleHeight < config.tile.height * 0.5) continue;
      for (let gx = gxStart; gx <= gxEnd; gx++) {
        const screenX = config.origin.x + gx * config.tile.width - offset;
        if (screenX < 0 || screenX + config.tile.width > frameWidth) continue;
        const observation = classifyTile(
          frame,
          frameWidth,
          screenX,
          screenY,
          config.tile.width,
          sampleHeight,
        );
        accumulator.observe(gx, row, observation.label);
      }
    }

    recent.push({ frame, offset });
    if (recent.length > 12) recent.shift();
    frames++;
    options.onProgress?.(frames);
  }

  if (frames === 0) throw new Error('no frames were decoded');
  const width = accumulator.maxX + 1;
  const height = config.height;
  const stats = accumulator.resolve(config.minConfidence);
  for (const [key, label] of Object.entries(options.overrides ?? {})) {
    const stat = stats.get(key);
    if (stat) stat.label = label;
  }
  const flagpoleX = detectFlagpole(recent, config, frameWidth, frameHeight);
  const flagpole =
    flagpoleX === undefined
      ? { x: Math.max(0, width - 2), y: Math.max(0, height - 2), detected: false }
      : { x: Math.min(width - 1, Math.max(0, flagpoleX)), y: Math.max(0, height - 2), detected: true };
  const built = buildVisionMap(stats, {
    id: options.id,
    name: options.name,
    ...(options.game === undefined ? {} : { game: options.game }),
    width,
    height,
    config,
    video: basename(video),
    frames,
    minShift: Number.isFinite(minShift) ? minShift : 0,
    maxShift,
    uncertainShifts,
    flagpole,
  });

  if (flagpole.detected) {
    const goal = flagpoleFromPosition(flagpole.x, built.solid, width, height);
    const objective = built.base.entities.objectives?.[0];
    if (objective) objective.pos = goal;
    built.summary.flagpole = { x: goal[0], y: goal[1], detected: true };
    const vision = built.base.ext?.vision as VisionSummary | undefined;
    if (vision) vision.flagpole = { x: goal[0], y: goal[1], detected: true };
  }

  return { base: built.base, solid: built.solid, stats, summary: built.summary };
}

export type { BaseMap, TileStat, VisionConfig, VisionResult, VisionSummary };
export type {
  CaptureAnnotation,
  LadderObservation,
  BlockerObservation,
  PixelBox,
  AnnotationVerdict,
} from './adapters.ts';
export { ANNOTATION_CONFIDENCE, annotationVerdict } from './adapters.ts';
export type {
  LadderTile,
  DroppedLadderTile,
  LadderProjection,
  LadderProjectionOptions,
} from './ladder-projection.ts';
export {
  projectBox,
  projectLadderAnnotation,
  applyLadderTiles,
  LADDER_AUTO_CONFIDENCE,
} from './ladder-projection.ts';
