import { join } from 'node:path';
import sharp from 'sharp';
import { renderSvg } from './preview.ts';
import { mergeVarSet } from './merge.ts';
import { varDir } from './var-store.ts';
import type { VarSet } from './var.ts';
import type { MapStore } from './store.ts';
import type { LoadedMap } from './types.ts';

export interface VarPreviewResult {
  readonly pngPath: string;
  readonly svgPath: string;
  readonly var_set_hash: string;
  readonly snapshot_hash: string;
}

export async function writeVarPreview(
  store: MapStore,
  loaded: LoadedMap,
  varSet: VarSet,
  varId: string,
  options: { scale?: number } = {},
): Promise<VarPreviewResult> {
  const merged = mergeVarSet(loaded, varSet);
  const svg = renderSvg(merged, { scale: options.scale ?? 8 });
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  const dir = varDir(store, loaded.base.id);
  await store.safeFs.mkdir({ path: dir, mode: 'write', purpose: 'map' });
  const pngPath = join(dir, `${varId}.preview.png`);
  const svgPath = join(dir, `${varId}.preview.svg`);
  await store.safeFs.writeFileAtomic(
    { path: pngPath, mode: 'write', purpose: 'map' },
    png,
  );
  await store.safeFs.writeFileAtomic(
    { path: svgPath, mode: 'write', purpose: 'map' },
    `${svg}\n`,
  );
  return {
    pngPath,
    svgPath,
    var_set_hash: merged.var_set_hash,
    snapshot_hash: merged.snapshot_hash,
  };
}
