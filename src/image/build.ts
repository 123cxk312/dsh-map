import { performance } from 'node:perf_hooks';
import { basename } from 'node:path';
import { attachBinaryLayers, createBase } from '../import/common.ts';
import { ensureEntityAudit } from '../map/audit.ts';
import { affineCalibration, unproject } from '../map/coord.ts';
import { finalizeMap } from '../map/deliverables.ts';
import { applyDerived, deriveMap, loadRegionOverrides } from '../map/derive.ts';
import { defaultProfile } from '../map/profile.ts';
import { contentHash, HASH_PROFILE } from '../map/hash.ts';
import { MapStore } from '../map/store.ts';
import { writeDynState } from '../map/dyn-store.ts';
import type { BaseMap, CoordSpec, Pos } from '../map/types.ts';
import { createDefaultSafeFs, DEFAULT_SECURITY_LIMITS } from '../security/index.ts';
import type { AccessContext } from '../security/index.ts';
import { sha256Bytes, type DynActor, type DynState, type HashString } from '../core/hash/index.ts';
import { detectCharacters } from './characters.ts';
import { ImageError, type ImageErrorCode } from './errors.ts';
import { listImages, loadRgb, toGray } from './io.ts';
import { renderMapImage } from './render.ts';
import { contentBounds, cropStitch, detectGrid, stitchScreenshots } from './stitch.ts';
import { buildTerrainModel } from './tile-model.ts';
import type {
  BuildImageOptions,
  BuildImageResult,
  CharacterRecord,
  CharacterSeed,
  GridSpec,
  StitchResult,
  VisualManifest,
} from './types.ts';
import {
  VISUAL_HEADER_SIZE,
  buildVisualAtlas,
  decodeVisualBinary,
  encodeVisualBinary,
} from './visual-format.ts';
import { writeVisualArtifacts, updateVisualManifest } from '../map/visual-store.ts';
import { encodePng } from './io.ts';

export class ImageBuildError extends ImageError {
  constructor(code: ImageErrorCode, message: string) {
    super(code, message);
    this.name = 'ImageBuildError';
  }
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseCharacterPart(part: string, index: number): CharacterSeed {
  const fields = part.split(':');
  if (fields.length !== 3 && fields.length !== 4) {
    throw new ImageError(
      'IMAGE_INVALID_CHARACTERS',
      `character ${index + 1} must use id:kind:x,y or id:kind:tile|screen:x,y`,
    );
  }
  const [id, kind] = fields;
  if (!/^[A-Z][A-Z0-9_]*$/.test(id!)) {
    throw new ImageError('IMAGE_INVALID_CHARACTERS', `invalid character id: ${id}`);
  }
  if (kind !== 'player' && kind !== 'npc') {
    throw new ImageError('IMAGE_INVALID_CHARACTERS', `invalid character kind: ${kind}`);
  }
  let coords: 'tile' | 'screen' = 'tile';
  let point: string;
  if (fields.length === 3) {
    point = fields[2]!;
  } else {
    const mode = fields[2]!;
    if (mode !== 'tile' && mode !== 'screen') {
      throw new ImageError(
        'IMAGE_INVALID_CHARACTERS',
        `character ${index + 1} coord mode must be tile or screen`,
      );
    }
    coords = mode;
    point = fields[3]!;
  }
  const match = /^(-?\d+),(-?\d+)$/.exec(point);
  if (!match) {
    throw new ImageError('IMAGE_INVALID_CHARACTERS', `invalid character position: ${point}`);
  }
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (coords === 'screen' && (x < 0 || y < 0)) {
    throw new ImageError(
      'IMAGE_INVALID_CHARACTERS',
      `invalid screen character position: ${point}`,
    );
  }
  return {
    id: id!,
    kind,
    pos: [x, y],
    coords,
    ...(coords === 'screen' ? { pixel: [x, y] as Pos } : {}),
  };
}

export function parseCharacterSeeds(spec: string | undefined): CharacterSeed[] | undefined {
  if (spec === undefined || spec.trim().length === 0) return undefined;
  return spec
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map(parseCharacterPart);
}

export function normalizeCharacterSeeds(
  seeds: CharacterSeed[] | undefined,
  coord: CoordSpec,
): CharacterSeed[] | undefined {
  if (seeds === undefined) return undefined;
  return seeds.map((seed) => {
    if (seed.coords !== 'screen') return { ...seed, coords: 'tile' };
    const pixel = seed.pixel ?? seed.pos;
    const tile = unproject(coord, pixel);
    return {
      ...seed,
      coords: 'screen',
      pixel,
      pos: [Math.floor(tile[0]), Math.floor(tile[1])],
    };
  });
}

function characterId(record: CharacterRecord): string {
  return record.id;
}

function terrainTileAt(
  tiles: Uint16Array,
  cols: number,
  rows: number,
  x: number,
  y: number,
): number | undefined {
  if (x < 0 || y < 0 || x >= cols || y >= rows) return undefined;
  return tiles[y * cols + x];
}

function nearestWalkable(
  walkable: Uint8Array,
  cols: number,
  rows: number,
  desired: Pos,
  fallback: Pos,
): Pos {
  const candidates = [desired, fallback];
  for (const [x, y] of candidates) {
    if (x >= 0 && y >= 0 && x < cols && y < rows && walkable[y * cols + x] === 1) return [x, y];
  }
  let best: Pos = [0, 0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (walkable[y * cols + x] !== 1) continue;
      const dx = x - desired[0];
      const dy = y - desired[1];
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = [x, y];
      }
    }
  }
  return best;
}

function frameSpawn(
  stitch: StitchResult,
  grid: { tileSize: number; origin: [number, number] },
): Pos | undefined {
  if (stitch.frames.length === 0 || stitch.placements.length === 0) return undefined;
  const placement = stitch.placements[0];
  if (!placement) return undefined;
  const frame = stitch.frames[placement.index];
  if (!frame) return undefined;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  for (const item of stitch.placements) {
    minX = Math.min(minX, item.x);
    minY = Math.min(minY, item.y);
  }
  const worldX = placement.x - minX + frame.width / 2;
  const worldY = placement.y - minY + frame.height / 2;
  return [
    Math.floor((worldX - grid.origin[0]) / grid.tileSize),
    Math.floor((worldY - grid.origin[1]) / grid.tileSize),
  ];
}

/**
 * Dedup settings for one `--dedup` percentage.
 *
 * Extracted because the mapping *is* the contract: `--dedup 100` means "merge only
 * identical textures", which is true only if the histogram shortcut is off. A test
 * that goes through `buildImageMap` would need an image containing two
 * near-identical textures to observe this, so the mapping is checked directly.
 *
 * @param percent - 0 disables dedup; 50–100 is a perceptual threshold.
 * @returns `false` when disabled, otherwise the dedup options.
 */
export function dedupOptionsFor(
  percent: number,
): false | { ssimThreshold: number; allowBonus: boolean } {
  if (percent <= 0) return false;
  return {
    ssimThreshold: Math.min(1, percent / 100),
    // An explicit threshold must mean it: the histogram shortcut merges at SSIM
    // 0.8, so `--dedup 100` would otherwise merge textures that are merely
    // similar and never merely identical.
    allowBonus: percent < 100,
  };
}

export async function buildImageMap(options: BuildImageOptions): Promise<BuildImageResult> {
  const timings: Record<string, number> = {};
  const warnings: string[] = [];
  const totalStart = performance.now();
  const outDir = options.outDir ?? 'maps';
  const safeFs = options.safeFs ?? createDefaultSafeFs(outDir);
  const context: AccessContext | undefined =
    options.context ?? (options.signal === undefined ? undefined : { signal: options.signal });
  const maxImagePixels = options.maxImagePixels ?? DEFAULT_SECURITY_LIMITS.maxImagePixels;
  const store = new MapStore(outDir, {
    safeFs,
    ...(context === undefined ? {} : { context }),
  });
  if (
    options.sourceScale !== undefined &&
    (!Number.isFinite(options.sourceScale) || options.sourceScale <= 0)
  ) {
    throw new ImageBuildError('IMAGE_INVALID_ARGUMENT', 'sourceScale must be a positive number');
  }
  const dedupPercent = options.dedupPercent ?? 95;
  if (
    !Number.isFinite(dedupPercent) ||
    dedupPercent < 0 ||
    dedupPercent > 100 ||
    (dedupPercent > 0 && dedupPercent < 50)
  ) {
    throw new ImageBuildError(
      'IMAGE_INVALID_ARGUMENT',
      'dedupPercent must be 0 or between 50 and 100',
    );
  }

  let stitch: StitchResult;
  let sourceImages: string[] = [];
  let sourceKind: 'screenshots' | 'stitched';
  if (options.stitchedPath !== undefined && options.stitchedPath.length > 0) {
    const started = performance.now();
    const rgb = await loadRgb(options.stitchedPath, {
      safeFs,
      ...(context === undefined ? {} : { context }),
      maxPixels: maxImagePixels,
    });
    // Mirrors stitchFromImage(): a single pre-stitched image is fully filled with no frames/placements.
    stitch = {
      width: rgb.width,
      height: rgb.height,
      rgb: rgb.data,
      filled: new Uint8Array(rgb.width * rgb.height).fill(1),
      frames: [],
      placements: [],
      coverage: 1,
      timings: { load: roundMs(performance.now() - started) },
    };
    timings.load = roundMs(performance.now() - started);
    sourceImages = [options.stitchedPath];
    sourceKind = 'stitched';
  } else {
    if (options.images !== undefined && options.images.length > 0) {
      sourceImages = options.images;
    } else if (options.inputDir !== undefined && options.inputDir.length > 0) {
      sourceImages = await listImages(options.inputDir, options.pattern ?? '*.png', {
        safeFs,
        ...(context === undefined ? {} : { context }),
      });
    }
    if (sourceImages.length === 0) {
      throw new ImageBuildError(
        'IMAGE_NO_INPUT',
        'no screenshots matched; provide --input/--pattern or --stitched',
      );
    }
    const resolvedImages: string[] = [];
    for (const path of sourceImages) {
      const resolved = await safeFs.resolve({
        path,
        mode: 'read',
        purpose: 'input',
        ...(context === undefined ? {} : { context }),
      });
      resolvedImages.push(resolved.realPath);
    }
    stitch = await stitchScreenshots(resolvedImages, {
      ...(options.maxShift === undefined ? {} : { maxShift: options.maxShift }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      safeFs,
      ...(context === undefined ? {} : { context }),
      maxPixels: maxImagePixels,
    });
    sourceKind = 'screenshots';
    Object.assign(timings, stitch.timings);
  }

  if (
    sourceKind === 'stitched' &&
    options.characters !== false &&
    (options.characterSeeds === undefined || options.characterSeeds.length === 0)
  ) {
    throw new ImageBuildError(
      'IMAGE_CHARACTERS_REQUIRED',
      'stitched input requires --characters (or --no-characters) so characters are not baked into terrain',
    );
  }

  const cropStart = performance.now();
  const bounds =
    options.cropToContent === false
      ? null
      : contentBounds(stitch, { threshold: 24, minPixels: 2 });
  const detectionStitch = bounds === null ? stitch : cropStitch(stitch, bounds);
  timings.crop = roundMs(performance.now() - cropStart);

  const gridStart = performance.now();
  const detected = detectGrid(
    {
      width: detectionStitch.width,
      height: detectionStitch.height,
      gray: toGray({
        width: detectionStitch.width,
        height: detectionStitch.height,
        data: detectionStitch.rgb,
      }),
    },
    options.tileSize ?? 'auto',
  );
  const tileSize = detected.tileSize;
  const cols = Math.floor((detectionStitch.width - detected.origin[0]) / tileSize);
  const rows = Math.floor((detectionStitch.height - detected.origin[1]) / tileSize);
  if (cols <= 0 || rows <= 0) {
    throw new ImageBuildError('IMAGE_EMPTY_GRID', `detected an empty grid ${cols}x${rows}`);
  }
  const cropX = (bounds?.x ?? 0) + detected.origin[0];
  const cropY = (bounds?.y ?? 0) + detected.origin[1];
  const cropWidth = cols * tileSize;
  const cropHeight = rows * tileSize;
  const workingStitch =
    cropX === 0 &&
    cropY === 0 &&
    cropWidth === stitch.width &&
    cropHeight === stitch.height
      ? stitch
      : cropStitch(stitch, { x: cropX, y: cropY, width: cropWidth, height: cropHeight });
  const grid: GridSpec = {
    tileSize,
    origin: [0, 0],
    cols,
    rows,
    canvas: [cropWidth, cropHeight],
  };
  timings.grid = roundMs(performance.now() - gridStart);
  if (grid.cols === 0 || grid.rows === 0) {
    throw new ImageBuildError('IMAGE_EMPTY_GRID', `detected an empty grid ${grid.cols}x${grid.rows}`);
  }

  const calibration = affineCalibration(tileSize, tileSize, [cropX, cropY]);
  const coord: CoordSpec = {
    type: 'grid2d',
    unit: 'tile',
    size: [grid.cols, grid.rows],
    origin: [0, 0],
    screen: [stitch.width, stitch.height],
    calibration,
  };
  const characterSeeds = normalizeCharacterSeeds(options.characterSeeds, coord);
  const seedPlayer = characterSeeds?.find((seed) => seed.kind === 'player');
  const guessedSpawn = options.spawn ?? seedPlayer?.pos ?? frameSpawn(workingStitch, grid) ?? [0, 0];
  const charactersStart = performance.now();
  const characters =
    options.characters === false
      ? { sprites: [], player: null, maskCells: new Set<string>(), warnings: ['characters disabled'] }
      : await detectCharacters(workingStitch, grid, {
          spawn: guessedSpawn,
          ...(characterSeeds === undefined ? {} : { seeds: characterSeeds }),
          ...(sourceImages[0] === undefined ? {} : { sourcePath: sourceImages[0] }),
        });
  timings.characters = roundMs(performance.now() - charactersStart);
  warnings.push(...characters.warnings);

  const terrainStart = performance.now();
  const terrain = await buildTerrainModel(workingStitch, grid, {
    maskCells: characters.maskCells,
    dedup: dedupOptionsFor(dedupPercent),
  });
  timings.terrain = roundMs(performance.now() - terrainStart);
  if (terrain.dedupAuditPairs > 0) {
    warnings.push(
      `${terrain.dedupAuditPairs} texture pairs still exceed the dedup similarity threshold`,
    );
  }

  const visualStart = performance.now();
  const visual = buildVisualAtlas(terrain, characters.sprites);
  const visualBin = encodeVisualBinary({
    grid,
    terrain: terrain.tiles,
    terrainCount: terrain.entries.length,
    characters: visual.characters,
  });
  const decoded = decodeVisualBinary(visualBin);
  const visualManifest: VisualManifest = {
    schema: 'dsh-map/visual/3',
    canvas: grid.canvas,
    tileSize: grid.tileSize,
    origin: grid.origin,
    grid: [grid.cols, grid.rows],
    screen: [stitch.width, stitch.height],
    calibration,
    sourceBounds: [cropX, cropY, cropWidth, cropHeight],
    ...(bounds === null
      ? {}
      : { contentBounds: [bounds.x, bounds.y, bounds.width, bounds.height] as [number, number, number, number] }),
    rawTextures: terrain.rawTiles,
    uniqueTextures: terrain.uniqueTiles,
    mergedTextures: terrain.mergedTiles,
    dedupAuditPairs: terrain.dedupAuditPairs,
    atlas: {
      file: 'visual.png',
      width: visual.atlas.width,
      height: visual.atlas.height,
      terrainCount: terrain.entries.length,
      entries: visual.entries,
    },
    binary: {
      file: 'visual.bin',
      terrainOffset: VISUAL_HEADER_SIZE,
      characterOffset: VISUAL_HEADER_SIZE + terrain.tiles.length * 2,
      characterCount: visual.characters.length,
      terrainCount: terrain.entries.length,
    },
    coverage: {
      canvas: terrain.coverage,
      content: terrain.contentCoverage,
      walkable:
        terrain.rawTiles === 0
          ? 0
          : terrain.walkable.reduce((sum, value) => sum + (value === 1 ? 1 : 0), 0) /
            terrain.rawTiles,
    },
    characters: visual.characters,
    renders: { withCharacters: 'map.characters.png' },
    source: {
      kind: sourceKind,
      images: sourceImages.map((path) => basename(path)),
      ...(options.stitchedPath === undefined ? {} : { stitched: basename(options.stitchedPath) }),
      ...(options.sourceScale === undefined
        ? {}
        : {
            pixelScale: options.sourceScale,
            nativeTileSize: grid.tileSize / options.sourceScale,
          }),
    },
    timings,
    warnings,
  };
  const visualPng = await encodePng(visual.atlas.data, visual.atlas.width, visual.atlas.height, 4);
  timings.visual = roundMs(performance.now() - visualStart);

  const spawn = nearestWalkable(
    terrain.walkable,
    grid.cols,
    grid.rows,
    guessedSpawn as Pos,
    [Math.floor(grid.cols / 2), Math.floor(grid.rows / 2)],
  );
  const walkableCharacters = visual.characters.filter(
    (record) => terrainTileAt(terrain.tiles, grid.cols, grid.rows, record.pos[0], record.pos[1]) !== undefined,
  );
  const pois: BaseMap['entities']['pois'] = [];
  for (const record of walkableCharacters) {
    const [x, y] = record.pos;
    if (x < 0 || y < 0 || x >= grid.cols || y >= grid.rows) continue;
    if (terrain.walkable[y * grid.cols + x] !== 1) {
      warnings.push(`${characterId(record)} is on a non-walkable tile and was stored only in visual data`);
      continue;
    }
    pois.push({
      id: record.id,
      pos: [x, y],
      kind: 'npc',
      name: record.id,
    });
  }

  const profile = { ...defaultProfile('grid2d'), movement: 'grid4' as const };
  const base = createBase(grid.cols, grid.rows, {
    id: options.id,
    name: options.name ?? options.id,
    game: options.game ?? 'unknown_2d_game',
    profile,
    source: 'vision',
    confidence: 0.85,
  });
  base.coord.screen = [stitch.width, stitch.height];
  base.coord.calibration = calibration;
  attachBinaryLayers(base, { walkable: terrain.walkable, terrain: terrain.kinds });
  if (base.layers.terrain) {
    base.layers.terrain.legend = ['void', 'floor', 'wall'];
  }
  base.entities = {
    spawns: [{ id: 'S1', pos: spawn }],
    ...(pois.length > 0 ? { pois } : {}),
    portals: [],
  };
  ensureEntityAudit(base, {
    source: 'vision',
    confidence: 0.85,
    version: 1,
    evidence: 'image-build',
  });
  const regionOverrides = await loadRegionOverrides(options.id, outDir, safeFs);
  const derived = deriveMap(
    { base, walkable: terrain.walkable, terrain: Uint8Array.from(terrain.kinds) },
    { ...(regionOverrides === undefined ? {} : { regionOverrides }) },
  );
  applyDerived(base, derived);
  base.ext = {
    game: {
      name: options.gameName ?? options.game ?? 'Unknown 2D game',
      source: sourceKind,
    },
    visual: {
      manifest: 'visual.json',
      binary: 'visual.bin',
      atlas: 'visual.png',
      renders: { withCharacters: 'map.characters.png' },
    },
  };

  const renderStart = performance.now();
  const charactersPng = await renderMapImage(
    {
      manifest: visualManifest,
      atlas: visual.atlas,
      terrain: decoded.terrain,
      characters: decoded.characters,
    },
    { characters: true },
  );
  timings.render = roundMs(performance.now() - renderStart);

  const saved = options.dryRun === true
    ? // Same hash the store would compute, without touching the directory. A
      // plan that writes its own candidate map cannot be undone by declining the
      // plan, and a second attempt would then collide with the leftovers.
      {
        ...base,
        hash: contentHash(
          base,
          {
            walkable: terrain.walkable,
            terrain: Uint8Array.from(terrain.kinds),
          },
          { profile: HASH_PROFILE },
        ),
      }
    : await store.save(base, {
        walkable: terrain.walkable,
        terrain: Uint8Array.from(terrain.kinds),
      });
  let dyn: DynState | undefined;
  if (characters.player !== null && options.dryRun !== true) {
    const dynStart = performance.now();
    const playerPng = await encodePng(
      characters.player.rgba.data,
      characters.player.rgba.width,
      characters.player.rgba.height,
      4,
    );
    const actor: DynActor = {
      id: characters.player.record.id,
      kind: 'player',
      pos: [spawn[0], spawn[1]],
      state: 'current',
      conf: 1,
      version: 1,
      sprite: {
        file: 'player.png',
        width: characters.player.rgba.width,
        height: characters.player.rgba.height,
        hash: sha256Bytes(playerPng),
      },
      ...(characters.player.record.source === undefined
        ? {}
        : { origin: characters.player.record.source }),
    };
    dyn = await writeDynState(
      store,
      saved.id,
      {
        schema: 'dsh-map/dyn/2',
        map_id: saved.id,
        base_hash: saved.hash as HashString,
        rev: 1,
        actors: [actor],
        changes: [],
      },
      { 'player.png': playerPng },
    );
    timings.dyn = roundMs(performance.now() - dynStart);
  }
  visualManifest.timings = timings;
  visualManifest.warnings = warnings;
  const writeStart = performance.now();
  if (options.dryRun !== true) {
    await writeVisualArtifacts(
      store,
      saved.id,
      {
        manifest: visualManifest,
        visualBin,
        visualPng,
        charactersPng,
      },
      safeFs,
    );
  }
  timings.write = roundMs(performance.now() - writeStart);
  const finalizeStart = performance.now();
  if (options.dryRun !== true) {
    await finalizeMap(store, saved.id);
  }
  timings.finalize = roundMs(performance.now() - finalizeStart);
  timings.total = roundMs(performance.now() - totalStart);
  visualManifest.timings = timings;
  if (options.dryRun !== true) {
    await updateVisualManifest(store, saved.id, visualManifest, safeFs);
  }

  return {
    base: saved,
    walkable: terrain.walkable,
    manifest: visualManifest,
    visualBin,
    visualPng,
    charactersPng,
    ...(dyn === undefined ? {} : { dyn }),
    timings,
    warnings,
    persisted: options.dryRun !== true,
    hash_scope: 'fresh-map-only',
  };
}
