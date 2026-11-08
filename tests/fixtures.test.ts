import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import { errorsOnly, validateBase } from '../src/map/validate.ts';

test('all fixture presets validate', () => {
  const specs = [
    ['empty', 16, 12],
    ['maze', 21, 15],
    ['rooms', 24, 16],
    ['choke', 21, 15],
  ] as const;
  for (const [kind, width, height] of specs) {
    const result = fixture(kind, { width, height, id: `fixture_${kind}` });
    const issues = errorsOnly(validateBase(result.base, result));
    assert.deepEqual(issues, [], `${kind}: ${issues.map((issue) => issue.message).join('; ')}`);
  }
});

test('fixtures are deterministic per seed', () => {
  for (const kind of ['maze', 'rooms'] as const) {
    const a = fixture(kind, { width: 24, height: 16, seed: 7, id: 'det_a' });
    const b = fixture(kind, { width: 24, height: 16, seed: 7, id: 'det_b' });
    assert.deepEqual(a.walkable, b.walkable);
  }
});

test('maze sizes are normalized to odd dimensions', () => {
  const result = fixture('maze', { width: 20, height: 14, id: 'maze_odd' });
  assert.equal(result.base.coord.size[0], 21);
  assert.equal(result.base.coord.size[1], 15);
});

test('choke fixtures include a derived choke', () => {
  const result = fixture('choke', { width: 21, height: 15, id: 'choke_k' });
  assert.equal(result.base.derived?.chokes?.[0]?.id, 'K1');
});
