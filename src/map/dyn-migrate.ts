import { join } from 'node:path';
import { encodePng, loadRgba } from '../image/io.ts';
import { renderMapImage } from '../image/render.ts';
import type {
  RgbaImage,
  StaticCharacterRecord,
  StaticCharacterSprite,
  VisualManifest,
} from '../image/types.ts';
import {
  buildVisualAtlas,
  decodeVisualBinary,
  encodeVisualBinary,
} from '../image/visual-format.ts';
import { sha256Bytes, type DynActor, type DynState, type HashString } from '../core/hash/index.ts';
import { applyDerived, deriveMap, loadRegionOverrides } from './derive.ts';
import { finalizeMap } from './deliverables.ts';
import { writeDynState } from './dyn-store.ts';
import type { MapStore } from './store.ts';
import type { BaseMap, Poi } from './types.ts';
import { writeVisualArtifacts } from './visual-store.ts';

export class DynMigrationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DynMigrationError';
    this.code = code;
  }
}

export interface PlayerMigrationResult {
  readonly migrated: boolean;
  readonly map_id: string;
  readonly player_id: string | null;
  readonly player_pos: [number, number] | null;
  readonly base: BaseMap | null;
  readonly dyn: DynState | null;
}

function cropRgba(atlas: RgbaImage, rect: [number, number, number, number], id: string): RgbaImage {
  const [x, y, width, height] = rect;
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    x < 0 ||
    y < 0 ||
    x + width > atlas.width ||
    y + height > atlas.height
  ) {
    throw new DynMigrationError('DYN_MIGRATE_INVALID', `${id}: sprite rect escapes visual.png`);
  }
  const data = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    const sourceStart = ((y + row) * atlas.width + x) * 4;
    const targetStart = row * width * 4;
    atlas.data.copy(data, targetStart, sourceStart, sourceStart + width * 4);
  }
  return { width, height, data };
}

function playerPoi(base: BaseMap): Poi | undefined {
  const players = (base.entities.pois ?? []).filter((poi) => poi.kind === 'player');
  if (players.length > 1) {
    throw new DynMigrationError(
      'ERR_MULTIPLE_PLAYERS',
      `base contains ${players.length} player POIs: ${players.map((poi) => poi.id).join(', ')}`,
    );
  }
  return players[0];
}

export async function migratePlayerToDyn(
  store: MapStore,
  id: string,
  options: { finalize?: boolean } = {},
): Promise<PlayerMigrationResult> {
  const loaded = await store.load(id, { allowPlayerInStatic: true });
  const basePlayer = playerPoi(loaded.base);
  const visual = loaded.visual;
  if (visual === undefined) {
    if (basePlayer === undefined) {
      return {
        migrated: false,
        map_id: id,
        player_id: null,
        player_pos: null,
        base: null,
        dyn: null,
      };
    }
    throw new DynMigrationError(
      'DYN_MIGRATE_INVALID',
      `map ${id} has a player POI but no visual artifacts`,
    );
  }

  const manifest = visual.manifest;
  const binary = decodeVisualBinary(visual.binary);
  const visualPlayers = manifest.characters.filter((record) => record.kind === 'player');
  if (visualPlayers.length > 1) {
    throw new DynMigrationError(
      'ERR_MULTIPLE_PLAYERS',
      `visual contains ${visualPlayers.length} player records: ${visualPlayers
        .map((record) => record.id)
        .join(', ')}`,
    );
  }
  const visualPlayer = visualPlayers[0];
  if (basePlayer === undefined && visualPlayer === undefined) {
    return {
      migrated: false,
      map_id: id,
      player_id: null,
      player_pos: null,
      base: null,
      dyn: null,
    };
  }

  const playerId = basePlayer?.id ?? visualPlayer?.id ?? 'C1';
  const playerPos = (basePlayer?.pos ?? visualPlayer?.pos ?? [0, 0]) as [number, number];
  const playerSource = visualPlayer?.source;

  const atlasRaw = await store.safeFs.readFile({
    path: join(store.dirFor(id), 'visual.png'),
    mode: 'read',
    purpose: 'visual',
  });
  const oldAtlas = await loadRgba(atlasRaw, { safeFs: store.safeFs });

  const terrainEntries = manifest.atlas.entries
    .filter((entry) => entry.kind === 'terrain')
    .sort((a, b) => a.index - b.index);
  const terrainCount = manifest.atlas.terrainCount;
  if (terrainEntries.length !== terrainCount) {
    throw new DynMigrationError(
      'DYN_MIGRATE_INVALID',
      `visual terrain entries ${terrainEntries.length} do not match terrainCount ${terrainCount}`,
    );
  }

  const staticSprites: StaticCharacterSprite[] = manifest.characters
    .filter((record) => record.kind !== 'player')
    .map((record) => ({
      record: { ...record, kind: 'npc' } as StaticCharacterRecord,
      rgba: cropRgba(oldAtlas, record.rect, record.id),
    }));

  const grid = {
    tileSize: manifest.tileSize,
    origin: manifest.origin,
    cols: manifest.grid[0],
    rows: manifest.grid[1],
    canvas: manifest.canvas,
  };
  const rebuilt = buildVisualAtlas(
    { grid, entries: terrainEntries, atlas: oldAtlas },
    staticSprites,
  );
  const newManifest: VisualManifest = {
    ...manifest,
    schema: 'dsh-map/visual/3',
    atlas: {
      ...manifest.atlas,
      width: rebuilt.atlas.width,
      height: rebuilt.atlas.height,
      terrainCount,
      entries: rebuilt.entries,
    },
    binary: {
      ...manifest.binary,
      terrainCount,
      characterCount: rebuilt.characters.length,
    },
    characters: rebuilt.characters,
  };
  const visualBin = encodeVisualBinary({
    grid,
    terrain: binary.terrain,
    terrainCount,
    characters: rebuilt.characters,
  });
  const decoded = decodeVisualBinary(visualBin);
  const visualPng = await encodePng(
    rebuilt.atlas.data,
    rebuilt.atlas.width,
    rebuilt.atlas.height,
    4,
  );
  const charactersPng = await renderMapImage(
    {
      manifest: newManifest,
      atlas: rebuilt.atlas,
      terrain: decoded.terrain,
      characters: decoded.characters,
    },
    { characters: true },
  );

  // Replace visual artifacts before saving base: writeFiles re-reads visual while
  // the legacy base still contains the player POI.
  await writeVisualArtifacts(
    store,
    id,
    { manifest: newManifest, visualBin, visualPng, charactersPng },
    store.safeFs,
  );

  const next = structuredClone(loaded.base);
  next.entities.pois = (next.entities.pois ?? []).filter((poi) => poi.kind !== 'player');
  if (next.entities.pois.length === 0) delete next.entities.pois;
  const regionOverrides = await loadRegionOverrides(id, store.root, store.safeFs);
  const derived = deriveMap(
    { ...loaded, base: next },
    { ...(regionOverrides === undefined ? {} : { regionOverrides }) },
  );
  applyDerived(next, derived);

  const saved = await store.save(next, {
    walkable: loaded.walkable,
    solid: loaded.solid,
    terrain: loaded.terrain,
  });

  let playerPng: Buffer | undefined;
  if (visualPlayer !== undefined) {
    playerPng = await encodePng(
      cropRgba(oldAtlas, visualPlayer.rect, visualPlayer.id).data,
      visualPlayer.rect[2],
      visualPlayer.rect[3],
      4,
    );
  }
  const spawn = next.entities.spawns?.[0]?.pos ?? playerPos;
  const actor: DynActor = {
    id: playerId,
    kind: 'player',
    pos: [spawn[0], spawn[1]],
    state: 'current',
    conf: 1,
    version: 1,
    ...(playerPng === undefined
      ? {}
      : {
          sprite: {
            file: 'player.png',
            width: visualPlayer!.rect[2],
            height: visualPlayer!.rect[3],
            hash: sha256Bytes(playerPng),
          },
        }),
    ...(playerSource === undefined ? {} : { origin: playerSource }),
  };
  const dyn = await writeDynState(
    store,
    id,
    {
      schema: 'dsh-map/dyn/2',
      map_id: id,
      base_hash: saved.hash as HashString,
      rev: 1,
      actors: [actor],
      changes: [],
    },
    playerPng === undefined ? {} : { 'player.png': playerPng },
  );

  if (options.finalize !== false) {
    await finalizeMap(store, id);
  }

  return {
    migrated: true,
    map_id: id,
    player_id: playerId,
    player_pos: [spawn[0], spawn[1]],
    base: saved,
    dyn,
  };
}
