import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Theme contract for the settings page stylesheet.
 *
 * The page shipped with unreadable buttons: every colour token was spelled
 * `--dsh-*`, but the host theme defines `--dsw-alias-*` / `--dsw-static-*`. All
 * those lookups missed, CSS fell through to dark hard-coded fallbacks on a light
 * panel, and the label vanished into the fill.
 *
 * A unit test cannot see computed colours, but it can prove the two facts that
 * together rule the bug out:
 *
 * 1. every custom property the stylesheet reads exists in the host theme;
 * 2. no declaration paints text and fill from hard-coded dark values.
 *
 * The token list below is transcribed from `@deepseek-ai/dsh-client-ui-theme`
 * (the package that ships the light and dark palettes) because it is a
 * transitive dependency of the installed DSH and not resolvable from this
 * workspace. `THEME_TOKEN_SOURCE` records where it came from so a reader can
 * re-check after a host upgrade.
 */

/** Where the list came from; re-read this file when the host theme changes. */
const THEME_TOKEN_SOURCE =
  '@deepseek-ai/dsh-client-ui-theme/lib/client.js (DSH 0.2.2-rc.1)';

/** Tokens this stylesheet is allowed to use. */
const THEME_TOKENS = new Set([
  // Alias tokens: semantic surfaces, labels, borders, brand.
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-layer-3',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-bg-skeleton',
  '--dsw-alias-bg-multi-select',
  '--dsw-alias-border-inverted',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-border-l3',
  '--dsw-alias-border-l4',
  '--dsw-alias-brand-primary',
  '--dsw-alias-brand-text',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  // Static palette steps the page needs for badges and error text.
  '--dsw-static-red-600',
  '--dsw-static-amber-500',
  '--dsw-static-amber-600',
  '--dsw-static-green-500',
  // Typography.
  '--ds-font-family-code',
]);

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** The stylesheet the client injects, extracted from `dom.ts`. */
async function stylesheet(): Promise<string> {
  const source = await readFile(join(root, 'src', 'client', 'dom.ts'), 'utf8');
  const match = /style\.textContent\s*=\s*`([\s\S]*?)`/.exec(source);
  assert.ok(match, 'dom.ts must assign a template-literal stylesheet');
  return match[1]!;
}

test('every theme token the stylesheet reads exists in the host theme', async () => {
  const css = await stylesheet();
  const referenced = [...new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]!))];
  assert.ok(referenced.length > 8, 'the stylesheet must actually use theme tokens');

  const unknown = referenced.filter((name) => !THEME_TOKENS.has(name));
  assert.deepEqual(
    unknown,
    [],
    `unknown theme tokens (${THEME_TOKEN_SOURCE}): ${unknown.join(', ')}`,
  );
});

test('the stylesheet never reads an invented prefix', async () => {
  const css = await stylesheet();
  // `--dsh-*` was the wrong prefix and is how every colour lookup missed.
  assert.deepEqual(
    [...css.matchAll(/var\((--dsh-[a-z0-9-]+)/g)].map((m) => m[1]!),
    [],
    'theme reads must use the host prefix, not --dsh-',
  );
});

test('buttons paint a light surface instead of a hard-coded dark fill', async () => {
  const css = await stylesheet();
  const rule = /\.dsh-map-button\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'the button rule must exist');
  const body = rule[1]!;

  assert.match(body, /background:var\(--dsw-alias-bg-layer-/, 'the fill must come from a theme layer');
  assert.match(body, /color:var\(--dsw-alias-label-primary/, 'the label must come from the theme');
  assert.match(body, /border:1px solid var\(--dsw-alias-border-/, 'the border must come from the theme');

  // The exact bug: a dark fill on a light panel only the disabled state may
  // reduce contrast, and it does so through opacity.
  assert.equal(
    /background:\s*#[0-3][0-9a-f]{5}/i.test(body),
    false,
    'the button must not hard-code a dark fill',
  );
  assert.equal(/color:\s*inherit/.test(body), false, 'an inherited colour is what vanished');
});

test('no rule hard-codes a dark surface as a fallback', async () => {
  const css = await stylesheet();
  // Fallbacks exist for a bare host, but they must stay neutral so a missing
  // theme degrades to readable defaults rather than a dark panel.
  const dark = [...css.matchAll(/(?:background|background-color)\s*:\s*#([0-3])([0-9a-f]{5})\b/gi)];
  assert.deepEqual(
    dark.map((m) => `#${m[1]}${m[2]}`),
    [],
    'a dark background fallback would be unreadable on a light theme',
  );
});

test('the preview keeps the renderer background and states its content', async () => {
  const css = await stylesheet();
  const rule = /\.dsh-map-preview\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, 'the preview rule must exist');
  // Tinting the container made a dark SVG look empty: the renderer paints its
  // own opaque rect, so the container stays a theme layer.
  assert.match(rule[1]!, /background:var\(--dsw-alias-bg-layer-1/);
  assert.equal(/#111\b/i.test(rule[1]!), false, 'the preview must not force a dark canvas');

  // The caption proves the render produced something, so "nothing happened" and
  // "rendered a blank map" are distinguishable.
  assert.match(css, /\.dsh-map-preview-caption\s*\{/);
});
