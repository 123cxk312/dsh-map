#!/usr/bin/env node
/**
 * Extract the platform-routing fixture from a generated map.
 *
 * `maps/` is gitignored, so a test that loads `maps/smb1_1_1` passes only on a
 * machine that has generated it and silently returns everywhere else. This script
 * copies the parts a platform-route assertion needs into `tests/fixtures/`, so the
 * check runs on a fresh checkout.
 *
 * Run after regenerating the map: `node tools/extract-platform-fixture.mjs`.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const MAP_ID = 'smb1_1_1';
const OUT = join('tests', 'fixtures', 'platform-smb1_1_1.json');

const base = JSON.parse(await readFile(join('maps', MAP_ID, 'base.json'), 'utf8'));
const fixture = {
  note:
    'Extracted from maps/smb1_1_1/base.json so the platform reference route can be ' +
    'asserted without a generated map library. Regenerate with: node tools/extract-platform-fixture.mjs',
  id: MAP_ID,
  size: base.coord.size,
  profile: base.profile,
  rules: {
    movement: base.rules.movement,
    gravity: base.rules.gravity,
    corner_cutting: base.rules.corner_cutting,
    abilities: base.rules.abilities,
  },
  spawns: base.entities.spawns,
  objectives: base.entities.objectives,
  platforms: base.entities.platforms,
  jumpLinks: base.entities.jump_links,
};
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(
  `WROTE ${OUT} platforms=${fixture.platforms.length} links=${fixture.jumpLinks.length} size=${fixture.size.join('x')}`,
);
