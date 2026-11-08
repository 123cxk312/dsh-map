import type { SecurityLimits } from './types.ts';

export const DEFAULT_SECURITY_LIMITS: SecurityLimits = {
  maxReadBytes: 64 * 1024 * 1024,
  maxWriteBytes: 256 * 1024 * 1024,
  maxImportBytes: 64 * 1024 * 1024,
  maxImagePixels: 100_000_000,
  maxMapTiles: 16_777_216,
  maxFilesPerDir: 10_000,
  maxVideoFrames: 100_000,
  maxVideoDurationSec: 7_200,
};

export function resolveSecurityLimits(partial?: Partial<SecurityLimits>): SecurityLimits {
  return { ...DEFAULT_SECURITY_LIMITS, ...partial };
}
