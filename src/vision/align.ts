import type { VisionConfig } from './types.ts';

export interface ShiftEstimate {
  shift: number;
  score: number;
  uncertain: boolean;
}

function edgeProfile(profile: Float32Array): Float32Array {
  const edges = new Float32Array(Math.max(0, profile.length - 1));
  for (let i = 0; i < edges.length; i++) edges[i] = Math.abs(profile[i + 1]! - profile[i]!);
  return edges;
}

export function columnProfile(
  frame: Buffer,
  frameWidth: number,
  frameHeight: number,
  config: VisionConfig,
): Float32Array {
  const profile = new Float32Array(frameWidth);
  const yStart = Math.max(0, config.origin.y + config.hudRows * config.tile.height + 2);
  const yEnd = Math.min(frameHeight, config.origin.y + (config.height - 2) * config.tile.height);
  let samples = 0;
  for (let y = yStart; y < yEnd; y += 4) {
    let index = y * frameWidth * 3;
    for (let x = 0; x < frameWidth; x++) {
      profile[x] = profile[x]! + 0.299 * frame[index]! + 0.587 * frame[index + 1]! + 0.114 * frame[index + 2]!;
      index += 3;
    }
    samples++;
  }
  if (samples > 0) {
    for (let x = 0; x < frameWidth; x++) profile[x] = profile[x]! / samples;
  }
  return profile;
}

export function estimateShift(
  previous: Float32Array,
  current: Float32Array,
  config: VisionConfig,
): ShiftEstimate {
  const previousEdges = edgeProfile(previous);
  const currentEdges = edgeProfile(current);
  const width = Math.min(previousEdges.length, currentEdges.length);
  const maxShift = Math.min(width - 80, Math.max(0, Math.round(config.maxShiftTiles * config.tile.width)));
  let bestShift = 0;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let shift = 0; shift <= maxShift; shift++) {
    const count = width - shift;
    if (count <= 40) break;
    let difference = 0;
    for (let x = 0; x < count; x++) {
      difference += Math.abs(previousEdges[x + shift]! - currentEdges[x]!);
    }
    const score = difference / count;
    if (score < bestScore) {
      bestScore = score;
      bestShift = shift;
    }
  }
  return { shift: bestShift, score: bestScore, uncertain: bestScore > 18 };
}
