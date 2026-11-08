import { createHash } from 'node:crypto';
import type { BaseMap } from './types.ts';

export type HashProfile = 'dsh-map/hash/1' | 'dsh-map/hash/2';

export const HASH_PROFILE: HashProfile = 'dsh-map/hash/2';
export const LEGACY_HASH_PROFILE: HashProfile = 'dsh-map/hash/1';

export const HASH_EXCLUDED_TOP_LEVEL = ['hash', 'meta', 'version', 'name', 'ext'] as const;
export const HASH_DELETED_META_KEYS = [
  'status',
  'verified_at',
  'completed_at',
  'completed_by',
  'freeze_hash',
] as const;
export const HASH_METADATA_META_KEYS = ['confidence', 'source', 'author'] as const;
export const HASH_ALL_META_EXCLUDED = [
  ...HASH_DELETED_META_KEYS,
  ...HASH_METADATA_META_KEYS,
] as const;
export const LEGACY_EXCLUDED_META_KEYS = [
  'status',
  'verified_at',
  'completed_at',
  'completed_by',
  'freeze_hash',
] as const;
export const HASH_LAYER_ORDER = ['walkable', 'solid', 'terrain'] as const;
export const FILES_HASH_EXCLUDED = [
  'meta.json',
  'validation.json',
  'README.md',
  'preview.png',
  'preview.svg',
] as const;

export interface HashLayers {
  walkable?: Uint8Array;
  solid?: Uint8Array;
  terrain?: Uint8Array;
}

export interface ContentHashOptions {
  profile?: HashProfile | string;
}

export class HashProfileError extends Error {
  readonly code = 'HASH_PROFILE_UNKNOWN';

  constructor(value: unknown) {
    super(`unknown hash profile: ${String(value)}`);
    this.name = 'HashProfileError';
  }
}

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

export function sha256(data: string | Uint8Array): string {
  const hash = createHash('sha256');
  hash.update(data);
  return `sha256:${hash.digest('hex')}`;
}

export function resolveHashProfile(value: unknown): HashProfile {
  if (value === undefined || value === null || value === LEGACY_HASH_PROFILE) {
    return LEGACY_HASH_PROFILE;
  }
  if (value === HASH_PROFILE) return HASH_PROFILE;
  throw new HashProfileError(value);
}

export function hashProfileOf(base: Pick<BaseMap, 'meta'>): HashProfile {
  return resolveHashProfile(base.meta.hash_profile);
}

export function normalizeContentForHash(base: BaseMap): Record<string, unknown> {
  const copy = structuredClone(base) as unknown as Record<string, unknown>;
  const meta = copy.meta;
  if (isRecord(meta)) {
    for (const key of HASH_ALL_META_EXCLUDED) delete meta[key];
  }
  delete copy.meta;
  for (const key of HASH_EXCLUDED_TOP_LEVEL) delete copy[key];
  return copy;
}

function legacyContentPreimage(base: BaseMap): Record<string, unknown> {
  const { hash: _hash, ...rest } = structuredClone(base) as unknown as Record<string, unknown> & {
    hash?: string;
  };
  const meta = rest.meta;
  if (isRecord(meta)) {
    for (const key of LEGACY_EXCLUDED_META_KEYS) delete meta[key];
  }
  return rest;
}

function layersFromInput(input: HashLayers): HashLayers {
  return input;
}

export function contentHash(
  base: BaseMap,
  layers: HashLayers = {},
  options: ContentHashOptions = {},
): string {
  const profile = resolveHashProfile(options.profile ?? base.meta.hash_profile);
  const normalizedLayers = layersFromInput(layers);
  const hash = createHash('sha256');
  if (profile === HASH_PROFILE) {
    hash.update(`${HASH_PROFILE}\n`);
    hash.update(canonicalJson(normalizeContentForHash(base)));
  } else {
    hash.update(canonicalJson(legacyContentPreimage(base)));
  }
  const framing = profile === HASH_PROFILE;
  for (const name of HASH_LAYER_ORDER) {
    const bytes = normalizedLayers[name];
    if (bytes === undefined) continue;
    if (framing) {
      hash.update(`${name}\0${bytes.length}\0`);
    }
    hash.update(bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}

export function visualHashDigest(visualHash: string | null | undefined): string | null {
  return visualHash === undefined || visualHash === null || visualHash.length === 0
    ? null
    : visualHash;
}

export function freezeHash(content: string, visual: string | null | undefined): string {
  const visualHash = visualHashDigest(visual);
  if (visualHash === null) return content;
  return sha256(`dsh-map/freeze/2\n${content}\n${visualHash}`);
}

export function filesHash(files: Record<string, string>): string {
  const excluded = new Set<string>(FILES_HASH_EXCLUDED);
  const paths = Object.keys(files)
    .filter(
      (path) =>
        !excluded.has(path) &&
        path !== '.audit' &&
        !path.startsWith('.audit/') &&
        !path.startsWith('.audit\\'),
    )
    .sort();
  const hash = createHash('sha256');
  for (const path of paths) {
    hash.update(`${path}\0${files[path] ?? ''}\n`);
  }
  return `sha256:${hash.digest('hex')}`;
}

export function hashSpec(): Record<string, unknown> {
  return {
    profile: HASH_PROFILE,
    canonical_json: {
      key_order: 'UTF-16 code unit ascending, recursive',
      whitespace: 'none',
      arrays: 'preserve element order',
      object_undefined: 'delete key',
      array_undefined: 'null',
      numbers: 'ECMAScript JSON.stringify; NaN/Infinity rejected',
      strings: 'JSON escaping; UTF-8 bytes',
    },
    excluded_top_level: [...HASH_EXCLUDED_TOP_LEVEL],
    excluded_meta_keys: [...HASH_ALL_META_EXCLUDED],
    deleted_meta_keys: [...HASH_DELETED_META_KEYS],
    metadata_excluded: [...HASH_METADATA_META_KEYS],
    delete_not_null: [...HASH_DELETED_META_KEYS],
    layer_order: [...HASH_LAYER_ORDER],
    layer_encoding: {
      walkable: 'width*height bytes, row-major, 0=blocked, 1=walkable',
      solid: 'width*height bytes, row-major, 0=empty, 1=solid',
      terrain: 'width*height bytes, row-major, 0=void, 1=floor, 2=wall',
      bit_order:
        'hash consumes decoded per-tile bytes; raw bitboard LSB-first packing (bit = x & 7) and chunk padding are storage-only',
    },
    content_preimage:
      'utf8("dsh-map/hash/2\\n") + utf8(canonicalJson(delete hash,meta,version,name,ext)) + for each layer: utf8(name+"\\0"+byteLength+"\\0") + decoded bytes',
    visual_preimage:
      'canonicalJson({schema,tileSize,origin,grid,screen,calibration,terrain:textureHashes[],characters[{id,kind,pos,confidence,sprite}]})',
    freeze_preimage:
      'visual==null ? content_hash : sha256("dsh-map/freeze/2\\n"+content_hash+"\\n"+visual_hash)',
    files_preimage:
      'for each meta.files path except meta.json/validation.json/README.md/preview.*: utf8(path+"\\0"+sha256+"\\n"), sorted by path',
  };
}
