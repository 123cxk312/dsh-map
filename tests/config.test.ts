import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ConfigError,
  DISPLAY_MODES,
  MODE_TABS,
  resolvePluginConfig,
} from '../src/config.ts';

/**
 * Configuration contract.
 *
 * Two failures motivated these: the plugin accepted any object and silently ran
 * on defaults (so a typo looked like "the feature does not exist"), and the
 * display mode had no runtime meaning at all. Validation must therefore be loud
 * and the mode must actually select tabs.
 */

test('an empty config resolves to the documented defaults', () => {
  assert.deepEqual(resolvePluginConfig(undefined), { mode: 'lite' });
  assert.deepEqual(resolvePluginConfig({}), { mode: 'lite' });
  assert.deepEqual(resolvePluginConfig(null), { mode: 'lite' });
});

test('valid options are preserved', () => {
  const resolved = resolvePluginConfig({
    root: 'D:/maps',
    defaultMap: 'rpg_dungeon_2',
    mode: 'advanced',
    security: { mode: 'strict' },
  });
  assert.deepEqual(resolved, {
    root: 'D:/maps',
    defaultMap: 'rpg_dungeon_2',
    mode: 'advanced',
    security: { mode: 'strict' },
  });
});

test('unknown options are rejected instead of ignored', () => {
  // A silently dropped typo is indistinguishable from a missing feature.
  assert.throws(
    () => resolvePluginConfig({ defualtMap: 'x' }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.field === 'defualtMap' &&
      /not a known option/.test(error.message),
  );
});

test('every field is validated with its own name in the message', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ root: 42 }, 'root'],
    [{ root: '' }, 'root'],
    [{ root: 'a\0b' }, 'root'],
    [{ defaultMap: 'RPG' }, 'defaultMap'],
    [{ defaultMap: '../escape' }, 'defaultMap'],
    [{ defaultMap: 7 }, 'defaultMap'],
    [{ mode: 'expert' }, 'mode'],
    [{ mode: 1 }, 'mode'],
    [{ security: [] }, 'security'],
    [{ security: 'strict' }, 'security'],
  ];
  for (const [input, field] of cases) {
    assert.throws(
      () => resolvePluginConfig(input),
      (error: unknown) => error instanceof ConfigError && error.field === field,
      `expected ${JSON.stringify(input)} to be rejected on ${field}`,
    );
  }
});

test('a non-object config is rejected, not coerced', () => {
  for (const input of ['x', 3, true, []]) {
    assert.throws(() => resolvePluginConfig(input), ConfigError);
  }
});

test('every display mode selects a non-empty tab set, and lite is a subset', () => {
  assert.deepEqual([...DISPLAY_MODES], ['lite', 'advanced']);
  for (const mode of DISPLAY_MODES) {
    assert.ok(MODE_TABS[mode].length > 0, `${mode} must show something`);
    assert.equal(MODE_TABS[mode][0], 'overview', 'overview must be the landing tab');
  }
  for (const tab of MODE_TABS.lite) {
    assert.ok(MODE_TABS.advanced.includes(tab), 'lite must be a subset of advanced');
  }
  assert.ok(
    MODE_TABS.advanced.length > MODE_TABS.lite.length,
    'advanced must show more than lite',
  );
});
