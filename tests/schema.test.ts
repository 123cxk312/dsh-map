import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import { validateSchema } from '../src/map/schema.ts';
import type { BaseMap } from '../src/map/types.ts';

function validBase(): BaseMap {
  return fixture('empty', { width: 16, height: 12, id: 'schema_valid' }).base;
}

function clone(base: BaseMap): BaseMap {
  return structuredClone(base);
}

test('valid fixture passes schema validation', () => {
  const issues = validateSchema(validBase());
  assert.deepEqual(issues, []);
});

test('schema and id are mandatory', () => {
  const base = clone(validBase());
  (base as unknown as Record<string, unknown>).schema = 'other/1';
  assert.ok(validateSchema(base).some((issue) => issue.path === 'schema'));
});

test('duplicate entity ids are rejected', () => {
  const base = clone(validBase());
  base.entities.spawns = [
    { id: 'S1', pos: [1, 1] },
    { id: 'S1', pos: [2, 2] },
  ];
  assert.ok(validateSchema(base).some((issue) => /duplicate id/.test(issue.message)));
});

test('entities outside bounds are rejected', () => {
  const base = clone(validBase());
  base.entities.pois = [{ id: 'P1', pos: [100, 100], kind: 'shop' }];
  assert.ok(validateSchema(base).some((issue) => issue.message.includes('outside map bounds')));
});

test('profile must match perspective and coord type', () => {
  const base = clone(validBase());
  base.profile.perspective = 'side_view';
  base.profile.movement = 'grid8';
  base.profile.canonical = 'grid2d';
  const issues = validateSchema(base);
  assert.ok(issues.some((issue) => issue.path === 'profile.movement'));
  assert.ok(issues.some((issue) => issue.path === 'profile.canonical'));
});

test('chunk count must match coord size', () => {
  const base = clone(validBase());
  base.chunk.count = [3, 3];
  assert.ok(validateSchema(base).some((issue) => issue.path === 'chunk.count'));
});

test('walkable stride must match width', () => {
  const base = clone(validBase());
  base.layers.walkable = { format: 'bitboard', path: 'chunks', chunked: true, stride: 99 };
  assert.ok(validateSchema(base).some((issue) => issue.path === 'layers.walkable.stride'));
});

test('rules must agree with profile', () => {
  const base = clone(validBase());
  base.rules.movement = 'grid4';
  base.rules.gravity = true;
  const issues = validateSchema(base);
  assert.ok(issues.some((issue) => issue.path === 'rules.movement'));
  assert.ok(issues.some((issue) => issue.path === 'rules.gravity'));
});

test('hash profile must be a known version', () => {
  const base = fixture('empty', { width: 10, height: 8, id: 'schema_hash_profile' }).base;
  base.meta.hash_profile = 'dsh-map/hash/999';
  assert.ok(validateSchema(base).some((issue) => issue.path === 'meta.hash_profile'));
  base.meta.hash_profile = 'dsh-map/hash/2';
  assert.ok(!validateSchema(base).some((issue) => issue.path === 'meta.hash_profile'));
});

test('completed maps require a freeze hash field', () => {
  const base = clone(validBase());
  base.meta.status = 'completed';
  base.meta.freeze_hash = 123 as unknown as string;
  assert.ok(validateSchema(base).some((issue) => issue.path === 'meta.freeze_hash'));
});

test('2D maps require a calibration object', () => {
  const base = clone(validBase());
  delete base.coord.calibration;
  assert.ok(
    validateSchema(base).some(
      (issue) => issue.path === 'coord.calibration' && /required/.test(issue.message),
    ),
  );
});

test('visual maps require a metric calibration and screen', () => {
  const base = clone(validBase());
  base.ext = { visual: { manifest: 'visual.json' } };
  base.coord.calibration = { type: 'none', matrix: [], rmse: 0 };
  assert.ok(
    validateSchema(base).some((issue) => /visual maps require/.test(issue.message)),
  );

  base.coord.calibration = { type: 'affine2d', matrix: [1, 0, 0, 0, 1, 0], rmse: 0 };
  assert.ok(validateSchema(base).some((issue) => issue.path === 'coord.screen'));

  base.coord.screen = [16, 12];
  assert.deepEqual(validateSchema(base), []);
});

test('metric calibration requires a positive integer screen', () => {
  const base = clone(validBase());
  base.coord.calibration = { type: 'affine2d', matrix: [1, 0, 0, 0, 1, 0], rmse: 0 };
  base.coord.screen = [0, 12];
  const issues = validateSchema(base);
  assert.ok(issues.some((issue) => /coord.screen/.test(issue.path)));
});

test('game must be a stable id', () => {
  const base = clone(validBase());
  base.game = 'RPG Demo (VX Ace)';
  assert.ok(validateSchema(base).some((issue) => issue.path === 'game'));
  base.game = 'rpg_demo_vxace';
  assert.deepEqual(validateSchema(base), []);
});

test('binary layers must use chunked layout with stride 8', () => {
  const base = clone(validBase());
  base.layers.walkable = { format: 'bitboard', path: 'walkable.bin', stride: 3 };
  const issues = validateSchema(base);
  assert.ok(issues.some((issue) => issue.path === 'layers.walkable.path'));
  assert.ok(issues.some((issue) => issue.path === 'layers.walkable.chunked'));
  assert.ok(issues.some((issue) => issue.path === 'layers.walkable.stride'));
});

test('singular calibrations are rejected', () => {
  const base = clone(validBase());
  base.coord.screen = [16, 12];
  base.coord.calibration = { type: 'affine2d', matrix: [1, 2, 0, 2, 4, 0], rmse: 0 };
  assert.ok(validateSchema(base).some((issue) => /singular/.test(issue.message)));
});
