import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { computePlatformRoute } from '../src/nav/platform.ts';
import { MapIndex } from '../src/query/index.ts';
import type { BaseMap, JumpLink, LoadedMap, Platform } from '../src/map/types.ts';

/**
 * The shipped side-view map must be unaffected by fail-closed link filtering.
 *
 * The data comes from `tests/fixtures/platform-smb1_1_1.json`, not from `maps/`:
 * the map library is gitignored, so a test that loaded it directly would pass only
 * on a machine that had generated it and silently return everywhere else — a green
 * tick that proves nothing. The fixture is extracted by
 * `node tools/extract-platform-fixture.mjs`.
 *
 * `smb1_1_1` records 274 jump links with abilities `jump`/`run`, and every link
 * carries `requires`, `maxJumpHeight`, and `maxJumpDistance`. Asserting the exact
 * route is what catches an over-eager filter: rejecting valid edges would still
 * pass a synthetic test but change these numbers.
 */

interface PlatformFixture {
  readonly id: string;
  readonly size: [number, number];
  readonly profile: BaseMap['profile'];
  readonly rules: {
    readonly movement: BaseMap['rules']['movement'];
    readonly gravity: boolean;
    readonly corner_cutting: boolean;
    readonly abilities?: string[];
  };
  readonly spawns: BaseMap['entities']['spawns'];
  readonly objectives: BaseMap['entities']['objectives'];
  readonly platforms: readonly Platform[];
  readonly jumpLinks: readonly JumpLink[];
}

function loadFixture(): PlatformFixture {
  return JSON.parse(
    readFileSync(join('tests', 'fixtures', 'platform-smb1_1_1.json'), 'utf8'),
  ) as PlatformFixture;
}

/** Build a LoadedMap from the fixture: the solid layer is not used by platform routing. */
function fixtureMap(): LoadedMap {
  const fixture = loadFixture();
  const base = createBase(fixture.size[0], fixture.size[1], {
    id: fixture.id,
    name: fixture.id,
    source: 'import',
    profile: fixture.profile,
  });
  base.rules.corner_cutting = fixture.rules.corner_cutting;
  base.rules.gravity = fixture.rules.gravity;
  base.rules.movement = fixture.rules.movement;
  if (fixture.rules.abilities === undefined) delete base.rules.abilities;
  else base.rules.abilities = [...fixture.rules.abilities];
  base.entities = {
    ...(fixture.spawns === undefined ? {} : { spawns: [...fixture.spawns] }),
    ...(fixture.objectives === undefined ? {} : { objectives: [...fixture.objectives] }),
    platforms: [...fixture.platforms],
    jump_links: [...fixture.jumpLinks],
  };
  attachBinaryLayers(base, { walkable: new Uint8Array(fixture.size[0] * fixture.size[1]) });
  return { base };
}

test('the platform fixture describes the shipped side-view map', () => {
  // Guards the fixture itself: if it drifts from the map, the route assertion
  // below would be testing a different map without saying so.
  const fixture = loadFixture();
  assert.deepEqual(fixture.size, [191, 15]);
  assert.equal(fixture.platforms.length, 65);
  assert.equal(fixture.jumpLinks.length, 274);
  assert.deepEqual(fixture.rules.abilities, ['jump', 'run']);
  // Every link carries the three constraints, so the filter is actually exercised.
  for (const link of fixture.jumpLinks) {
    assert.ok(link.requires !== undefined, `${link.from}->${link.to} has no requires`);
    assert.ok(
      link.maxJumpHeight !== undefined,
      `${link.from}->${link.to} has no maxJumpHeight`,
    );
    assert.ok(
      link.maxJumpDistance !== undefined,
      `${link.from}->${link.to} has no maxJumpDistance`,
    );
  }
});

test('the shipped side-view map keeps its reference route', () => {
  const index = new MapIndex(fixtureMap());
  const route = computePlatformRoute(index, 'S1', 'G1');
  assert.equal(route.found, true);
  assert.equal(route.jumps, 21, 'reference jump count for S1 -> G1');
  assert.equal(route.cost, 35.4);
  assert.equal(route.rejected, undefined, 'no recorded link may be filtered out');
  assert.equal(route.rejectedSummary, undefined, 'nothing was rejected');
});

test('the reference route still works with the map abilities removed', () => {
  // `rules.abilities` is optional. The shipped map declares it, but a copy that
  // only carries `profile.abilities` must route the same way — that is the batch 8
  // regression, checked against real data rather than a synthetic pair.
  const loaded = fixtureMap();
  delete loaded.base.rules.abilities;
  const route = computePlatformRoute(new MapIndex(loaded), 'S1', 'G1');
  assert.equal(route.found, true);
  assert.equal(route.jumps, 21);
});
