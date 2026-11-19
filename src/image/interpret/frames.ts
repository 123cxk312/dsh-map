import { basename, join } from 'node:path';
import type { SafeFs } from '../../security/index.ts';
import { listImages, loadRgb } from '../io.ts';
import { contentBox, detectNativeScale, undouble } from './lattice.ts';
import type { FrameObs } from './types.ts';

/**
 * Load the capture directory and normalise every frame to native resolution.
 *
 * Three things happen here and nowhere else:
 *
 * 1. A frame whose game window occupies only part of the file is cropped to its lit box
 *    first. One frame of the shipped capture is a 544x416 native image in the top-left
 *    corner of a 1088x832 black canvas; without the crop its right and bottom halves would
 *    be sampled as observed `void` cells that were never on screen.
 * 2. The 2x nearest-neighbour scale is detected per frame rather than assumed, and the
 *    frame is undoubled by taking the top-left pixel of each block. Averaging would blur
 *    the very seam the lattice depends on.
 * 3. `gray` and `rgb` are produced at the same native size, so a later stage cannot
 *    accidentally index a native coordinate into a doubled buffer. That mismatch is the
 *    "two units" fault in its most literal form.
 *
 * @param inputDir - directory of PNG captures.
 * @param options - `safeFs` for access control, `signal` to abort.
 * @returns frames in name order, each with its detected scale.
 */
export async function loadFrames(
  inputDir: string,
  options: { safeFs?: SafeFs; signal?: AbortSignal } = {},
): Promise<FrameObs[]> {
  const paths = await listImages(inputDir, '*.png', {
    ...(options.safeFs === undefined ? {} : { safeFs: options.safeFs }),
  });
  const names = [...paths].sort();
  const frames: FrameObs[] = [];

  for (const [index, path] of names.entries()) {
    if (options.signal?.aborted === true) break;
    const image = await loadRgb(path, {
      ...(options.safeFs === undefined ? {} : { safeFs: options.safeFs }),
    });
    let fileGray = toGrayNative(image.width, image.height, image.data);
    let fileWidth = image.width;
    let fileHeight = image.height;
    let fileRgb = image.data;

    const box = contentBox(fileGray, image.width, image.height);
    if (box !== undefined) {
      const cropped = cropRgb(fileRgb, fileWidth, box);
      fileRgb = cropped.rgb;
      fileWidth = box.w;
      fileHeight = box.h;
      fileGray = toGrayNative(fileWidth, fileHeight, fileRgb);
    }

    const detected = detectNativeScale(fileGray, fileWidth, fileHeight);
    const native = detected.scale === 2
      ? {
          ...undouble(fileGray, fileWidth, fileHeight),
          rgb: undoubleRgb(fileRgb, fileWidth, fileHeight),
        }
      : { gray: fileGray, w: fileWidth, h: fileHeight, rgb: fileRgb };

    frames.push({
      index: index + 1,
      name: basename(path),
      width: native.w,
      height: native.h,
      rgb: native.rgb,
      gray: native.gray,
      scale: detected.scale,
    });
  }

  return frames;
}

/** Copy a sub-rectangle out of an RGB buffer. */
function cropRgb(
  rgb: Buffer,
  sourceWidth: number,
  box: { x: number; y: number; w: number; h: number },
): { rgb: Buffer } {
  const out = Buffer.allocUnsafe(box.w * box.h * 3);
  for (let y = 0; y < box.h; y++) {
    const source = ((box.y + y) * sourceWidth + box.x) * 3;
    rgb.copy(out, y * box.w * 3, source, source + box.w * 3);
  }
  return { rgb: out };
}

/** Rec. 601 luminance, one byte per pixel. */
function toGrayNative(width: number, height: number, rgb: Buffer): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i++) {
    const offset = i * 3;
    out[i] = ((rgb[offset]! * 299 + rgb[offset + 1]! * 587 + rgb[offset + 2]! * 114) / 1000) | 0;
  }
  return out;
}

/** Undouble RGB by the same rule as the grey buffer: top-left pixel of each block. */
function undoubleRgb(rgb: Buffer, w: number, h: number): Buffer {
  const nw = w >> 1;
  const nh = h >> 1;
  const out = Buffer.allocUnsafe(nw * nh * 3);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const source = ((y * 2) * w + x * 2) * 3;
      const target = (y * nw + x) * 3;
      out[target] = rgb[source]!;
      out[target + 1] = rgb[source + 1]!;
      out[target + 2] = rgb[source + 2]!;
    }
  }
  return out;
}

/** Absolute path of one frame inside an input directory. */
export function framePath(inputDir: string, frame: FrameObs): string {
  return join(inputDir, frame.name);
}
