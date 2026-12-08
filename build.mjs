import { build } from 'esbuild';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { computeValidationCodeHash } from './src/map/validation-code.ts';

await rm('lib', { recursive: true, force: true });

/**
 * Bake the validation-code hash into the bundle.
 *
 * A `validation.json` records which checker produced it, so that a verdict can be
 * told apart from one produced by different logic. Reading the sources at runtime
 * would tie a shipped bundle to files it may not have, so the value is computed
 * here and injected as a define — the same recipe `computeValidationCodeHash`
 * uses, so a test-run report and a bundled report agree.
 */
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const validationCodeHash = await computeValidationCodeHash();
console.log(`validation code hash ${validationCodeHash}`);

await build({
  entryPoints: { index: 'src/index.ts', mapforge: 'src/cli/mapforge.ts', plugin: 'src/plugin.ts' },
  outdir: 'lib',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  // Keep the maps for line numbers but drop the embedded sources: without this every `.js.map` carries a
  // full copy of `src/` (measured 935k / 928k / 1.26M characters), so the tarball would ship the source
  // it is meant to bundle.
  sourcesContent: false,
  external: ['fast-xml-parser', '@deepseek-ai/dsh-tools', 'sharp'],
  define: {
    'globalThis.__DSH_MAP_VALIDATION_CODE_HASH__': JSON.stringify(validationCodeHash),
    'globalThis.__DSH_MAP_PLUGIN_VERSION__': JSON.stringify(pkg.version),
  },
  logLevel: 'info',
});

/**
 * Client half.
 *
 * DSH loads a browser plugin as `window.__ModuleLoader__.load({ id, factory })`
 * and expects the factory to receive `require` and return the module exports.
 * esbuild cannot emit that wrapper directly, so build an IIFE whose body calls
 * the loader, then wrap it. React stays external: the host supplies it through
 * `require('react')` from the module table.
 */
const clientPkg = JSON.parse(await readFile('package.json', 'utf8'));
await build({
  entryPoints: { client: 'src/client/index.ts' },
  outdir: '.client-build',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2020',
  globalName: '__dshMapClient',
  sourcemap: false,
  // Symmetry with the node build: if a sourcemap is ever turned on here, it must not embed `src/` either.
  sourcesContent: false,
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  logLevel: 'info',
});

const bundle = await readFile('.client-build/client.js', 'utf8');
const wrapped = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(clientPkg.name)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
${bundle}
    Object.assign(exports, __dshMapClient);
    return module.exports;
  },
});
`;
await writeFile('lib/client.js', wrapped, 'utf8');
await rm('.client-build', { recursive: true, force: true });
console.log('client bundle written to lib/client.js');
