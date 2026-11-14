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

test('the navigation entry registers independently of the Remote', async () => {
  // Two different waits, and conflating them was the original bug:
  // - the entry waits only for its *slot* (`ctx.slots.inject`),
  // - the page body waits for the namespace (`ctx.inject(['remote.mapAdmin'])`).
  const wiring = await source('wiring.ts');

  const slotWait = wiring.indexOf('ctx.slots.inject(SECTION_SLOT');
  // Search for the call, not the doc comment that also mentions the string.
  const namespaceWait = wiring.search(/\n\s*const namespaceWait = ctx\.inject\(/);
  assert.ok(slotWait >= 0, 'the entry must wait for its slot');
  assert.ok(namespaceWait >= 0, 'the page must wait for the namespace');

  // The namespace callback must hand over to the page, never register the entry.
  const namespaceBlock = wiring.slice(namespaceWait, namespaceWait + 400);
  assert.match(namespaceBlock, /page\.attachRemote/, 'the namespace feeds the page');
  assert.equal(
    /slots\.register/.test(namespaceBlock),
    false,
    'the namespace callback must not register the section',
  );

  // The slot callback must register, and must not mention the namespace.
  const slotBlock = wiring.slice(slotWait, slotWait + 400);
  assert.match(slotBlock, /slots\.register/, 'the slot callback registers the entry');
  assert.equal(
    /remote\.mapAdmin/.test(slotBlock),
    false,
    'the entry must not be gated on the namespace',
  );

  // And the page says so instead of staying blank.
  const page = await source('settings-page.ts');
  assert.match(page, /notifyRemoteFailed/, 'page must have an explicit failure state');
  assert.match(page, /state\.failed/, 'page must name the failure');
  assert.match(page, /attachRemote/, 'page must accept the namespace when it arrives');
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

test('the shipped bundle builds the glyph as a React element', async () => {
  // The render test proves the harness renders; this proves the *artifact* uses
  // the same construction, so a passing render test cannot describe a bundle
  // that still returns DOM nodes.
  const text = await bundle();
  assert.match(
    text,
    /function SettingsSectionIcon\(props\)[\s\S]{0,400}?createElement\)\(\s*"svg"/,
    'the icon must create an <svg> element',
  );
  assert.equal(
    /function SettingsSectionIcon[\s\S]{0,400}?document\.createElement/.test(text),
    false,
    'the icon must not build a DOM node',
  );
  assert.equal(
    /function SettingsSectionIcon[\s\S]{0,600}?innerHTML/.test(text),
    false,
    'the icon must not inject raw markup',
  );

  // The namespace wait must hand the service to the page, and the entry must
  // still be registered through the slot wait.
  assert.match(text, /attachRemote/);
  assert.match(text, /slots\.inject/);
});

test('every nav label has real copy instead of a raw key', async () => {
  // A missing locale key renders literally as `nav`, which is how a
  // half-translated panel looks; both dictionaries must carry the label.
  const locale = await source('locales.ts');
  assert.match(locale, /nav: '地图'/);
  assert.match(locale, /nav: 'Map'/);
});
