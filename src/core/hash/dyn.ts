import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical.ts';
import { hashCanonical } from './canonical.ts';
import type { DynSnapshot, HashString } from './types.ts';

export function hashDyn(base: HashString, snapshot: DynSnapshot): HashString {
  const hash = createHash('sha256');
  hash.update(`${snapshot.schema}\n`);
  hash.update(base);
  hash.update('\n');
  hash.update(
    canonicalJson({
      schema: snapshot.schema,
      map_id: snapshot.map_id,
      base_hash: snapshot.base_hash,
      rev: snapshot.rev,
      ...(snapshot.tick === undefined ? {} : { tick: snapshot.tick }),
      actors: snapshot.actors ?? [],
      changes: snapshot.changes,
    }),
  );
  hash.update('\n');
  for (const name of Object.keys(snapshot.layers ?? {}).sort()) {
    const bytes = snapshot.layers![name]!;
    hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}

export function hashRuntime(effective: HashString, dyn: HashString): HashString {
  return hashCanonical('dsh-map/runtime/1', { effective, dyn });
}
