import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MapSettingsPage } from '../src/client/settings-page.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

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
  const text = await readFile(join(root, 'lib', 'client.js'), 'utf8');
  assert.match(text, /window\.__ModuleLoader__\.load\(\{/);
  assert.match(text, /id: "dsh-map"/);
  assert.match(text, /factory: \(require\) =>/);
  assert.match(text, /return module\.exports;/);
  // React stays a host dependency, never bundled.
  assert.doesNotMatch(text, /createElement.*react\/jsx-runtime.*__SECRET_INTERNALS/);
});

test('client bundle never imports node builtins', async () => {
  const text = await readFile(join(root, 'lib', 'client.js'), 'utf8');
  for (const builtin of ['node:fs', 'node:path', 'node:sqlite', 'node:crypto']) {
    assert.equal(
      text.includes(`require("${builtin}")`),
      false,
      `client bundle must not require ${builtin}`,
    );
  }
});

test('settings page refuses to render a model download module', async () => {
  const source = await readFile(
    join(root, 'src', 'client', 'settings-page.ts'),
    'utf8',
  );
  // Model download belongs to G8/VLM; the page must not render a placeholder.
  assert.equal(/模型下载|downloadModel|modelDownload/.test(source), false);
  assert.ok(MapSettingsPage.length >= 0);
});
