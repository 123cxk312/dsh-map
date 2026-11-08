import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { assertSafeFsOrFallback } from '../security/index.ts';
import type { AccessContext, SafeFs } from '../security/index.ts';
import type { VisionConfig } from './types.ts';

export interface ReadFramesOptions {
  ffmpeg?: string;
  signal?: AbortSignal;
  safeFs?: SafeFs;
  context?: AccessContext;
  maxFrames?: number;
  maxDurationSec?: number;
  allowUnsafeFallback?: boolean;
}

const BUNDLED_FFMPEG_ROOT = resolve('tools/ffmpeg');

function allowedFfmpegRoots(): string[] {
  const roots = [BUNDLED_FFMPEG_ROOT];
  const configured = process.env.DSH_MAP_FFMPEG_ROOT?.trim();
  if (configured !== undefined && configured.length > 0) roots.push(resolve(configured));
  return roots;
}

/** Only bundled ffmpeg, or an executable under DSH_MAP_FFMPEG_ROOT, is trusted. */
export function assertAllowedFfmpeg(candidate: string): string {
  if (!/[\\/]/.test(candidate)) {
    throw new Error(`FFMPEG_NOT_ALLOWED: ${candidate} must be an explicit file path`);
  }
  let executable: string;
  try {
    executable = realpathSync(resolve(candidate));
  } catch {
    throw new Error(`FFMPEG_NOT_FOUND: ${candidate}`);
  }
  for (const root of allowedFfmpegRoots()) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      continue;
    }
    const rel = relative(realRoot, executable);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return executable;
  }
  throw new Error(`FFMPEG_NOT_ALLOWED: ${candidate}`);
}

export function findFfmpeg(): string {
  const fromEnv = process.env.DSH_FFMPEG?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) return assertAllowedFfmpeg(fromEnv);
  const candidates = [
    resolve('tools/ffmpeg/package/ffmpeg.exe'),
    resolve('tools/ffmpeg/ffmpeg.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return assertAllowedFfmpeg(candidate);
  }
  throw new Error(
    'FFMPEG_NOT_FOUND: bundled ffmpeg is missing; set DSH_MAP_FFMPEG_ROOT to an allowed directory',
  );
}

export function frameSize(config: VisionConfig): number {
  return config.crop.width * config.crop.height * 3;
}

export async function* readFrames(
  video: string,
  config: VisionConfig,
  options: ReadFramesOptions = {},
): AsyncGenerator<Buffer> {
  if (options.signal?.aborted) throw new Error('ABORTED');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(video)) {
    throw new Error('remote video URLs are not supported');
  }
  assertSafeFsOrFallback(options.safeFs, 'readFrames', options);
  const ffmpeg =
    options.ffmpeg === undefined ? findFfmpeg() : assertAllowedFfmpeg(options.ffmpeg);
  let input = video;
  if (options.safeFs !== undefined) {
    const resolved = await options.safeFs.resolve({
      path: video,
      mode: 'read',
      purpose: 'input',
      ...(options.context === undefined ? {} : { context: options.context }),
    });
    input = resolved.realPath;
  }
  const { crop, fps } = config;
  const filter = `fps=${fps},crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`;
  const child = spawn(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-an',
      '-protocol_whitelist',
      'file',
      ...(options.maxDurationSec === undefined ? [] : ['-t', String(options.maxDurationSec)]),
      '-i',
      input,
      '-vf',
      filter,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (!child.stdout) throw new Error('ffmpeg stdout is unavailable');
  const stdout = child.stdout;
  const size = frameSize(config);
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = `${stderr}${chunk}`;
    if (stderr.length > 8000) stderr = stderr.slice(-8000);
  });
  const closed = new Promise<{ code: number; error?: Error }>((resolveClose) => {
    child.once('close', (code) => resolveClose({ code: code ?? -1 }));
    child.once('error', (error) => resolveClose({ code: -1, error }));
  });
  const abort = (): void => {
    if (!child.killed) child.kill();
  };
  options.signal?.addEventListener('abort', abort, { once: true });

  try {
    let frame = Buffer.allocUnsafe(size);
    let filled = 0;
    let frames = 0;
    for await (const chunk of stdout as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(size - filled, chunk.length - offset);
        chunk.copy(frame, filled, offset, offset + take);
        filled += take;
        offset += take;
        if (filled === size) {
          if (options.maxFrames !== undefined && frames >= options.maxFrames) {
            throw new Error(
              `TOO_MANY_FRAMES: decoder produced more than ${options.maxFrames} frames`,
            );
          }
          frames++;
          yield frame;
          frame = Buffer.allocUnsafe(size);
          filled = 0;
        }
      }
    }
    const result = await closed;
    if (result.error) {
      throw new Error(`ffmpeg failed: ${result.error.message}`);
    }
    if (result.code !== 0) {
      throw new Error(
        `ffmpeg exited with code ${result.code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
      );
    }
  } finally {
    options.signal?.removeEventListener('abort', abort);
    if (!child.killed) child.kill();
  }
}
