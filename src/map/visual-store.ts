import { join } from 'node:path';
import type { SafeFs } from '../security/index.ts';
import { sha256 } from './hash.ts';
import type { MapStore } from './store.ts';
import type { VisualManifest } from '../image/types.ts';

export interface VisualArtifacts {
  manifest: VisualManifest;
  visualBin: Buffer;
  visualPng: Buffer;
  charactersPng: Buffer;
}

interface ManifestFile {
  map_id?: string;
  version?: number;
  status?: string;
  hash?: string;
  freeze_hash?: string | null;
  files?: Record<string, string>;
  visual?: Record<string, unknown>;
}

export async function updateVisualManifest(
  store: MapStore,
  id: string,
  manifest: VisualManifest,
  safeFs?: SafeFs,
): Promise<void> {
  const dir = store.dirFor(id);
  const fs = safeFs ?? store.safeFs;
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await fs.writeFileAtomic(
    { path: join(dir, 'visual.json'), mode: 'write', purpose: 'visual' },
    text,
  );
  const metaPath = join(dir, 'meta.json');
  let meta: ManifestFile = {};
  try {
    const raw = await fs.tryReadFile({ path: metaPath, mode: 'read', purpose: 'map' });
    if (raw !== undefined) meta = JSON.parse(raw.toString('utf8')) as ManifestFile;
  } catch {
    meta = {};
  }
  meta.files = { ...(meta.files ?? {}), 'visual.json': sha256(text) };
  await fs.writeFileAtomic(
    { path: metaPath, mode: 'write', purpose: 'map' },
    `${JSON.stringify(meta, null, 2)}\n`,
  );
  await store.refreshManifestHashes(id);
}

export async function writeVisualArtifacts(
  store: MapStore,
  id: string,
  artifacts: VisualArtifacts,
  safeFs?: SafeFs,
): Promise<void> {
  const dir = store.dirFor(id);
  const fs = safeFs ?? store.safeFs;
  const files: Record<string, string | Uint8Array> = {
    'visual.json': `${JSON.stringify(artifacts.manifest, null, 2)}\n`,
    'visual.bin': artifacts.visualBin,
    'visual.png': artifacts.visualPng,
    'map.characters.png': artifacts.charactersPng,
  };
  for (const [name, data] of Object.entries(files)) {
    await fs.writeFileAtomic(
      { path: join(dir, name), mode: 'write', purpose: 'visual' },
      data,
    );
  }

  const metaPath = join(dir, 'meta.json');
  let manifest: ManifestFile = {};
  try {
    const raw = await fs.tryReadFile({ path: metaPath, mode: 'read', purpose: 'map' });
    if (raw !== undefined) manifest = JSON.parse(raw.toString('utf8')) as ManifestFile;
  } catch {
    manifest = {};
  }
  manifest.files = { ...(manifest.files ?? {}) };
  for (const [name, data] of Object.entries(files)) {
    manifest.files[name] = sha256(data);
  }
  manifest.visual = {
    manifest: 'visual.json',
    binary: 'visual.bin',
    atlas: 'visual.png',
    renders: {
      withCharacters: 'map.characters.png',
    },
  };
  await fs.writeFileAtomic(
    { path: metaPath, mode: 'write', purpose: 'map' },
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await store.refreshManifestHashes(id);
}
