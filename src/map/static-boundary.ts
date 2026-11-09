import { decodeVisualBinary } from '../image/visual-format.ts';
import type { RawVisualBinary, VisualManifest } from '../image/types.ts';
import type { BaseMap, Issue } from './types.ts';

export const ERR_PLAYER_IN_BASE = 'ERR_PLAYER_IN_BASE';
export const ERR_PLAYER_IN_VISUAL = 'ERR_PLAYER_IN_VISUAL';

export class PlayerInStaticError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PlayerInStaticError';
    this.code = code;
  }
}

export function playerBaseIssues(base: BaseMap): Issue[] {
  const issues: Issue[] = [];
  for (const [index, poi] of (base.entities.pois ?? []).entries()) {
    if (poi.kind === 'player') {
      issues.push({
        path: `entities.pois[${index}].kind`,
        message: `player ${poi.id} must not appear in base; move it to dyn`,
        level: 'error',
      });
    }
  }
  return issues;
}

export function playerVisualIssues(
  manifest: VisualManifest,
  binary: RawVisualBinary,
): Issue[] {
  const issues: Issue[] = [];
  for (const [index, record] of manifest.characters.entries()) {
    if (record.kind === 'player') {
      issues.push({
        path: `visual.characters[${index}].kind`,
        message: `player ${record.id} must not appear in visual; move it to dyn`,
        level: 'error',
      });
    }
  }
  for (const [index, raw] of binary.characters.entries()) {
    if ((raw.flags & 1) !== 0) {
      issues.push({
        path: `visual.bin.characters[${index}].flags`,
        message: 'player flag is not allowed in static visual.bin',
        level: 'error',
      });
    }
  }
  return issues;
}

export function playerVisualIssuesFromBuffer(
  manifest: VisualManifest,
  buffer: Uint8Array,
): Issue[] {
  let binary: RawVisualBinary;
  try {
    binary = decodeVisualBinary(Buffer.from(buffer));
  } catch (error) {
    return [
      {
        path: 'visual.bin',
        message: `visual.bin is invalid: ${(error as Error).message}`,
        level: 'error',
      },
    ];
  }
  return playerVisualIssues(manifest, binary);
}

export function assertNoPlayerInBase(base: BaseMap): void {
  const issues = playerBaseIssues(base);
  if (issues.length === 0) return;
  throw new PlayerInStaticError(ERR_PLAYER_IN_BASE, issues.map((issue) => issue.message).join('; '));
}

export function assertNoPlayerInVisual(manifest: VisualManifest, binary: RawVisualBinary): void {
  const issues = playerVisualIssues(manifest, binary);
  if (issues.length === 0) return;
  throw new PlayerInStaticError(ERR_PLAYER_IN_VISUAL, issues.map((issue) => issue.message).join('; '));
}
