import { createHash } from 'node:crypto';
import type { HashString } from './types.ts';

export function sha256Bytes(data: string | Uint8Array): HashString {
  const hash = createHash('sha256');
  hash.update(data);
  return `sha256:${hash.digest('hex')}`;
}

export function sha256Text(text: string): HashString {
  return sha256Bytes(Buffer.from(text, 'utf8'));
}
