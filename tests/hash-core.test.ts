import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import {
  assertAcyclic,
  CyclicDependencyError,
  detectCycles,
  hashAsset,
  hashDyn,
  hashEffective,
  hashGeometry,
  hashBase,
  hashSeam,
  hashBoundary,
  compareBoundaries,
  hashCanonical,
  hashDeps,
  canonicalJson,
} from '../src/core/hash/index.ts';
import type { DependencyRef, EdgeSpec, HashString } from '../src/core/hash/index.ts';

const digest = (char: string): HashString => `sha256:${char.repeat(64)}` as HashString;

function layersOf(result: ReturnType<typeof fixture>) {
  return {
    walkable: result.walkable,
    solid: result.solid,
    terrain: result.terrain,
  };
}

test('canonical JSON and domain hashes are deterministic', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.equal(
    hashCanonical('test/1', { b: 2, a: 1 }),
    hashCanonical('test/1', { a: 1, b: 2 }),
  );
  assert.notEqual(hashCanonical('test/1', { a: 1 }), hashCanonical('test/2', { a: 1 }));
});

test('geometry hash ignores id/game but keeps layers', () => {
  const result = fixture('rooms', { width: 21, height: 15, id: 'geometry_a' });
  const layers = layersOf(result);
  const clone = structuredClone(result.base);
  clone.id = 'geometry_b';
  clone.game = 'other_game';
  assert.equal(hashGeometry(result.base, layers), hashGeometry(clone, layers));
  assert.notEqual(hashBase(result.base, layers), hashBase(clone, layers));

  const withDeps = structuredClone(result.base);
  withDeps.dependencies = [
    { kind: 'map', id: 'other', hash: digest('d'), mode: 'effective' },
  ];
  withDeps.assets = [{ id: 'tiles', hash: digest('e') }];
  assert.equal(hashBase(result.base, layers), hashBase(withDeps, layers));

  const changed = { ...layers, walkable: new Uint8Array(layers.walkable!) };
  changed.walkable[0] = changed.walkable[0] === 1 ? 0 : 1;
  assert.notEqual(hashGeometry(result.base, layers), hashGeometry(result.base, changed));
});

test('effective hash is base-only when visual and deps are absent', () => {
  const base = digest('a');
  const visual = digest('b');
  const deps = digest('c');
  assert.equal(hashEffective({ base, visual: null, deps: null }), base);
  assert.notEqual(hashEffective({ base, visual, deps: null }), base);
  assert.notEqual(hashEffective({ base, visual: null, deps }), base);
  assert.notEqual(hashEffective({ base, visual, deps }), hashEffective({ base, visual: null, deps }));
});

test('dependency hash sorts references', () => {
  const refs: DependencyRef[] = [
    { kind: 'asset', id: 'tiles', hash: digest('a'), mode: 'asset' },
    { kind: 'map', id: 'town', hash: digest('b'), mode: 'effective' },
  ];
  assert.equal(hashDeps(refs), hashDeps([...refs].reverse()));
});

test('cycle detection rejects effective cycles and permits weak refs', () => {
  const graph = new Map<string, string[]>([
    ['a', ['b']],
    ['b', ['c']],
    ['c', ['a']],
  ]);
  assert.equal(detectCycles(graph).length >= 1, true);
  assert.throws(() => assertAcyclic(graph), (error: unknown) => {
    return error instanceof CyclicDependencyError && error.code === 'ERR_CYCLIC_DEPENDENCY';
  });

  const weak = new Map<string, string[]>([
    ['a', []],
    ['b', ['a']],
  ]);
  assert.doesNotThrow(() => assertAcyclic(weak));
});

test('edge and seam hashes compare matching boundaries', () => {
  const size: [number, number] = [4, 4];
  const east = new Uint8Array(16).fill(1);
  const west = new Uint8Array(16);
  for (let y = 0; y < 4; y++) west[y * 4] = 1;
  const coord = { type: 'grid2d', size, origin: [0, 0] as [number, number] };
  const a = {
    map_id: 'a',
    side: { map_id: 'a', side: 'east' as const, offset: [0, 0] as [number, number], overlap: 1 },
    coord,
    layers: { walkable: east },
  };
  const b = {
    map_id: 'b',
    side: { map_id: 'b', side: 'west' as const, offset: [0, 0] as [number, number], overlap: 1 },
    coord,
    layers: { walkable: west },
  };
  const spec: EdgeSpec = {
    id: 'a-b',
    a: a.side,
    b: b.side,
    transform: { scale: [1, 1], rotate: 0, flip_x: false, flip_y: false, translate: [0, 0] },
    match: 'exact',
  };
  const ha = hashBoundary(a);
  const hb = hashBoundary(b);
  assert.equal(compareBoundaries(spec, a, b).ok, true);
  assert.equal(hashSeam(spec, ha, hb), hashSeam(spec, ha, hb));

  const changed = { ...b, layers: { walkable: new Uint8Array(west) } };
  changed.layers.walkable[0] = 0;
  assert.equal(compareBoundaries(spec, a, changed).ok, false);
});

test('asset hash ignores file order but not content', () => {
  const meta = { id: 'tiles', kind: 'tileset' };
  const a = hashAsset(meta, { 'b.bin': new Uint8Array([2]), 'a.bin': new Uint8Array([1]) });
  const b = hashAsset(meta, { 'a.bin': new Uint8Array([1]), 'b.bin': new Uint8Array([2]) });
  assert.equal(a, b);
  assert.notEqual(a, hashAsset(meta, { 'a.bin': new Uint8Array([1, 2]), 'b.bin': new Uint8Array([2]) }));
});

test('dyn hash binds to base and not the other way around', () => {
  const base = digest('a');
  const other = digest('b');
  const snapshot = {
    schema: 'dsh-map/dyn/1' as const,
    map_id: 'a',
    base_hash: base,
    rev: 1,
    changes: [],
  };
  assert.notEqual(hashDyn(base, snapshot), hashDyn(other, snapshot));
  assert.equal(hashDyn(base, snapshot), hashDyn(base, snapshot));
});
