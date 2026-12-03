import { canonicalJson, hashBase } from '../core/hash/index.ts';
import {
  BASE_EXCLUDED_TOP_LEVEL,
  HASH_ALL_META_EXCLUDED,
  HASH_DELETED_META_KEYS,
  HASH_EXTRA_EXCLUDED_TOP_LEVEL,
  HASH_LAYER_ORDER,
  HASH_METADATA_META_KEYS,
  hashGeometry,
  sha256Bytes,
  type HashString,
} from '../core/hash/index.ts';
import { isAuditPath } from '../security/types.ts';
import type { BaseMap, BinaryLayers } from './types.ts';

export type HashProfile = 'dsh-map/hash/1' | 'dsh-map/hash/2' | 'dsh-map/hash/3';

export const HASH_PROFILE: HashProfile = 'dsh-map/hash/2';
export const LEGACY_HASH_PROFILE: HashProfile = 'dsh-map/hash/1';
/**
 * Same content hash, with every nested `audit` block removed.
 *
 * `audit` records who observed an entity and how strongly. Two maps that agree on the world but disagree on
 * that provenance should hash the same under this profile, which the default profile deliberately does not
 * do. It is a distinct domain — its preimage carries its own prefix — so `hash/2` and `hash/3` can never
 * collide even on identical input.
 */
export const HASH_PROFILE_EXCLUDE_AUDIT: HashProfile = 'dsh-map/hash/3';

export { HASH_LAYER_ORDER };
export const HASH_EXCLUDED_TOP_LEVEL = [
  'hash',
  'meta',
  'version',
  'name',
  'ext',
] as const;
export { HASH_EXTRA_EXCLUDED_TOP_LEVEL };
export const LEGACY_EXCLUDED_META_KEYS = [
  'status',
  'verified_at',
  'completed_at',
  'completed_by',
  'freeze_hash',
] as const;
export const FILES_HASH_EXCLUDED = [
  'meta.json',
  'validation.json',
  'README.md',
  'preview.png',
  'preview.svg',
] as const;

/** Runtime state is never part of static file integrity. */
export function isDynPath(path: string): boolean {
  return path === 'dyn' || path.startsWith('dyn/') || path.startsWith('dyn\\');
}

/** VAR overlays and previews are conditional runtime data, not BASE deliverables. */
export function isVarPath(path: string): boolean {
  return path === 'var' || path.startsWith('var/') || path.startsWith('var\\');
}

/** Append-only event logs are runtime data, not BASE deliverables. */
export function isLogPath(path: string): boolean {
  return path === 'log' || path.startsWith('log/') || path.startsWith('log\\');
}
export { canonicalJson };

export { HASH_ALL_META_EXCLUDED };
export { HASH_DELETED_META_KEYS };
export { HASH_METADATA_META_KEYS };

export interface HashLayers {
  walkable?: Uint8Array;
  solid?: Uint8Array;
  terrain?: Uint8Array;
  /**
   * Ladder tiles.
   *
   * Hashed when present, so a map with ladders commits to their shape: ladders
   * decide which routes exist, and a changed ladder layout is a changed map.
   * Absent for every map that has none, which keeps existing hashes identical.
   */
  ladders?: Uint8Array;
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

export function sha256(data: string | Uint8Array): HashString {
  return sha256Bytes(data);
}

/**
 * Resolve a declared hash profile.
 *
 * `undefined`/`null` is ambiguous: a legacy map predates the field, while a caller may also have forgotten to
 * write it. Passing `fallback` says "treat a missing profile as this one", which is what legacy compatibility
 * needs; omitting it makes the omission an error. The explicit `LEGACY_HASH_PROFILE` value still resolves, so
 * old maps keep working.
 */
export function resolveHashProfile(value: unknown, fallback?: HashProfile): HashProfile {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    throw new HashProfileError(value);
  }
  if (value === LEGACY_HASH_PROFILE) return LEGACY_HASH_PROFILE;
  if (value === HASH_PROFILE) return HASH_PROFILE;
  if (value === HASH_PROFILE_EXCLUDE_AUDIT) return HASH_PROFILE_EXCLUDE_AUDIT;
  throw new HashProfileError(value);
}

/** Legacy compatibility: a map without `meta.hash_profile` is a `/1` map. */
export function hashProfileOf(base: Pick<BaseMap, 'meta'>): HashProfile {
  return resolveHashProfile(base.meta.hash_profile, LEGACY_HASH_PROFILE);
}

/** Excludes metadata and dependency fields; shared by base/geometry hashes. */
export function normalizeContentForHash(base: BaseMap): Record<string, unknown> {
  const copy = structuredClone(base) as unknown as Record<string, unknown>;
  const meta = copy.meta;
  if (isRecord(meta)) {
    for (const key of HASH_ALL_META_EXCLUDED) delete meta[key];
  }
  delete copy.meta;
  for (const key of BASE_EXCLUDED_TOP_LEVEL) delete copy[key];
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

export function contentHash(
  base: BaseMap,
  layers: HashLayers = {},
  options: ContentHashOptions = {},
): string {
  // A missing profile stays legacy-compatible: every map written before the field existed has no
  // `meta.hash_profile`, and rehashing it as `/2` would silently change its identity.
  const profile = resolveHashProfile(
    options.profile ?? base.meta.hash_profile,
    LEGACY_HASH_PROFILE,
  );
  if (profile === HASH_PROFILE_EXCLUDE_AUDIT) {
    return hashBase(base, layers, { profile, stripAudit: true });
  }
  if (profile === HASH_PROFILE) return hashBase(base, layers);
  return hashCanonicalLegacy(legacyContentPreimage(base));
}

function hashCanonicalLegacy(value: unknown): string {
  return sha256(canonicalJson(value));
}

export function geometryHash(base: BaseMap, layers: BinaryLayers = {}): HashString {
  return hashGeometry(base, layers);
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
        !isAuditPath(path) &&
        !isDynPath(path) &&
        !isVarPath(path) &&
        !isLogPath(path),
    )
    .sort();
  let actual = '';
  for (const path of paths) {
    actual += `${path}\0${files[path] ?? ''}\n`;
  }
  return sha256(actual);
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
    excluded_top_level: [...HASH_EXCLUDED_TOP_LEVEL, ...HASH_EXTRA_EXCLUDED_TOP_LEVEL],
    extra_excluded_top_level: [...HASH_EXTRA_EXCLUDED_TOP_LEVEL],
    excluded_meta_keys: [...HASH_ALL_META_EXCLUDED],
    deleted_meta_keys: [...HASH_DELETED_META_KEYS],
    metadata_excluded: [...HASH_METADATA_META_KEYS],
    delete_not_null: [...HASH_DELETED_META_KEYS],
    layer_order: [...HASH_LAYER_ORDER],
    layer_encoding: {
      walkable: 'width*height bytes, row-major, 0=blocked, 1=walkable',
      solid: 'width*height bytes, row-major, 0=empty, 1=solid',
      terrain: 'width*height bytes, row-major, 0=void, 1=floor, 2=wall',
      ladders:
        'width*height bytes, row-major, 0=not a ladder, 1=ladder; every ladder tile is also walkable=1',
      bit_order:
        'hash consumes decoded per-tile bytes; raw bitboard LSB-first packing (bit = x & 7) and chunk padding are storage-only',
    },
    content_preimage:
      'utf8("dsh-map/hash/2\\n") + utf8(canonicalJson(delete hash,meta,version,name,ext,dependencies,assets)) + for each layer: utf8(name+"\\0"+byteLength+"\\0") + decoded bytes',
    content_preimage_exclude_audit:
      'utf8("dsh-map/hash/3\\n") + utf8(canonicalJson(delete hash,meta,version,name,ext,dependencies,assets, and every nested audit)) + for each layer: utf8(name+"\\0"+byteLength+"\\0") + decoded bytes',
    geometry_preimage:
      'utf8("dsh-map/geometry/1\\n") + utf8(canonicalJson(delete hash,meta,version,name,ext,dependencies,assets,id,game)) + for each layer: utf8(name+"\\0"+byteLength+"\\0") + decoded bytes',
    effective_preimage:
      'visual==null && deps==null ? base_hash : sha256("dsh-map/effective/1\\n"+base_hash+"\\n"+(visual??"-")+"\\n"+(deps??"-"))',
    visual_preimage:
      'canonicalJson({schema:"dsh-map/visual-hash/2",tileSize,origin,grid,screen,calibration,terrain:textureHashes[],characters[{id,kind:"npc",pos,confidence,sprite}]})',
    visual_note:
      'static characters are NPCs only; the player lives in dyn/state.json and never enters visual_hash',
    freeze_preimage:
      'visual==null ? content_hash : sha256("dsh-map/freeze/2\\n"+content_hash+"\\n"+visual_hash)',
    sealed_preimage:
      'sha256("dsh-map/seal/1\\n"+base_hash+"\\n"+(visual??"-")+"\\n"+(deps??"-"))',
    dyn_preimage:
      'sha256("<dyn_schema>\\n"+base_hash+"\\n"+canonicalJson({schema,map_id,base_hash,rev,tick,actors,changes})+for each asset: name+"\\0"+byteLength+"\\0"+bytes); dyn/2 for new writes, dyn/1 remains readable',
    var_set_preimage:
      'sha256("dsh-map/var-set/1\\n"+canonicalJson({schema,map_id,vars:[{var_id,scope,priority,when,chunks,entities,portals,regions,version}]}))',
    snapshot_preimage:
      'sha256("dsh-map/snapshot/1\\n"+canonicalJson({base_hash,var_set_hash}))',
    files_preimage:
      'for each meta.files path except meta.json/validation.json/README.md/preview.*/dyn/**/var/**/log/**: utf8(path+"\\0"+sha256+"\\n"), sorted by path',
  };
}
