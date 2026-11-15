import { createHash } from 'node:crypto';
import type { BinaryLayers } from '../../map/types.ts';
import { canonicalJson } from './canonical.ts';
import { hashCanonical } from './canonical.ts';
import type { EdgeSide, EdgeSpec, HashString } from './types.ts';

export class EdgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'EdgeError';
    this.code = code;
  }
}

export class SeamMismatchError extends Error {
  readonly code = 'SEAM_MISMATCH';
  readonly edgeId: string;
  readonly mismatches: number;

  constructor(edgeId: string, mismatches: number) {
    super(`seam mismatch for ${edgeId}: ${mismatches} boundary cells differ`);
    this.name = 'SeamMismatchError';
    this.edgeId = edgeId;
    this.mismatches = mismatches;
  }
}

export interface BoundaryCoord {
  readonly type: string;
  readonly size: [number, number];
  readonly origin: [number, number];
}

export interface BoundaryInput {
  readonly map_id: string;
  readonly side: EdgeSide;
  readonly coord: BoundaryCoord;
  readonly layers: BinaryLayers;
}

export interface BoundaryCell {
  readonly x: number;
  readonly y: number;
  readonly walkable: number;
  readonly solid: number;
  readonly terrain: number;
}

function fail(message: string): never {
  throw new EdgeError('ERR_INVALID_EDGE', message);
}

function layerValue(bytes: Uint8Array | undefined, index: number): number {
  return bytes === undefined ? 0 : (bytes[index] ?? 0);
}

export function boundaryCells(input: BoundaryInput): BoundaryCell[] {
  const { side, coord, layers } = input;
  const [width, height] = coord.size;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    fail(`invalid coord size for ${input.map_id}`);
  }
  const overlap = Math.floor(side.overlap);
  if (!Number.isInteger(overlap) || overlap < 1) fail(`invalid overlap for ${input.map_id}`);
  if (side.side !== 'north' && side.side !== 'south' && side.side !== 'east' && side.side !== 'west') {
    fail(`unsupported edge side: ${side.side}`);
  }

  const alongDefault =
    side.side === 'north' || side.side === 'south'
      ? width - side.offset[0]
      : height - side.offset[1];
  const length = side.length === undefined ? alongDefault : Math.floor(side.length);
  if (!Number.isInteger(length) || length < 1) fail(`invalid edge length for ${input.map_id}`);
  const start = side.side === 'north' || side.side === 'south' ? side.offset[0] : side.offset[1];
  if (!Number.isInteger(start) || start < 0) fail(`invalid edge offset for ${input.map_id}`);

  const cells: BoundaryCell[] = [];
  for (let along = 0; along < length; along++) {
    for (let depth = 0; depth < overlap; depth++) {
      let x: number;
      let y: number;
      if (side.side === 'north') {
        x = start + along;
        y = depth;
      } else if (side.side === 'south') {
        x = start + along;
        y = height - 1 - depth;
      } else if (side.side === 'west') {
        x = depth;
        y = start + along;
      } else {
        x = width - 1 - depth;
        y = start + along;
      }
      if (x < 0 || y < 0 || x >= width || y >= height) {
        fail(`edge ${input.map_id} ${side.side} exceeds map bounds`);
      }
      const index = y * width + x;
      // Seam identity is physical passability only: walkable/solid/terrain.
      // Ladders are deliberately excluded — they describe an internal route, not
      // whether a character can cross the boundary; a border ladder still needs
      // walkable=1 to appear in this cell.
      cells.push({
        x,
        y,
        walkable: layerValue(layers.walkable, index),
        solid: layerValue(layers.solid, index),
        terrain: layerValue(layers.terrain, index),
      });
    }
  }
  return cells;
}

export function boundaryBytes(input: BoundaryInput): Buffer {
  const cells = boundaryCells(input);
  const bytes = Buffer.allocUnsafe(cells.length * 3);
  for (let index = 0; index < cells.length; index++) {
    const cell = cells[index]!;
    const offset = index * 3;
    bytes[offset] = cell.walkable;
    bytes[offset + 1] = cell.solid;
    bytes[offset + 2] = cell.terrain;
  }
  return bytes;
}

export function hashBoundary(input: BoundaryInput): HashString {
  const hash = createHash('sha256');
  hash.update('dsh-map/edge/1\n');
  hash.update(
    canonicalJson({
      map_id: input.map_id,
      side: input.side,
      coord: {
        type: input.coord.type,
        size: input.coord.size,
        origin: input.coord.origin,
      },
    }),
  );
  hash.update('\n');
  const bytes = boundaryBytes(input);
  hash.update(`boundary\0${bytes.length}\0`);
  hash.update(bytes);
  return `sha256:${hash.digest('hex')}`;
}

export function hashSeam(spec: EdgeSpec, edgeA: HashString, edgeB: HashString): HashString {
  return hashCanonical('dsh-map/seam/1', {
    edge_id: spec.id,
    a: { map_id: spec.a.map_id, side: spec.a.side, hash: edgeA },
    b: { map_id: spec.b.map_id, side: spec.b.side, hash: edgeB },
    transform: spec.transform,
    match: spec.match,
  });
}

export interface SeamComparison {
  readonly ok: boolean;
  readonly mismatches: number;
}

export function compareBoundaries(
  spec: EdgeSpec,
  a: BoundaryInput,
  b: BoundaryInput,
): SeamComparison {
  const { rotate, flip_x, flip_y, scale } = spec.transform;
  if (rotate !== 0 || flip_x || flip_y || scale[0] !== 1 || scale[1] !== 1) {
    throw new EdgeError(
      'ERR_UNSUPPORTED_TRANSFORM',
      `edge ${spec.id} uses a transform not supported by Phase A`,
    );
  }
  const left = boundaryCells(a);
  const right = boundaryCells(b);
  let mismatches = 0;
  if (left.length !== right.length) {
    mismatches = Math.abs(left.length - right.length);
  }
  const count = Math.min(left.length, right.length);
  for (let index = 0; index < count; index++) {
    const x = left[index]!;
    const y = right[index]!;
    if (x.walkable !== y.walkable || x.solid !== y.solid || x.terrain !== y.terrain) {
      mismatches++;
    }
  }
  return { ok: mismatches === 0, mismatches };
}

export function validateEdgeSpec(spec: EdgeSpec, mapIds: ReadonlySet<string>): void {
  if (!mapIds.has(spec.a.map_id)) fail(`edge ${spec.id} references missing map ${spec.a.map_id}`);
  if (!mapIds.has(spec.b.map_id)) fail(`edge ${spec.id} references missing map ${spec.b.map_id}`);
  if (spec.a.overlap < 1 || spec.b.overlap < 1) fail(`edge ${spec.id} overlap must be >= 1`);
  if (spec.a.overlap !== spec.b.overlap) {
    fail(`edge ${spec.id} sides must use the same overlap`);
  }
  if (spec.transform.scale[0] <= 0 || spec.transform.scale[1] <= 0) {
    fail(`edge ${spec.id} scale must be positive`);
  }
}
