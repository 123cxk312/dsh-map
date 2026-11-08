import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { VisionConfig } from './types.ts';

export interface ReadFramesOptions {
  ffmpeg?: string;
  signal?: AbortSignal;
}

export function findFfmpeg(): string {
  const fromEnv = process.env.DSH_FFMPEG?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0 && existsSync(fromEnv)) return fromEnv;
  const candidates = [
    resolve('tools/ffmpeg/package/ffmpeg.exe'),
    resolve('tools/ffmpeg/ffmpeg.exe'),
    'ffmpeg',
  ];
  for (const candidate of candidates) {
    if (candidate === 'ffmpeg' || existsSync(candidate)) return candidate;
  }
  return 'ffmpeg';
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
  const ffmpeg = options.ffmpeg ?? findFfmpeg();
  const { crop, fps } = config;
  const filter = `fps=${fps},crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`;
  const child = spawn(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-an',
      '-i',
      video,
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
    for await (const chunk of stdout as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(size - filled, chunk.length - offset);
        chunk.copy(frame, filled, offset, offset + take);
        filled += take;
        offset += take;
        if (filled === size) {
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
