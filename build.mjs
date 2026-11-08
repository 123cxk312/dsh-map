import { build } from 'esbuild';
import { rm } from 'node:fs/promises';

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
