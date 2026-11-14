import { build } from 'esbuild';
import { readFile, rm, writeFile } from 'node:fs/promises';

await rm('lib', { recursive: true, force: true });

await build({
  entryPoints: { index: 'src/index.ts', mapforge: 'src/cli/mapforge.ts', plugin: 'src/plugin.ts' },
  outdir: 'lib',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  external: ['fast-xml-parser', '@deepseek-ai/dsh-tools', 'sharp'],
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
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
await build({
  entryPoints: { client: 'src/client/index.ts' },
  outdir: '.client-build',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2020',
  globalName: '__dshMapClient',
  sourcemap: false,
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  logLevel: 'info',
});

const bundle = await readFile('.client-build/client.js', 'utf8');
const wrapped = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkg.name)},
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
