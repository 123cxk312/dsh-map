import test from 'node:test';
import assert from 'node:assert/strict';
import { readFrames } from '../src/vision/ffmpeg.ts';
import type { VisionConfig } from '../src/vision/types.ts';

function config(): VisionConfig {
  return {
    crop: { x: 0, y: 0, width: 8, height: 8 },
    tile: { width: 4, height: 4 },
    origin: { x: 0, y: 0 },
    fps: 1,
    hudRows: 0,
    height: 2,
    minConfidence: 0.5,
    maxShiftTiles: 1,
    jumpHeight: 4,
    jumpDistance: 5,
  };
}

test('readFrames rejects a missing ffmpeg instead of crashing the process', async () => {
  await assert.rejects(
    async () => {
      for await (const _frame of readFrames('missing.mp4', config(), {
        ffmpeg: 'dsh-map-definitely-missing-ffmpeg',
        allowUnsafeFallback: true,
      })) {
        // no frames expected
      }
    },
    /ENOENT|ffmpeg/i,
  );
});

test('readFrames honors an already-aborted signal', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    async () => {
      for await (const _frame of readFrames('missing.mp4', config(), {
        ffmpeg: 'dsh-map-definitely-missing-ffmpeg',
        signal: controller.signal,
        allowUnsafeFallback: true,
      })) {
        // no frames expected
      }
    },
    /ABORTED/,
  );
});
