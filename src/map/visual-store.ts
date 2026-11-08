import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from './hash.ts';
import type { MapStore } from './store.ts';
import { writeFileAtomic } from '../image/io.ts';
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
): Promise<void> {
  const dir = store.dirFor(id);
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFileAtomic(join(dir, 'visual.json'), text);
  const metaPath = join(dir, 'meta.json');
  let meta: ManifestFile = {};
  try {
    meta = JSON.parse(await readFile(metaPath, 'utf8')) as ManifestFile;
  } catch {
    meta = {};
  }
  meta.files = { ...(meta.files ?? {}), 'visual.json': sha256(text) };
  await writeFileAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  await store.refreshManifestHashes(id);
}

export async function writeVisualArtifacts(
  store: MapStore,
  id: string,
  artifacts: VisualArtifacts,
): Promise<void> {
  const dir = store.dirFor(id);
  const files: Record<string, string | Uint8Array> = {
    'visual.json': `${JSON.stringify(artifacts.manifest, null, 2)}\n`,
    'visual.bin': artifacts.visualBin,
    'visual.png': artifacts.visualPng,
    'map.characters.png': artifacts.charactersPng,
  };
  for (const [name, data] of Object.entries(files)) {
    await writeFileAtomic(join(dir, name), data);
  }

  const metaPath = join(dir, 'meta.json');
  let manifest: ManifestFile = {};
  try {
    manifest = JSON.parse(await readFile(metaPath, 'utf8')) as ManifestFile;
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
  await writeFileAtomic(metaPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await store.refreshManifestHashes(id);
}
