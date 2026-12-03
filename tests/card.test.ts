import test from 'node:test';
import assert from 'node:assert/strict';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { renderCard } from '../src/card/index.ts';
import type { LoadedMap } from '../src/map/types.ts';

function cardMap(): LoadedMap {
  const walkable = new Uint8Array(100).fill(1);
  const base = createBase(10, 10, { id: 'card_map', name: 'Card map', source: 'manual' });
  attachBinaryLayers(base, { walkable });
  base.layers.regions = [
    { id: 'R1', name: 'Start', polygon: [[0, 0], [4, 0], [4, 9], [0, 9]], tags: ['safe'] },
  ];
  base.entities = {
    spawns: [{ id: 'S1', pos: [0, 0] }],
    resources: [{ id: 'M1', pos: [4, 4], kind: 'ore', amount: 3 }],
    objectives: [{ id: 'G1', pos: [2, 2], kind: 'core', hp: 100 }],
    pois: [
      { id: 'P1', pos: [1, 1], kind: 'shop', name: 'Iron Shop' },
      { id: 'P2', pos: [2, 2], kind: 'home', name: 'Home' },
      { id: 'P3', pos: [3, 3], kind: 'shop', name: 'Tool Shop' },
      { id: 'P4', pos: [6, 1], kind: 'shop', name: 'Far Shop' },
      { id: 'P5', pos: [7, 2], kind: 'home', name: 'Far Home' },
      { id: 'P6', pos: [0, 1], kind: 'shop', name: 'Near Shop' },
    ],
    hotspots: [
      {
        id: 'H1',
        pos: [3, 3],
        verbs: ['use', 'take'],
        requires: [{ quest: 'door_open', state: 'done' }],
      },
    ],
    hazards: [{ id: 'X1', pos: [3, 8], kind: 'spike' }],
  };
  base.derived = {
    chokes: [{ id: 'K1', pos: [4, 4], width: 2 }],
    routes: [{ id: 'R.home_shop', from: 'P1', to: 'P4', landmarks: ['K1'], time: 24, risk: 0.1 }],
  };
  return { base, walkable };
}

test('brief card keeps section order and truncates long sections', () => {
  const text = renderCard(cardMap(), { scope: 'brief' });
  const order = ['SPAWN', 'RESOURCE', 'ROUTE', 'CHOKE', 'POI', 'EVENT', 'RULE', 'NOTE'];
  let cursor = -1;
  for (const section of order) {
    const index = text.indexOf(`\n${section}`);
    assert.ok(index > cursor, `${section} must appear in order`);
    cursor = index;
  }
  assert.match(text, /^\[MAP card_map v1 \| 10x10 grid2d \| draft \| conf 0\.90\]/);
  assert.match(text, /^VIEW top_down projection=orthographic tile=1x1 y-sort=false$/m);
  assert.match(text, /NOTE\n\+3 more; use near\/search/);
  assert.match(text, /RULE grid8 gravity=false corner=false fog=false team=1 build=1/);
});

test('full card includes all entities and region card filters by polygon', () => {
  const map = cardMap();
  const full = renderCard(map, { scope: 'full' });
  for (const id of ['P1', 'P2', 'P3', 'P4', 'P5', 'P6']) {
    assert.ok(full.includes(id), `${id} must be present in the full card`);
  }
  assert.ok(!full.includes('+3 more'));

  const region = renderCard(map, { scope: 'region', regionId: 'R1' });
  assert.match(region, /region=R1 "Start"/);
  assert.ok(region.includes('P1'));
  assert.ok(region.includes('P2'));
  assert.ok(region.includes('P3'));
  assert.ok(/^P6 /m.test(region));
  assert.ok(!/^P4 /m.test(region));
  assert.ok(!/^P5 /m.test(region));
});

test('hotspot requirements are rendered by content', () => {
  const text = renderCard(cardMap(), { scope: 'full' });
  // `req=1` said a condition existed but not which one; the card must name it.
  assert.match(text, /req=quest=door_open,state=done/);
});

test('focus reorders entities by distance', () => {
  const text = renderCard(cardMap(), { scope: 'brief', focus: [0, 0] });
  const poiIndex = text.indexOf('\nPOI\n');
  const firstPoi = text.slice(poiIndex + 5).split('\n')[0];
  assert.ok(firstPoi !== undefined);
  assert.match(firstPoi, /^P6 /);
});

test('card view override reports projected tile metadata', () => {
  const text = renderCard(cardMap(), { scope: 'brief', view: 'isometric' });
  assert.match(text, /^VIEW isometric projection=isometric tile=2x1 y-sort=true$/m);
});
