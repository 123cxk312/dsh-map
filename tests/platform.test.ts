import test from 'node:test';
import assert from 'node:assert/strict';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { computePlatformRoute } from '../src/nav/platform.ts';
import { MapIndex } from '../src/query/index.ts';
import type { LoadedMap } from '../src/map/types.ts';

function platformMap(withLinks = true): LoadedMap {
  const base = createBase(14, 6, {
    id: 'platform_map',
    name: 'Platform map',
    source: 'manual',
    profile: {
      perspective: 'side_view',
      movement: 'platformer',
      gravity: true,
      abilities: ['jump'],
      interaction: 'proximity',
      view: 'side_view',
      canonical: 'world2d',
    },
  });
  const solid = new Uint8Array(14 * 6);
  for (let x = 0; x <= 4; x++) solid[5 * 14 + x] = 1;
  for (let x = 8; x < 14; x++) solid[5 * 14 + x] = 1;
  attachBinaryLayers(base, { solid });
  base.entities = {
    spawns: [{ id: 'S1', pos: [1, 4] }],
    objectives: [{ id: 'G1', pos: [10, 4], kind: 'goal' }],
    platforms: [
      { id: 'PLAT_1', pos: [0, 5], size: [5, 1], kind: 'ground' },
      { id: 'PLAT_2', pos: [8, 5], size: [6, 1], kind: 'ground' },
    ],
    jump_links: withLinks
      ? [
          { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0 },
          { from: 'PLAT_2', to: 'PLAT_1', type: 'jump', dx: 3, dy: 0 },
        ]
      : [],
  };
  return { base, solid };
}

test('platform route crosses a connected jump link', () => {
  const index = new MapIndex(platformMap());
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, true);
  assert.equal(route.jumps, 1);
  assert.deepEqual(route.platforms, ['PLAT_1', 'PLAT_2']);
  assert.match(route.text, /^R S1 -> G1 via PLAT_1,PLAT_2 \|/);
});

test('platform route can walk within one platform', () => {
  const index = new MapIndex(platformMap());
  const route = computePlatformRoute(index, 'S1', [3, 4]);
  assert.equal(route.found, true);
  assert.equal(route.jumps, 0);
  assert.deepEqual(route.platforms, ['PLAT_1']);
  assert.match(route.text, /walk$/);
});

test('a map without rules.abilities falls back to the profile abilities', () => {
  // `rules.abilities` is optional; `profile.abilities` is required. A map that
  // only carries the profile still knows its capabilities, so `requires` must be
  // judged against the profile set rather than an empty one.
  const loaded = platformMap();
  delete loaded.base.rules.abilities;
  loaded.base.profile.abilities = ['jump'];
  loaded.base.entities.jump_links = [
    // Satisfiable from the profile.
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0, requires: ['jump'] },
  ];
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, true, 'a legal map must keep its route');
  assert.equal(route.jumps, 1);
  assert.equal(route.rejected, undefined);

  // And not satisfiable from the profile: this is what proves the profile set
  // was actually consulted, rather than `requires` being skipped entirely.
  const stricter = platformMap();
  delete stricter.base.rules.abilities;
  stricter.base.profile.abilities = ['jump'];
  stricter.base.entities.jump_links = [
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0, requires: ['double_jump'] },
  ];
  const rejected = computePlatformRoute(new MapIndex(stricter), 'S1', 'G1');
  assert.equal(rejected.found, false);
  assert.equal(rejected.rejected?.[0]?.reason, 'MISSING_ABILITY');
});

test('a map that never declares abilities does not judge requires at all', () => {
  // Legacy maps can predate both fields. `requires` cannot be evaluated without
  // a capability set, and inventing an empty one would delete their routes, so
  // the check is skipped. This is the distinction from "declared empty".
  const loaded = platformMap();
  delete loaded.base.rules.abilities;
  delete (loaded.base.profile as { abilities?: string[] }).abilities;
  loaded.base.entities.jump_links = [
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0, requires: ['double_jump'] },
  ];
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, true, 'an undeclared map must not lose its route');
  assert.equal(route.rejected, undefined);
});

test('an explicitly empty ability set does reject requires links', () => {
  // Declared-empty is a fact: this character can do nothing. It must be treated
  // differently from "the map never said", or the fallback above would silently
  // disable the check for everyone.
  const loaded = platformMap();
  loaded.base.rules.abilities = [];
  loaded.base.entities.jump_links = [
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0, requires: ['jump'] },
  ];
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, false);
  assert.equal(route.rejected?.[0]?.reason, 'MISSING_ABILITY');
});

test('a link that requires an ability the character lacks is rejected', () => {
  const loaded = platformMap();
  loaded.base.rules.abilities = ['jump'];
  loaded.base.entities.jump_links = [
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0, requires: ['double_jump'] },
  ];
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, false);
  assert.equal(route.reason, 'NO_PATH');
  assert.equal(route.rejected?.[0]?.reason, 'MISSING_ABILITY');
  assert.match(route.text, /MISSING_ABILITY/);
});

test('a link beyond the recorded jump distance is rejected', () => {
  const loaded = platformMap();
  loaded.base.entities.jump_links = [
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 9, dy: 0, maxJumpDistance: 5 },
  ];
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, false);
  assert.equal(route.rejected?.[0]?.reason, 'EXCEEDS_JUMP_DISTANCE');
});

test('a link beyond the recorded jump height is rejected', () => {
  const loaded = platformMap();
  loaded.base.entities.jump_links = [
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 6, maxJumpHeight: 4 },
  ];
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, false);
  assert.equal(route.rejected?.[0]?.reason, 'EXCEEDS_JUMP_HEIGHT');
});

test('a link within its recorded limits stays usable', () => {
  const loaded = platformMap();
  loaded.base.entities.jump_links = [
    {
      from: 'PLAT_1',
      to: 'PLAT_2',
      type: 'jump',
      dx: 3,
      dy: 2,
      maxJumpDistance: 5,
      maxJumpHeight: 4,
      requires: ['jump'],
    },
  ];
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, true);
  assert.equal(route.jumps, 1);
});

test('explicit abilities change which links are usable', () => {
  const loaded = platformMap();
  loaded.base.entities.jump_links = [
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0, requires: ['double_jump'] },
  ];
  const index = new MapIndex(loaded);
  assert.equal(computePlatformRoute(index, 'S1', 'G1').found, false);
  const withAbility = computePlatformRoute(index, 'S1', 'G1', {
    abilities: ['jump', 'double_jump'],
  });
  assert.equal(withAbility.found, true);
  assert.equal(withAbility.jumps, 1);
});

test('a successful route summarizes rejections instead of listing them', () => {
  // A map can record hundreds of links; the full rejection list would travel in
  // every successful answer and be billed as tokens. Success needs the count and
  // the reasons, not each entry.
  const loaded = platformMap();
  loaded.base.rules.abilities = ['jump'];
  loaded.base.entities.jump_links = [
    // A usable path exists...
    { from: 'PLAT_1', to: 'PLAT_2', type: 'jump', dx: 3, dy: 0 },
    // ...alongside many impossible ones.
    ...Array.from({ length: 40 }, (_, index) => ({
      from: 'PLAT_1',
      to: `PLAT_DEAD_${String(index)}`,
      type: 'jump' as const,
      dx: 3,
      dy: 0,
      requires: ['double_jump'],
    })),
  ];
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, true);
  assert.equal(route.rejected, undefined, 'the success path must not carry the full list');
  assert.deepEqual(route.rejectedSummary, { count: 40, reasons: ['MISSING_ABILITY'] });
});

test('a failed route still lists every rejected link', () => {
  // On failure the individual links *are* the explanation, so nothing is trimmed.
  const loaded = platformMap();
  loaded.base.rules.abilities = ['jump'];
  loaded.base.entities.jump_links = Array.from({ length: 5 }, (_, index) => ({
    from: 'PLAT_1',
    to: 'PLAT_2',
    type: 'jump' as const,
    dx: 3,
    dy: 0,
    requires: ['double_jump'],
    ...(index === 0 ? {} : {}),
  }));
  const index = new MapIndex(loaded);
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, false);
  assert.equal(route.rejected?.length, 5);
  assert.equal(route.rejectedSummary, undefined);
});

test('platform route reports missing links', () => {
  const index = new MapIndex(platformMap(false));
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, false);
  assert.equal(route.reason, 'NO_PATH');
});

test('platform route does not snap arbitrary air points to a platform', () => {
  const index = new MapIndex(platformMap());
  const route = computePlatformRoute(index, 'S1', [13, 0]);
  assert.equal(route.found, false);
  assert.equal(route.reason, 'NO_PLATFORM');
});

test('platform route accepts points on the platform top row', () => {
  const index = new MapIndex(platformMap());
  const route = computePlatformRoute(index, 'S1', [3, 5]);
  assert.equal(route.found, true);
  assert.deepEqual(route.platforms, ['PLAT_1']);
});
