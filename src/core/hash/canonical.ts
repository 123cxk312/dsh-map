import { sha256Text } from './digest.ts';
import type { HashString } from './types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError('canonical JSON does not support non-finite numbers');
    }
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function hashCanonical(domain: string, value: unknown): HashString {
  return sha256Text(`${domain}\n${canonicalJson(value)}`);
}

export function frameBytes(name: string, bytes: Uint8Array): Buffer {
  return Buffer.concat([
    Buffer.from(`${name}\0${bytes.length}\0`, 'utf8'),
    Buffer.from(bytes),
  ]);
}

export function frameText(name: string, text: string): Buffer {
  return frameBytes(name, Buffer.from(text, 'utf8'));
}

export { isRecord };
