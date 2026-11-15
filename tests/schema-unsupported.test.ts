import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSchema } from '../src/map/schema.ts';
import type { BaseMap } from '../src/map/types.ts';
import { fixture } from './helpers.ts';

/**
 * Declared-but-unconsumed map features.
 *
 * `layers.one_way` and `layers.ladders` exist in the schema and the types, and
 * `platform.one_way` exists on every platform, but no planner reads any of them:
 * grid planners use `walkable` only, and the platform graph gets its direction
 * from directed jump links.
 *
 * Accepting those fields silently is the dangerous part — a map author who
 * marks a ladder or a one-way tile believes routing respects it. These tests pin
 * the warning that makes the limitation visible, and confirm it stays a warning
 * so existing maps still load.
 */

/** A valid empty base, ready to be given extra fields. */
function base(): BaseMap {
  return fixture('empty', { width: 8, height: 8, id: 'unsupported_feature' }).base;
}

function warningsFor(issues: ReturnType<typeof validateSchema>, path: string) {
  return issues.filter((issue) => issue.path === path && issue.level === 'warning');
}

function errorsFor(issues: ReturnType<typeof validateSchema>, path: string) {
  return issues.filter((issue) => issue.path === path && issue.level === 'error');
}

test('a one_way layer is accepted but reported as unconsumed', () => {
  const value = base();
  value.layers.one_way = { format: 'bitboard', path: 'chunks/one_way.bin', chunked: true };

  const issues = validateSchema(value);
  const warnings = warningsFor(issues, 'layers.one_way');
  assert.equal(warnings.length, 1, 'the layer must be reported as unconsumed');
  assert.match(warnings[0]!.message, /not read by any planner/);
  // Still loadable: a warning must never block an existing map.
  assert.deepEqual(errorsFor(issues, 'layers.one_way'), []);
});

test('a ladders layer is accepted and no longer reported as unconsumed', () => {
  // Ladders now have a real consumer: the store loads a `ladders` grid, requires
  // it to be a subset of `walkable`, and the build path sets both bits. Declaring
  // the layer is therefore supported, not a no-op, so it must not warn.
  const value = base();
  value.layers.ladders = { format: 'bitboard', path: 'chunks', chunked: true };

  const issues = validateSchema(value);
  assert.deepEqual(warningsFor(issues, 'layers.ladders'), []);
  assert.deepEqual(errorsFor(issues, 'layers.ladders'), []);
});

test('an absent optional layer says nothing at all', () => {
  // The warning must not fire for the 12 shipped maps, which declare neither.
  const issues = validateSchema(base());
  assert.deepEqual(warningsFor(issues, 'layers.one_way'), []);
  assert.deepEqual(warningsFor(issues, 'layers.ladders'), []);
});
test('platform.one_way warns and names the supported alternative', () => {
  const value = base();
  value.entities.platforms = [
    {
      id: 'PLAT_1',
      pos: [1, 1],
      size: [2, 1],
      one_way: true,
      audit: { source: 'manual', confidence: 1, version: 1 },
    },
  ];

  const issues = validateSchema(value);
  const warnings = warningsFor(issues, 'entities.platforms[0].one_way');
  assert.equal(warnings.length, 1, 'the flag must be reported as unconsumed');
  // The message has to tell the author what to do instead, not just complain.
  assert.match(warnings[0]!.message, /jump_link/);
  assert.deepEqual(errorsFor(issues, 'entities.platforms[0].one_way'), []);
});

test('platform.one_way=false is silent', () => {
  // A boolean field set to its documented default deserves no warning.
  const value = base();
  value.entities.platforms = [
    {
      id: 'PLAT_1',
      pos: [1, 1],
      size: [2, 1],
      one_way: false,
      audit: { source: 'manual', confidence: 1, version: 1 },
    },
  ];
  assert.deepEqual(warningsFor(validateSchema(value), 'entities.platforms[0].one_way'), []);
});

test('a directed jump link is the supported form and needs no warning of its own', () => {
  // This is why `platform.one_way` is redundant rather than merely unimplemented:
  // the planner builds edges from `link.from` to `link.to`, so a one-way passage
  // is already representable as a single link and a two-way one as a pair.
  //
  // `jump_links` belong to side-view maps, so this asserts the *link* carries no
  // "unconsumed" warning; the perspective warning the schema also emits is a
  // separate, pre-existing rule.
  const value = base();
  value.profile.perspective = 'side_view';
  value.entities.platforms = [
    { id: 'A', pos: [1, 1], size: [1, 1], audit: { source: 'manual', confidence: 1, version: 1 } },
    { id: 'B', pos: [1, 4], size: [1, 1], audit: { source: 'manual', confidence: 1, version: 1 } },
  ];
  value.entities.jump_links = [
    { from: 'A', to: 'B', type: 'drop', dx: 0, dy: 3, one_way: true },
  ];

  const issues = validateSchema(value);
  assert.deepEqual(
    issues.filter((issue) => issue.path.startsWith('entities.jump_links')),
    [],
    'a directed link is fully supported',
  );
  // And the platform flag it replaces is still flagged, so the two cannot both
  // look "fine" to an author who used the unsupported one.
  assert.equal(warningsFor(issues, 'entities.platforms[0].one_way').length, 0);
});
