import { createHash } from 'node:crypto';
import type { BaseMap, BinaryLayers } from '../../map/types.ts';
import { canonicalJson, isRecord } from './canonical.ts';
import type { HashString } from './types.ts';

export const HASH_PROFILE = 'dsh-map/hash/2' as const;
/**
 * Layer order in the hash preimage.
 *
 * `ladders` is appended last on purpose: maps without the layer contribute
 * nothing, so every existing hash is unchanged. A map that does have ladders
 * commits to their bytes — ladders change which routes exist, so leaving the
 * data out (while the `layers.ladders` reference in `base.json` still changed
 * the hash) would be a half-cover: moving a ladder would look like an edit to
 * the map while tampering with its shape would not.
 */
export const HASH_LAYER_ORDER = ['walkable', 'solid', 'terrain', 'ladders'] as const;

export const HASH_EXCLUDED_TOP_LEVEL = [
  'hash',
  'meta',
  'version',
  'name',
  'ext',
] as const;

/** New dependency fields are represented by deps_hash, not base_hash. */
export const HASH_EXTRA_EXCLUDED_TOP_LEVEL = ['dependencies', 'assets'] as const;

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

export const BASE_EXCLUDED_TOP_LEVEL = [
  ...HASH_EXCLUDED_TOP_LEVEL,
  ...HASH_EXTRA_EXCLUDED_TOP_LEVEL,
] as const;

export interface NormalizeOptions {
  readonly geometry?: boolean;
  readonly exclude?: readonly string[];
}

export function normalizeBaseForHash(
  base: BaseMap,
  options: NormalizeOptions = {},
): Record<string, unknown> {
  const copy = structuredClone(base) as unknown as Record<string, unknown>;
  const meta = copy.meta;
  if (isRecord(meta)) {
    for (const key of HASH_ALL_META_EXCLUDED) delete meta[key];
  }
  delete copy.meta;
  for (const key of BASE_EXCLUDED_TOP_LEVEL) delete copy[key];
  if (options.geometry === true) {
    delete copy.id;
    delete copy.game;
  }
  for (const key of options.exclude ?? []) delete copy[key];
  return copy;
}

export function hashBase(base: BaseMap, layers: BinaryLayers = {}): HashString {
  const hash = createHash('sha256');
  hash.update(`${HASH_PROFILE}\n`);
  hash.update(canonicalJson(normalizeBaseForHash(base)));
  for (const name of HASH_LAYER_ORDER) {
    const bytes = layers[name];
    if (bytes === undefined) continue;
    hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Geometry identity: same physical layout, independent of map id/game. */
export function hashGeometry(base: BaseMap, layers: BinaryLayers = {}): HashString {
  const hash = createHash('sha256');
  hash.update('dsh-map/geometry/1\n');
  hash.update(canonicalJson(normalizeBaseForHash(base, { geometry: true })));
  for (const name of HASH_LAYER_ORDER) {
    const bytes = layers[name];
    if (bytes === undefined) continue;
    hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}

export function hashEffective(parts: {
  readonly base: HashString;
  readonly visual: HashString | null;
  readonly deps: HashString | null;
}): HashString {
  if (parts.visual === null && parts.deps === null) return parts.base;
  const hash = createHash('sha256');
  hash.update('dsh-map/effective/1\n');
  hash.update(parts.base);
  hash.update('\n');
  hash.update(parts.visual ?? '-');
  hash.update('\n');
  hash.update(parts.deps ?? '-');
  return `sha256:${hash.digest('hex')}`;
}

export function sealedHash(
  base: HashString,
  visual: HashString | null,
  deps: HashString | null,
): HashString {
  const hash = createHash('sha256');
  hash.update('dsh-map/seal/1\n');
  hash.update(base);
  hash.update('\n');
  hash.update(visual ?? '-');
  hash.update('\n');
  hash.update(deps ?? '-');
  return `sha256:${hash.digest('hex')}`;
}
