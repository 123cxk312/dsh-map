import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import sharp from 'sharp';
import type { RgbImage, RgbaImage } from './types.ts';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export function matchesGlob(name: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return regex.test(name);
}

export async function listImages(dir: string, pattern = '*.png'): Promise<string[]> {
  const root = resolve(dir);
  const entries = await readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => IMAGE_EXTENSIONS.has(extname(name).toLowerCase()))
    .filter((name) => matchesGlob(name, pattern))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((name) => join(root, name));
}

export async function loadRgb(input: string | Buffer): Promise<RgbImage> {
  const pipeline = sharp(input).flatten({ background: '#000000' }).removeAlpha();
  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 3) throw new Error(`expected RGB image, got ${info.channels} channels`);
  return { width: info.width, height: info.height, data };
}

export async function loadRgba(input: string | Buffer): Promise<RgbaImage> {
  const { data, info } = await sharp(input)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error(`expected RGBA image, got ${info.channels} channels`);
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

export async function writeFileAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, data);
  await rename(temp, path);
}

export function imageBasenames(paths: string[]): string[] {
  return paths.map((path) => basename(path));
}
