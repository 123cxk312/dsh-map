import { join } from 'node:path';
import type { MapStore } from './store.ts';
import {
  EXPERIENCE_SCHEMA,
  ExperienceError,
  emptyExperienceGraph,
  experienceIssues,
  pruneBlockedEdges,
  pruneStaleEdges,
  type ExperienceGraph,
} from '../nav/experience.ts';
import type { Pos } from './types.ts';

export const NAV_DIR = 'nav';
export const EXPERIENCE_FILE = 'experience.json';

export function experienceDir(store: MapStore, mapId: string): string {
  return join(store.dirFor(mapId), NAV_DIR);
}

export function experiencePath(store: MapStore, mapId: string): string {
  return join(experienceDir(store, mapId), EXPERIENCE_FILE);
}

export async function loadExperience(
  store: MapStore,
  mapId: string,
): Promise<ExperienceGraph | undefined> {
  const raw = await store.safeFs.tryReadFile({
    path: experiencePath(store, mapId),
    mode: 'read',
    purpose: 'map',
  });
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new ExperienceError('EXPERIENCE_INVALID', 'nav/experience.json is not valid JSON');
  }
  const issues = experienceIssues(parsed);
  if (issues.length > 0) {
    throw new ExperienceError('EXPERIENCE_INVALID', issues.join('; '));
  }
  return parsed as ExperienceGraph;
}

export async function writeExperience(
  store: MapStore,
  graph: ExperienceGraph,
): Promise<string> {
  const issues = experienceIssues(graph);
  if (issues.length > 0) {
    throw new ExperienceError('EXPERIENCE_INVALID', issues.join('; '));
  }
  const dir = experienceDir(store, graph.map_id);
  await store.safeFs.mkdir({ path: dir, mode: 'write', purpose: 'map' });
  const path = experiencePath(store, graph.map_id);
  await store.safeFs.writeFileAtomic(
    { path, mode: 'write', purpose: 'map' },
    `${JSON.stringify(graph, null, 2)}\n`,
  );
  return path;
}

/** Load + validate against the current snapshot; drop everything on mismatch. */
export async function loadExperienceFor(
  store: MapStore,
  mapId: string,
  baseHash: string,
  mapVersion: number,
): Promise<ExperienceGraph> {
  const loaded = await loadExperience(store, mapId);
  if (loaded === undefined) return emptyExperienceGraph(mapId, baseHash, mapVersion);
  if (loaded.base_hash !== baseHash || loaded.map_version !== mapVersion) {
    return emptyExperienceGraph(mapId, baseHash, mapVersion);
  }
  return loaded;
}

/** Is every cell on the straight segment between two points walkable? */
export function segmentClear(
  walkable: Uint8Array | undefined,
  width: number,
  height: number,
  from: Pos,
  to: Pos,
): boolean {
  if (walkable === undefined) return false;
  const steps = Math.max(Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1]));
  if (steps === 0) {
    const x = Math.round(from[0]);
    const y = Math.round(from[1]);
    return x >= 0 && y >= 0 && x < width && y < height && walkable[y * width + x] === 1;
  }
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(from[0] + (to[0] - from[0]) * t);
    const y = Math.round(from[1] + (to[1] - from[1]) * t);
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    if (walkable[y * width + x] !== 1) return false;
  }
  return true;
}

export async function maintainExperience(
  store: MapStore,
  graph: ExperienceGraph,
  walkable: Uint8Array | undefined,
  width: number,
  height: number,
  now = Date.now() / 1000,
): Promise<{ graph: ExperienceGraph; removed: number }> {
  const blocked = pruneBlockedEdges(graph, (from, to) =>
    segmentClear(walkable, width, height, from, to),
  );
  const stale = pruneStaleEdges(blocked.graph, now);
  if (blocked.removed + stale.removed > 0) {
    await writeExperience(store, stale.graph);
  }
  return { graph: stale.graph, removed: blocked.removed + stale.removed };
}

export { EXPERIENCE_SCHEMA };
