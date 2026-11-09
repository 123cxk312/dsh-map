import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical.ts';
import { hashCanonical } from './canonical.ts';
import type { AssetMeta, HashString } from './types.ts';

export function hashAsset(
  meta: AssetMeta,
  files: Readonly<Record<string, Uint8Array>>,
): HashString {
  const hash = createHash('sha256');
  hash.update('dsh-map/asset/1\n');
  hash.update(
    canonicalJson({
      id: meta.id,
      kind: meta.kind,
      ...(meta.version === undefined ? {} : { version: meta.version }),
      ...(meta.tags === undefined ? {} : { tags: [...meta.tags].sort() }),
    }),
  );
  hash.update('\n');
  for (const name of Object.keys(files).sort()) {
    const bytes = files[name]!;
    hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}

export function hashAssetFiles(files: Readonly<Record<string, HashString>>): HashString {
  const sorted = Object.keys(files)
    .sort()
    .map((name) => ({ name, hash: files[name]! }));
  return hashCanonical('dsh-map/asset-files/1', sorted);
}
