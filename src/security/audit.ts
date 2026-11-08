import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AccessMode, FsErrorCode } from './types.ts';

export interface AuditEvent {
  readonly ts: string;
  readonly level: 'info' | 'warn' | 'error';
  readonly tool?: string;
  readonly callId?: string;
  readonly op: AccessMode;
  readonly decision: 'allow' | 'deny' | 'degrade';
  readonly code?: FsErrorCode;
  readonly root?: string;
  readonly rootLabel?: string;
  readonly relative?: string;
  readonly pathHash?: string;
  readonly size?: number;
  readonly durationMs?: number;
}

export interface AuditSink {
  write(event: AuditEvent): void;
}

export interface JsonlAuditOptions {
  readonly redactPaths: boolean;
  readonly maxBytes: number;
  readonly maxFiles: number;
}

function pathHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function redact(event: AuditEvent, options: JsonlAuditOptions): AuditEvent {
  if (!options.redactPaths) return event;
  if (event.root === undefined) return event;
  return {
    ...event,
    root: event.rootLabel ?? event.pathHash ?? pathHash(event.root),
  };
}

function rotate(file: string, maxFiles: number): void {
  if (maxFiles < 1) {
    rmSync(file, { force: true });
    return;
  }
  for (let index = maxFiles - 1; index >= 1; index--) {
    const from = `${file}.${index}`;
    if (!existsSync(from)) continue;
    const to = `${file}.${index + 1}`;
    if (index + 1 > maxFiles) {
      rmSync(from, { force: true });
      continue;
    }
    if (existsSync(to)) rmSync(to, { force: true });
    renameSync(from, to);
  }
  const first = `${file}.1`;
  if (existsSync(first)) rmSync(first, { force: true });
  renameSync(file, first);
}

/**
 * Append-only JSONL audit sink. Audit failures never break the tool call;
 * the first failure is reported once on stderr.
 */
export function createJsonlAuditSink(file: string, options: JsonlAuditOptions): AuditSink {
  const target = resolve(file);
  try {
    if (lstatSync(target).isSymbolicLink()) {
      throw new Error(`audit file is a symlink: ${target}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let warned = false;
  return {
    write(event: AuditEvent): void {
      try {
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(target) && statSync(target).size >= options.maxBytes) {
          rotate(target, options.maxFiles);
        }
        appendFileSync(target, `${JSON.stringify(redact(event, options))}\n`, 'utf8');
      } catch (error) {
        if (!warned) {
          warned = true;
          console.warn(`[dsh-map/security] audit write failed: ${(error as Error).message}`);
        }
      }
    },
  };
}
