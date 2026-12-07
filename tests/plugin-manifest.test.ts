import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

interface PluginManifest {
  name: string;
  version: string;
  entry: { name: string; inject: string[] };
}

test('dsh.plugin.json matches package metadata and the documented entry contract', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    files: string[];
  };
  const manifest = JSON.parse(
    await readFile(join(root, 'dsh.plugin.json'), 'utf8'),
  ) as PluginManifest;

  // The distribution name and the plugin identity are allowed to differ: npm rejects `dsh-map`,
  // so the package ships as `mapforge` while the DSH loader still sees plugin id `dsh-map`.
  assert.equal(manifest.name, 'dsh-map');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.entry.name, 'dsh-map');
  assert.deepEqual(manifest.entry.inject, ['tools', 'systemPrompt']);
  assert.ok(pkg.files.includes('dsh.plugin.json'));
  assert.ok(pkg.files.includes('cordis.patch.yml'));
});
