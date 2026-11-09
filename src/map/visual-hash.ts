import { createHash } from 'node:crypto';
import { decodeVisualBinary } from '../image/visual-format.ts';
import type { RawVisualBinary, VisualManifest } from '../image/types.ts';
import { canonicalJson } from './hash.ts';

export const VISUAL_HASH_SCHEMA = 'dsh-map/visual-hash/2';

export class VisualHashError extends Error {
  readonly code: string;

  constructor(message: string, code = 'VISUAL_INVALID') {
    super(message);
    this.name = 'VisualHashError';
    this.code = code;
  }
}

export interface VisualHashOptions {
  /** Migration-only: accept legacy visual/2 player records. */
  allowPlayer?: boolean;
}

interface VisualCharacterProjection {
  id: string;
  kind: 'player' | 'npc';
  pos: [number, number];
  confidence: number | null;
  sprite: string;
}

function samePos(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  return a !== undefined && b !== undefined && a.length === 2 && b.length === 2 && a[0] === b[0] && a[1] === b[1];
}

function visualCharacterKind(flags: number): 'player' | 'npc' {
  if ((flags & 1) !== 0) return 'player';
  if ((flags & 2) !== 0) return 'npc';
  throw new VisualHashError(`invalid character flags: ${flags}`);
}

function atlasHash(manifest: VisualManifest, index: number, expected: 'terrain' | 'character'): string {
  const entry = manifest.atlas.entries.find((item) => item.index === index);
  if (entry === undefined) {
    throw new VisualHashError(`visual atlas entry ${index} is missing`);
  }
  if (entry.kind !== expected) {
    throw new VisualHashError(`visual atlas entry ${index} is ${entry.kind}, expected ${expected}`);
  }
  return entry.hash;
}

export function visualSemanticProjection(
  manifest: VisualManifest,
  binary: RawVisualBinary,
  options: VisualHashOptions = {},
): Record<string, unknown> {
  if (manifest.schema !== 'dsh-map/visual/2' && manifest.schema !== 'dsh-map/visual/3') {
    throw new VisualHashError(`unsupported visual schema: ${String(manifest.schema)}`);
  }
  if (manifest.tileSize !== binary.tileSize) {
    throw new VisualHashError(
      `visual tileSize mismatch: manifest=${manifest.tileSize} binary=${binary.tileSize}`,
    );
  }
  if (!samePos(manifest.origin, binary.origin)) {
    throw new VisualHashError(
      `visual origin mismatch: manifest=${JSON.stringify(manifest.origin)} binary=${JSON.stringify(binary.origin)}`,
    );
  }
  if (manifest.grid[0] !== binary.cols || manifest.grid[1] !== binary.rows) {
    throw new VisualHashError(
      `visual grid mismatch: manifest=${manifest.grid.join('x')} binary=${binary.cols}x${binary.rows}`,
    );
  }

  const terrain: Array<string | null> = new Array(binary.terrain.length);
  for (let index = 0; index < binary.terrain.length; index++) {
    const atlasIndex = binary.terrain[index]!;
    terrain[index] = atlasIndex === 0xffff ? null : atlasHash(manifest, atlasIndex, 'terrain');
  }

  if (manifest.characters.length !== binary.characters.length) {
    throw new VisualHashError(
      `visual character count mismatch: manifest=${manifest.characters.length} binary=${binary.characters.length}`,
    );
  }
  const characters: VisualCharacterProjection[] = [];
  for (let index = 0; index < binary.characters.length; index++) {
    const raw = binary.characters[index]!;
    const record = manifest.characters[index]!;
    if (raw.x !== record.pos[0] || raw.y !== record.pos[1]) {
      throw new VisualHashError(
        `visual character ${record.id} position mismatch: manifest=${record.pos.join(',')} binary=${raw.x},${raw.y}`,
      );
    }
    if (raw.atlasIndex !== record.atlasIndex) {
      throw new VisualHashError(
        `visual character ${record.id} atlas index mismatch: manifest=${record.atlasIndex} binary=${raw.atlasIndex}`,
      );
    }
    const kind = visualCharacterKind(raw.flags);
    if (kind !== record.kind) {
      throw new VisualHashError(
        `visual character ${record.id} kind mismatch: manifest=${record.kind} binary=${kind}`,
      );
    }
    if (kind === 'player' && options.allowPlayer !== true) {
      throw new VisualHashError(
        `player ${record.id} must not appear in static visual`,
        'ERR_PLAYER_IN_VISUAL',
      );
    }
    if (manifest.schema === 'dsh-map/visual/3' && kind === 'player') {
      throw new VisualHashError(
        `visual/3 does not allow player ${record.id}; move it to dyn`,
        'ERR_PLAYER_IN_VISUAL',
      );
    }
    characters.push({
      id: record.id,
      kind,
      pos: [raw.x, raw.y],
      confidence: record.confidence ?? null,
      sprite: atlasHash(manifest, raw.atlasIndex, 'character'),
    });
  }
  characters.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return {
    schema: VISUAL_HASH_SCHEMA,
    tileSize: binary.tileSize,
    origin: binary.origin,
    grid: [binary.cols, binary.rows],
    screen: manifest.screen ?? null,
    calibration:
      manifest.calibration === undefined
        ? null
        : {
            type: manifest.calibration.type,
            matrix: manifest.calibration.matrix,
            rmse: manifest.calibration.rmse,
          },
    terrain,
    characters,
  };
}

export function visualHashFromBuffers(
  manifest: VisualManifest,
  buffer: Uint8Array,
  options: VisualHashOptions = {},
): string {
  let binary: RawVisualBinary;
  try {
    binary = decodeVisualBinary(Buffer.from(buffer));
  } catch (error) {
    throw new VisualHashError(`visual.bin is invalid: ${(error as Error).message}`);
  }
  const hash = createHash('sha256');
  hash.update(canonicalJson(visualSemanticProjection(manifest, binary, options)));
  return `sha256:${hash.digest('hex')}`;
}
