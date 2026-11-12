import test from 'node:test';
import assert from 'node:assert/strict';
import type { BaseMap, Hotspot, LoadedMap, Pos } from '../src/map/types.ts';
import {
  interactionIssues,
  pickHotspot,
  raycastHotspot,
  resolveInteraction,
} from '../src/map/interact.ts';

function mapWith(hotspots: Hotspot[], width = 6, height = 5): LoadedMap {
  const walkable = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) walkable[y * width + x] = 1;
  }
  const base = {
    schema: 'dsh-map/base/2',
    id: 'interact_map',
    game: 'test',
    name: 'Interact',
    version: 1,
    hash: 'sha256:x',
    profile: {
      perspective: 'point_click',
      movement: 'graph',
      gravity: false,
      abilities: [],
      interaction: 'mouse',
      view: 'point_click',
      canonical: 'graph2d',
    },
    chunk: { size: [64, 64], count: [1, 1] },
    coord: {
      type: 'graph2d',
      unit: 'tile',
      size: [width, height],
      origin: [0, 0],
      calibration: { type: 'none', matrix: [], rmse: 0, method: 'manual' },
    },
    layers: {},
    entities: { hotspots },
    rules: {
      fog: false,
      movement: 'graph',
      gravity: false,
      corner_cutting: false,
      team_size: 1,
      build_grid: 1,
    },
    derived: {},
    meta: { status: 'draft', source: 'manual', confidence: 1 },
  } as unknown as BaseMap;
  return { base, walkable };
}

const door: Hotspot = {
  id: 'D1',
  pos: [2, 2],
  kind: 'door',
  shape: { type: 'rect', x: 2, y: 2, w: 1, h: 1 },
  verbs: ['open', 'look'],
  requires: [{ item: 'K1' }],
};

test('pickHotspot resolves a clicked cell to a hotspot with verbs', () => {
  const loaded = mapWith([door]);
  const target = pickHotspot(loaded, [2, 2]);
  assert.ok(target);
  assert.equal(target.id, 'D1');
  assert.deepEqual(target.verbs, ['open', 'look']);
  assert.equal(target.requires.length, 1);
  assert.equal(target.source, 'hotspot');
  assert.equal(pickHotspot(loaded, [5, 4]), null);
});

test('pickHotspot honours hotspot shape rectangles', () => {
  const wide: Hotspot = {
    id: 'B1',
    pos: [1, 1],
    kind: 'board',
    shape: { type: 'rect', x: 1, y: 1, w: 3, h: 2 },
    verbs: ['read'],
  };
  const loaded = mapWith([wide]);
  assert.equal(pickHotspot(loaded, [3, 2])?.id, 'B1');
  assert.equal(pickHotspot(loaded, [4, 2]), null);
});

test('raycastHotspot stops at the first hotspot or wall', () => {
  const loaded = mapWith([door]);
  const hit = raycastHotspot(loaded, [0, 2], [1, 0]);
  assert.equal(hit.target?.id, 'D1');
  assert.equal(hit.wall, null);
  assert.equal(hit.steps, 2);

  loaded.walkable![2 * 6 + 1] = 0;
  const blocked = raycastHotspot(loaded, [0, 2], [1, 0]);
  assert.equal(blocked.target, null);
  assert.deepEqual(blocked.wall, [1, 2]);
});

test('resolveInteraction reports OUT_OF_RANGE and FACING_REQUIRED', () => {
  const loaded = mapWith([door]);
  const far = resolveInteraction(loaded, 'proximity', { at: [5, 4], target: [2, 2], range: 1 });
  assert.equal(far.hit, null);
  assert.equal(far.reason, 'OUT_OF_RANGE');
  assert.equal(far.targets.length, 1);

  const close = resolveInteraction(loaded, 'proximity', { at: [2, 3], target: [2, 2], range: 2 });
  assert.equal(close.hit?.id, 'D1');

  const noFacing = resolveInteraction(loaded, 'raycast', { at: [0, 2] });
  assert.equal(noFacing.reason, 'FACING_REQUIRED');

  const ray = resolveInteraction(loaded, 'raycast', { at: [0, 2], facing: [1, 0] });
  assert.equal(ray.hit?.id, 'D1');
});

test('interactionIssues flags duplicate and out-of-bounds hotspots', () => {
  const loaded = mapWith([
    door,
    { ...door, pos: [9, 9] },
  ]);
  const issues = interactionIssues(loaded.base);
  assert.ok(issues.some((issue) => issue.includes('duplicate hotspot id')));
  assert.ok(issues.some((issue) => issue.includes('outside the map')));
});
