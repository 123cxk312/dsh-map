import test from 'node:test';
import assert from 'node:assert/strict';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { MapIndex, MapQueryError } from '../src/query/index.ts';
import type { LoadedMap } from '../src/map/types.ts';

function queryMap(): LoadedMap {
  const walkable = new Uint8Array(100).fill(1);
  const base = createBase(10, 10, { id: 'query_map', name: 'Query map', source: 'manual' });
  attachBinaryLayers(base, { walkable });
  base.entities = {
    spawns: [{ id: 'S1', pos: [1, 1] }],
    resources: [{ id: 'M1', pos: [4, 4], kind: 'ore', amount: 3 }],
    objectives: [{ id: 'G1', pos: [5, 5], kind: 'core', hp: 100, name: 'Reactor' }],
    pois: [
      { id: 'P1', pos: [2, 1], kind: 'shop', name: 'Iron Shop' },
      { id: 'P2', pos: [8, 8], kind: 'home', name: 'Home' },
    ],
    hotspots: [{ id: 'H1', pos: [3, 3], verbs: ['use', 'take'] }],
    hazards: [{ id: 'X1', pos: [6, 6], kind: 'spike' }],
  };
  base.derived = {
    chokes: [{ id: 'K1', pos: [5, 4], width: 2 }],
    routes: [{ id: 'R.home_shop', from: 'P1', to: 'P2' }],
  };
  return { base, walkable };
}

test('MapIndex indexes entities and resolves ids/coordinates', () => {
  const index = new MapIndex(queryMap());
  assert.equal(index.entity('P1')?.name, 'Iron Shop');
  assert.equal(index.entity('K1')?.group, 'choke');
  assert.equal(index.group('poi').length, 2);
  assert.deepEqual(index.resolve('P1').pos, [2, 1]);
  assert.equal(index.resolve('P1').label, 'P1');
  assert.deepEqual(index.resolve([2, 3]).pos, [2, 3]);
  assert.deepEqual(index.resolve('2,3').pos, [2, 3]);
  assert.throws(
    () => index.resolve('NOPE'),
    (error: unknown) => error instanceof MapQueryError && error.code === 'UNKNOWN_ID',
  );
  assert.throws(
    () => index.resolve([10, 1]),
    (error: unknown) => error instanceof MapQueryError && error.code === 'OUT_OF_BOUNDS',
  );
});

test('near and nearest sort by distance and support kind filters', () => {
  const index = new MapIndex(queryMap());
  const near = index.near([1, 1], 3);
  assert.deepEqual(
    near.map((item) => item.id),
    ['S1', 'P1', 'H1'],
  );
  assert.ok(near[1]!.distance < near[2]!.distance);

  const shops = index.near([1, 1], 10, ['shop']);
  assert.deepEqual(shops.map((item) => item.id), ['P1']);

  const one = index.nearest([1, 1], ['poi']);
  assert.equal(one.length, 1);
  assert.equal(one[0]!.id, 'P1');
});

test('search matches id, name, kind and respects the result limit', () => {
  const index = new MapIndex(queryMap());
  assert.deepEqual(index.search('iron').map((item) => item.id), ['P1']);
  assert.deepEqual(index.search('shop').map((item) => item.id), ['P1']);
  assert.deepEqual(index.search('p', 2).map((item) => item.id), ['P1', 'P2']);
  assert.equal(index.search('p', 1).length, 1);
  assert.deepEqual(index.search(''), []);
});

test('search matches group and objective names', () => {
  const index = new MapIndex(queryMap());
  assert.deepEqual(index.search('reactor').map((item) => item.id), ['G1']);
  assert.deepEqual(index.search('objective').map((item) => item.id), ['G1']);
  assert.deepEqual(index.search('poi').map((item) => item.id), ['P1', 'P2']);
});
