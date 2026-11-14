import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

async function bundle(): Promise<string> {
  return readFile(join(root, 'lib', 'client.js'), 'utf8');
}

async function source(name: string): Promise<string> {
  return readFile(join(root, 'src', 'client', name), 'utf8');
}

test('package declares the DSH client half', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
    exports: Record<string, string>;
    dsh: { client?: { platform: string; inject: string[] } };
  };
  assert.equal(pkg.exports['./client'], './lib/client.js');
  assert.ok(pkg.dsh.client);
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes'));
});

test('built client bundle uses the DSH module loader wrapper', async () => {
  const text = await bundle();
  assert.match(text, /window\.__ModuleLoader__\.load\(\{/);
  assert.match(text, /id: "dsh-map"/);
  assert.match(text, /factory: \(require\) =>/);
  assert.match(text, /return module\.exports;/);
  // React stays a host dependency, never bundled.
  assert.equal(/__SECRET_INTERNALS/.test(text), false);
  assert.deepEqual([...text.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]), ['react']);
});

test('client bundle never imports node builtins', async () => {
  const text = await bundle();
  for (const builtin of ['node:fs', 'node:path', 'node:sqlite', 'node:crypto']) {
    assert.equal(
      text.includes(`require("${builtin}")`),
      false,
      `client bundle must not require ${builtin}`,
    );
  }
});

test('the bundle waits for the slot before registering it', async () => {
  // The regression this guards: calling `slots.register('settings.section')`
  // before the shell declares the slot throws, and inside `apply` that throw
  // removes the whole navigation entry. Both the section and its optional glyph
  // must therefore go through `slots.inject`.
  const wiring = await source('wiring.ts');
  assert.match(wiring, /ctx\.slots\.inject\(SECTION_SLOT/, 'section must wait for its slot');
  assert.match(wiring, /ctx\.slots\.inject\(SECTION_ICON_SLOT/, 'glyph must wait for its slot');
  assert.equal(
    /ctx\.slots\.register\(/g.test(wiring) && !/inject/.test(wiring),
    false,
    'no bare registration anywhere',
  );

  // ...and the shipped bundle carries that ordering, not just the source.
  const text = await bundle();
  assert.ok(text.includes('slots.inject'), 'bundle must contain the wait');
  assert.ok(text.includes('settings.section.icon'), 'bundle must mount the glyph');
});

test('the navigation entry does not depend on the Remote mount', async () => {
  // The entry used to be registered inside `ctx.inject(['remote.mapAdmin'])`,
  // so a failed or slow mount erased the nav row. The entry now registers as
  // soon as the slot exists; the Remote only decides the page body.
  const wiring = await source('wiring.ts');
  const injectIndex = wiring.indexOf('ctx.slots.inject(SECTION_SLOT');
  const remoteIndex = wiring.indexOf('$mount');
  assert.ok(injectIndex >= 0 && remoteIndex >= 0);
  assert.equal(
    /ctx\.inject\(\[[^\]]*remote\.mapAdmin/.test(wiring),
    false,
    'the section must not be gated on the Remote namespace',
  );

  // And the page says so instead of staying blank.
  const page = await source('settings-page.ts');
  assert.match(page, /notifyRemoteFailed/, 'page must have an explicit failure state');
  assert.match(page, /state\.failed/, 'page must name the failure');
});

test('settings page renders no model-download module at all', async () => {
  // Model download belongs to G8/VLM. "Not yet wired" is not an option: the
  // page must contain no placeholder, no disabled control, and no copy for it.
  for (const name of ['settings-page.ts', 'locales.ts', 'index.ts', 'wiring.ts']) {
    const text = await source(name);
    assert.equal(
      /模型下载|downloadModel|modelDownload|coming soon|即将推出/.test(text),
      false,
      `${name} must not mention a model download`,
    );
  }
  const text = await bundle();
  assert.equal(/downloadModel|modelDownload/.test(text), false);
});

test('every nav label has real copy instead of a raw key', async () => {
  // A missing locale key renders literally as `nav`, which is how a
  // half-translated panel looks; both dictionaries must carry the label.
  const locale = await source('locales.ts');
  assert.match(locale, /nav: '地图'/);
  assert.match(locale, /nav: 'Map'/);
});
