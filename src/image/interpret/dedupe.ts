import type { FrameObs } from './types.ts';

/** Thumbnail edge used for duplicate detection, in cells. */
const THUMB = 16;

/**
 * A near-duplicate pair and how close it is.
 *
 * `mad` is the mean absolute difference of the thumbnails, in grey levels; lower is
 * more similar.
 */
export interface DuplicatePair {
  readonly a: number;
  readonly b: number;
  readonly mad: number;
}

/**
 * Detect frames that show the same screen and keep one of each group.
 *
 * The capture is 70 frames taken while walking, and it contains 26 pairs that are the
 * same view — measured with a 16x16 thumbnail and a mean absolute difference below 2,
 * which is exactly the count the design document records. Keeping them would double-count
 * every observation of those cells and bias the per-cell vote.
 *
 * The comparison is on a 16x16 thumbnail of the native grey buffer rather than on raw
 * pixels: a per-pixel test finds only 2 exact duplicates (the file is JPEG, so identical
 * views differ by compression noise), while the thumbnail finds all 26.
 *
 * @param frames - frames in capture order.
 * @param options - `maxMad` defaults to 2; `thumb` to 16.
 * @returns the unique frames, in capture order, and the pairs that were merged.
 */
export function dedupeFrames(
  frames: readonly FrameObs[],
  options: { maxMad?: number; thumb?: number } = {},
): { unique: FrameObs[]; dupPairs: Array<[number, number]> } {
  const maxMad = options.maxMad ?? 2;
  const thumb = Math.max(2, Math.trunc(options.thumb ?? THUMB));
  const thumbs = frames.map((frame) => thumbnail(frame, thumb));
  const merged = new Set<number>();
  const dupPairs: Array<[number, number]> = [];

  for (let i = 0; i < frames.length; i++) {
    if (merged.has(i)) continue;
    for (let j = i + 1; j < frames.length; j++) {
      if (merged.has(j)) continue;
      if (mad(thumbs[i]!, thumbs[j]!) >= maxMad) continue;
      merged.add(j);
      dupPairs.push([frames[i]!.index, frames[j]!.index]);
    }
  }

  return {
    unique: frames.filter((_, index) => !merged.has(index)),
    dupPairs,
  };
}

/** Report every near-duplicate pair, for diagnostics. */
export function duplicatePairs(
  frames: readonly FrameObs[],
  options: { maxMad?: number; thumb?: number } = {},
): DuplicatePair[] {
  const maxMad = options.maxMad ?? 2;
  const thumb = Math.max(2, Math.trunc(options.thumb ?? THUMB));
  const thumbs = frames.map((frame) => thumbnail(frame, thumb));
  const pairs: DuplicatePair[] = [];
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) {
      const value = mad(thumbs[i]!, thumbs[j]!);
      if (value < maxMad) pairs.push({ a: frames[i]!.index, b: frames[j]!.index, mad: value });
    }
  }
  return pairs;
}

/** Downsample a frame's grey buffer to a square thumbnail of block means. */
function thumbnail(frame: FrameObs, size: number): Float64Array {
  const out = new Float64Array(size * size);
  const scaleX = frame.width / size;
  const scaleY = frame.height / size;
  for (let ty = 0; ty < size; ty++) {
    const y0 = Math.floor(ty * scaleY);
    const y1 = Math.max(y0 + 1, Math.floor((ty + 1) * scaleY));
    for (let tx = 0; tx < size; tx++) {
      const x0 = Math.floor(tx * scaleX);
      const x1 = Math.max(x0 + 1, Math.floor((tx + 1) * scaleX));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * frame.width;
        for (let x = x0; x < x1; x++) {
          sum += frame.gray[row + x]!;
          count += 1;
        }
      }
      out[ty * size + tx] = count === 0 ? 0 : sum / count;
    }
  }
  return out;
}

/** Mean absolute difference between two equal-length arrays. */
function mad(a: Float64Array, b: Float64Array): number {
  const length = Math.min(a.length, b.length);
  if (length === 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let i = 0; i < length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / length;
}
