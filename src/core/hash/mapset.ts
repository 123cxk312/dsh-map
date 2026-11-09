import { hashCanonical } from './canonical.ts';
import type { HashString } from './types.ts';

export interface MapSetIdentity {
  readonly schema: 'dsh-map/mapset/1';
  readonly set_id: string;
  readonly hash_profile: 'dsh-map/mapset/1';
  readonly maps: ReadonlyArray<{ readonly id: string; readonly effective_hash: HashString }>;
  readonly edges: ReadonlyArray<{ readonly id: string; readonly seam_hash: HashString }>;
  readonly assets: ReadonlyArray<{ readonly id: string; readonly asset_hash: HashString }>;
}

export function hashMapSet(identity: MapSetIdentity): HashString {
  return hashCanonical('dsh-map/mapset/1', {
    schema: identity.schema,
    set_id: identity.set_id,
    hash_profile: identity.hash_profile,
    maps: [...identity.maps].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    edges: [...identity.edges].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    assets: [...identity.assets].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  });
}

export function hashManifest(body: Record<string, unknown>): HashString {
  const { manifest_hash: _ignored, ...rest } = body;
  return hashCanonical('dsh-map/manifest/1', rest);
}
