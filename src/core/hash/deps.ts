import { hashCanonical } from './canonical.ts';
import type { DependencyRef, HashString } from './types.ts';

function normalizeRef(ref: DependencyRef): DependencyRef {
  return {
    kind: ref.kind,
    id: ref.id,
    hash: ref.hash,
    mode: ref.mode,
    ...(ref.optional === undefined ? {} : { optional: ref.optional }),
  };
}

export function hashDeps(refs: readonly DependencyRef[]): HashString {
  const sorted = refs
    .map(normalizeRef)
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      if (a.mode !== b.mode) return a.mode < b.mode ? -1 : 1;
      return a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0;
    });
  return hashCanonical('dsh-map/deps/1', sorted);
}

/**
 * Runtime graph: only hard (effective) map dependencies participate.
 * base/visual dependencies are weak references and may intentionally cycle.
 */
export function buildDependencyGraph(
  entries: ReadonlyArray<{ readonly id: string; readonly dependencies: readonly DependencyRef[] }>,
): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const entry of entries) {
    const targets = entry.dependencies
      .filter((ref) => ref.kind === 'map' && ref.mode === 'effective')
      .map((ref) => ref.id)
      .sort();
    graph.set(entry.id, [...new Set(targets)]);
  }
  return graph;
}
