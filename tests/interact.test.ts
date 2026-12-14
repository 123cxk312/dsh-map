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

test('a verb the hotspot does not offer is not a hit', () => {
  // `look`-only hotspot, `open` requested. Returning the hotspot made the caller
  // believe the action succeeded on a target that cannot perform it.
  const lookOnly: Hotspot = {
    id: 'L1',
    pos: [2, 2],
    kind: 'painting',
    shape: { type: 'rect', x: 2, y: 2, w: 1, h: 1 },
    verbs: ['look'],
  };
  const loaded = mapWith([lookOnly]);
  assert.equal(pickHotspot(loaded, [2, 2], { verb: 'look' })?.id, 'L1');
  assert.equal(pickHotspot(loaded, [2, 2], { verb: 'open' }), null);

  const result = resolveInteraction(loaded, 'proximity', {
    at: [2, 3],
    target: [2, 2],
    verb: 'open',
    range: 2,
  });
  // The hotspot is still listed so the caller knows something is there; only the
  // hit is withheld, and the reason says why.
  assert.equal(result.hit, null);
  assert.equal(result.reason, 'VERB_UNSUPPORTED');
  assert.equal(result.targets.length, 1);
  assert.equal(result.targets[0]?.id, 'L1');
});

test('a fallback entity does not accept arbitrary verbs either', () => {
  const loaded = mapWith([]);
  loaded.base.entities.pois = [{ id: 'P1', pos: [3, 3], kind: 'chest', name: 'Chest' }];
  assert.equal(pickHotspot(loaded, [3, 3], { verb: 'use' })?.id, 'P1');
  assert.equal(pickHotspot(loaded, [3, 3], { verb: 'open' }), null);
  const result = resolveInteraction(loaded, 'proximity', {
    at: [3, 4],
    target: [3, 3],
    verb: 'open',
    range: 2,
  });
  assert.equal(result.hit, null);
  assert.equal(result.reason, 'VERB_UNSUPPORTED');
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

test('an unknown named target is refused instead of substituted', () => {
  const loaded = mapWith([door]);
  // `K3` is not a hotspot and not an entity. Before this, resolve() fell through
  // to the nearest entity, so the caller saw a hit and read it as success.
  const unknown = resolveInteraction(loaded, 'proximity', {
    at: [2, 3],
    target: 'K3',
    range: 2,
  });
  assert.equal(unknown.reason, 'TARGET_UNKNOWN');
  assert.equal(unknown.hit, null);
  assert.deepEqual(unknown.targets, []);

  // Without a named target the old behaviour stays: nearest entity or NO_TARGET.
  const noTarget = resolveInteraction(loaded, 'proximity', { at: [0, 0], range: 1 });
  assert.notEqual(noTarget.reason, 'TARGET_UNKNOWN');

  const hit = resolveInteraction(loaded, 'proximity', { at: [2, 3], target: [2, 2], range: 2 });
  assert.equal(hit.hit?.id, 'D1');
});

test('a named target that exists but is not interactable is refused, not substituted', () => {
  // The old fallback resolved `K3` to (1,9), found no hotspot, then took the
  // nearest entity anywhere on the map — S1 — and reported a hit.
  const loaded = mapWith([]);
  const base = loaded.base as unknown as {
    entities: Record<string, unknown>;
    derived: Record<string, unknown>;
  };
  base.entities.spawns = [{ id: 'S1', pos: [1, 8] }];
  base.entities.pois = [{ id: 'P1', pos: [3, 3], kind: 'npc' }];
  base.derived.chokes = [{ id: 'K3', pos: [1, 9], width: 1 }];

  const notInteractable = resolveInteraction(loaded, 'proximity', {
    at: [1, 3],
    target: 'K3',
    range: 30,
  });
  assert.equal(notInteractable.reason, 'TARGET_NOT_INTERACTABLE');
  assert.equal(notInteractable.hit, null);
  assert.deepEqual(notInteractable.targets, []);

  const spawn = resolveInteraction(loaded, 'proximity', {
    at: [1, 3],
    target: 'S1',
    range: 30,
  });
  assert.equal(spawn.hit?.id, 'S1');

  // A bare coordinate still snaps — but only nearby.
  const farPoint = resolveInteraction(loaded, 'proximity', {
    at: [1, 3],
    target: '9,3',
    range: 30,
  });
  assert.equal(farPoint.reason, 'NO_TARGET');
  const nearPoint = resolveInteraction(loaded, 'proximity', {
    at: [1, 3],
    target: '1,8',
    range: 30,
  });
  assert.equal(nearPoint.hit?.id, 'S1');

  const unknown = resolveInteraction(loaded, 'proximity', {
    at: [1, 3],
    target: 'no_such_target',
    range: 30,
  });
  assert.equal(unknown.reason, 'TARGET_UNKNOWN');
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
