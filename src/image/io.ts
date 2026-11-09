import { readdir } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { assertSafeFsOrFallback } from '../security/index.ts';
import type { AccessContext, SafeFs } from '../security/index.ts';
import { ImageError } from './errors.ts';
import type { RgbImage, RgbaImage } from './types.ts';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function imageReadError(error: unknown): ImageError {
  const message = `failed to read image: ${error instanceof Error ? error.message : String(error)}`;
  return new ImageError(
    /pixel limit|too large|exceeds/i.test(message) ? 'IMAGE_TOO_LARGE' : 'IMAGE_UNSUPPORTED_IMAGE',
    message,
  );
}

export function matchesGlob(name: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return regex.test(name);
}

export interface ListImagesOptions {
  safeFs?: SafeFs;
  maxFiles?: number;
  context?: AccessContext;
  allowUnsafeFallback?: boolean;
}

export async function listImages(
  dir: string,
  pattern = '*.png',
  options: ListImagesOptions = {},
): Promise<string[]> {
  assertSafeFsOrFallback(options.safeFs, 'listImages', options);
  const root = resolve(dir);
  const safeFs = options.safeFs;
  const context = options.context;
  const realRoot =
    safeFs === undefined
      ? root
      : (
          await safeFs.resolve({
            path: root,
            mode: 'list',
            purpose: 'input',
            ...(context === undefined ? {} : { context }),
          })
        ).realPath;
  const entries =
    safeFs === undefined
      ? await readdir(realRoot, { withFileTypes: true })
      : await safeFs.readdir({
          path: root,
          mode: 'list',
          purpose: 'input',
          ...(context === undefined ? {} : { context }),
        });
  const names = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => IMAGE_EXTENSIONS.has(extname(name).toLowerCase()))
    .filter((name) => matchesGlob(name, pattern))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (options.maxFiles !== undefined && names.length > options.maxFiles) {
    throw new ImageError(
      'IMAGE_TOO_MANY_FILES',
      `${names.length} images matched, limit is ${options.maxFiles}`,
    );
  }
  return names.map((name) => join(realRoot, name));
}

export interface LoadImageOptions {
  safeFs?: SafeFs;
  maxPixels?: number;
  context?: AccessContext;
  allowUnsafeFallback?: boolean;
}

async function readImageInput(
  input: string | Buffer,
  safeFs: SafeFs | undefined,
  context: AccessContext | undefined,
): Promise<string | Buffer> {
  if (safeFs === undefined || typeof input !== 'string') return input;
  return safeFs.readFile({
    path: input,
    mode: 'read',
    purpose: 'input',
    ...(context === undefined ? {} : { context }),
  });
}

export async function loadRgb(
  input: string | Buffer,
  options: LoadImageOptions = {},
): Promise<RgbImage> {
  assertSafeFsOrFallback(options.safeFs, 'loadRgb', options);
  const source = await readImageInput(input, options.safeFs, options.context);
  const pipeline = sharp(
    source,
    options.maxPixels === undefined ? {} : { limitInputPixels: options.maxPixels },
  )
    .flatten({ background: '#000000' })
    .removeAlpha();
  const { data, info } = await pipeline
    .raw()
    .toBuffer({ resolveWithObject: true })
    .catch((error: unknown) => {
      throw imageReadError(error);
    });
  if (info.channels !== 3) {
    throw new ImageError('IMAGE_UNSUPPORTED_IMAGE', `expected RGB image, got ${info.channels} channels`);
  }
  return { width: info.width, height: info.height, data };
}

export async function loadRgba(
  input: string | Buffer,
  options: LoadImageOptions = {},
): Promise<RgbaImage> {
  assertSafeFsOrFallback(options.safeFs, 'loadRgba', options);
  const source = await readImageInput(input, options.safeFs, options.context);
  const { data, info } = await sharp(
    source,
    options.maxPixels === undefined ? {} : { limitInputPixels: options.maxPixels },
  )
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
    .catch((error: unknown) => {
      throw imageReadError(error);
    });
  if (info.channels !== 4) {
    throw new ImageError('IMAGE_UNSUPPORTED_IMAGE', `expected RGBA image, got ${info.channels} channels`);
  }
  return { width: info.width, height: info.height, data };
}

export function toGray(rgb: RgbImage): Uint8Array {
  const { width, height, data } = rgb;
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 3) {
    gray[i] = (data[p]! * 77 + data[p + 1]! * 150 + data[p + 2]! * 29) >> 8;
  }
  return gray;
}

export async function encodePng(
  data: Buffer,
  width: number,
  height: number,
  channels: 3 | 4,
): Promise<Buffer> {
  return sharp(data, { raw: { width, height, channels } }).png({ compressionLevel: 6 }).toBuffer();
}

export function imageBasenames(paths: string[]): string[] {
  return paths.map((path) => basename(path));
}
