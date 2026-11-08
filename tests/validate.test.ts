import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import { attachBinaryLayers, createBase } from '../src/import/common.ts';
import { errorsOnly, validateBase } from '../src/map/validate.ts';
import type { BaseMap } from '../src/map/types.ts';

function smallMap(walkable: number[], width: number, height: number, id: string): BaseMap {
  const grid = Uint8Array.from(walkable);
  const base = createBase(width, height, { id, name: id, source: 'manual' });
  attachBinaryLayers(base, { walkable: grid });
  base.entities.spawns = [{ id: 'S1', pos: [0, 0] }];
  return base;
}

test('valid fixtures pass full validation', () => {
  for (const kind of ['empty', 'maze', 'rooms', 'choke'] as const) {
    const result = fixture(kind, { width: kind === 'rooms' ? 24 : 21, height: kind === 'rooms' ? 16 : 15, id: `validate_${kind}` });
    const issues = errorsOnly(validateBase(result.base, result));
    assert.deepEqual(issues, [], `${kind}: ${issues.map((issue) => issue.message).join('; ')}`);
  }
});

test('disconnected POI is reported', () => {
  const base = smallMap([1, 0, 1], 3, 1, 'validate_disconnected');
  base.entities.pois = [{ id: 'P1', pos: [2, 0], kind: 'shop' }];
  const issues = errorsOnly(validateBase(base, { walkable: Uint8Array.from([1, 0, 1]) }));
  assert.ok(issues.some((issue) => /unreachable/.test(issue.message)));
});

test('anchor on a wall is reported', () => {
  const base = smallMap([1, 0, 1], 3, 1, 'validate_wall');
  base.entities.pois = [{ id: 'P1', pos: [1, 0], kind: 'shop' }];
  const issues = errorsOnly(validateBase(base, { walkable: Uint8Array.from([1, 0, 1]) }));
  assert.ok(issues.some((issue) => /non-walkable/.test(issue.message)));
});

test('calibration and round-trip errors are reported', () => {
  const base = smallMap([1, 1, 1], 3, 1, 'validate_calibration');
  base.coord.screen = [3, 1];
  base.coord.calibration = { type: 'affine2d', matrix: [1, 0, 0, 0, 1, 0], rmse: 1.2 };
  const issues = errorsOnly(validateBase(base, { walkable: Uint8Array.from([1, 1, 1]) }));
  assert.ok(issues.some((issue) => issue.path === 'coord.calibration.rmse'));
});

test('B-02 round-trip passes for grid-derived calibration', () => {
  const base = smallMap([1, 1, 1], 3, 1, 'validate_roundtrip');
  base.coord.screen = [192, 64];
  base.coord.calibration = { type: 'affine2d', matrix: [64, 0, 0, 0, 64, 0], rmse: 0 };
  const issues = errorsOnly(validateBase(base, { walkable: Uint8Array.from([1, 1, 1]) }));
  assert.deepEqual(issues, []);
});

test('visual maps without metric calibration are rejected', () => {
  const base = smallMap([1, 1, 1], 3, 1, 'validate_visual_calibration');
  base.ext = { visual: { manifest: 'visual.json' } };
  const issues = errorsOnly(validateBase(base, { walkable: Uint8Array.from([1, 1, 1]) }));
  assert.ok(issues.some((issue) => /visual maps require/.test(issue.message)));
});

test('terrain length mismatch is reported', () => {
  const base = smallMap([1, 1, 1], 3, 1, 'validate_terrain');
  const issues = errorsOnly(
    validateBase(base, { walkable: Uint8Array.from([1, 1, 1]), terrain: Uint8Array.from([0, 1]) }),
  );
  assert.ok(issues.some((issue) => issue.path === 'terrain'));
});
