/**
 * Write an interpreted layout as a BASE map.
 *
 * This is the point where the interpreter stops describing a layout and starts producing an artefact
 * other tools will trust. Three decisions are encoded here, and each one is a place a careless
 * implementation would silently produce a map that looks complete:
 *
 * 1. `unknown` becomes `walkable=0` + `terrain=void`, and is flagged in provenance. D9 chose
 *    fail-closed: a cell nobody observed must not be walkable, because "no evidence" is not evidence of
 *    floor. On this capture that is 1594 cells — 39.7% of the canvas — so getting it backwards would
 *    make the map claim a walkable area it cannot prove.
 * 2. `provenance.bin` goes into `meta.files`, not next to it. That is what makes tampering detectable:
 *    a file the manifest does not mention can be rewritten without `verify` noticing.
 * 3. The summary is written to `base.ext.interpret`, including `frames_covered`. Downstream (nav, cards,
 *    the settings page) must be able to see that this map's independent verification covers 26% of its
 *    frames, without re-parsing the whole report.
 */

import { join } from 'node:path';
import type { MapStore } from '../../map/store.ts';
import { MapStoreError } from '../../map/store.ts';
import type { BaseMap } from '../../map/types.ts';
import type { InterpretOutcome } from './pipeline.ts';
import type { FrameObs } from './types.ts';
import type { VisualManifest } from '../types.ts';
import type { StaticCharacterSprite } from '../types.ts';
import { VISUAL_HEADER_SIZE, buildVisualAtlas, encodeVisualBinary } from '../visual-format.ts';
import { encodePng } from '../io.ts';
import { sha256 } from '../../map/hash.ts';
import { writeVisualArtifacts } from '../../map/visual-store.ts';
import { fuseTextures, toTerrainModel, type FusedTextures } from './emit.ts';
import { LABEL_CODE, PROVENANCE_FLAGS } from './types.ts';
import { countFlagged, decodeProvenance } from './report.ts';
import { readFile } from 'node:fs/promises';

/** A texture source that `emitBase` cannot use. */
export class EmitBaseTextureError extends Error {
  readonly code: 'EMIT_BASE_NO_TEXTURE_SOURCE' | 'EMIT_BASE_TEXTURE_TILE_MISMATCH';
  constructor(
    code: 'EMIT_BASE_NO_TEXTURE_SOURCE' | 'EMIT_BASE_TEXTURE_TILE_MISMATCH',
    message: string,
  ) {
    super(message);
    this.name = 'EmitBaseTextureError';
    this.code = code;
  }
}

/** Options for {@link emitBase}. */
export interface EmitBaseOptions {
  /** Map id. Must match `/^[a-z0-9][a-z0-9_]*$/` — the store rejects otherwise. */
  readonly id: string;
  readonly name?: string;
  readonly game?: string;
  readonly tile?: number;
  /**
   * The unique frames the layout was solved from, when the caller has them.
   *
   * Kept as an optional fallback for library callers and tests. The CLI's `--write-base` path
   * passes `textures` and never reloads the capture. Supplying neither `frames` nor `textures`
   * is an error; an explicit empty array still means "fuse nothing".
   */
  readonly frames?: readonly FrameObs[];
  /**
   * The texture layer precomputed by `interpretFrames({ textures: true })`.
   *
   * Used as-is; `frames` is ignored. It must cover `outcome.grid` and have been fused at
   * `outcome.lattice.tile` / `outcome.lattice.phase`.
   */
  readonly textures?: FusedTextures;
  /**
   * Replace an existing map that this pipeline produced (`ext.interpret` present).
   * Off by default: overwriting a candidate is still destructive and has to be said out loud.
   * This never permits overwriting a map without `ext.interpret`.
   */
  readonly allowReplace?: boolean;
}

/** What {@link emitBase} produced, for the CLI to print. */
export interface EmitBaseResult {
  readonly base: BaseMap;
  readonly visualHash: string | null;
  readonly provenancePath: string;
  readonly reportPath: string;
  readonly summary: {
    readonly cells: number;
    readonly observed: number;
    readonly lowConfidence: number;
    readonly unresolvedComponents: number;
    readonly coverageRatio: number;
    readonly framesCovered: number;
  };
}

/** The `base.ext.interpret` block other tools read. */
export interface InterpretExtension {
  readonly schema: 'dsh-map/interpret/1';
  readonly provenance: string;
  readonly report: string;
  readonly low_confidence_cells: number;
  readonly unresolved_components: number;
  readonly coverage_ratio: number;
  readonly frames_covered: number;
  readonly native_tile: number;
  readonly extent: 'limited-coverage';
}

/**
 * Write an interpreted layout as a BASE map.
 *
 * Three decisions are encoded here, and each one is a place a careless implementation would silently
 * produce a map that looks complete:
 *
 * 1. `unknown` becomes `walkable=0` + `terrain=void`, and is flagged in provenance. D9 chose
 *    fail-closed: a cell nobody observed must not be walkable, because "no evidence" is not evidence of
 *    floor.
 * 2. `provenance.bin` goes into `meta.files`, not next to it. That is what makes tampering detectable —
 *    a file the manifest does not mention can be rewritten without `verify` noticing.
 * 3. The summary is written to `base.ext.interpret`, including `frames_covered`. Downstream (nav, cards,
 *    the settings page) must be able to see that this map's independent verification covers 26% of its
 *    frames, without re-parsing the whole report.
 *
 * @param store - the map store to write through; its `safeFs` enforces the sandbox.
 * @param outcome - a complete `interpretFrames` run, including poses and artifacts.
 * @param options - map id, display name, game tag and native tile size.
 * @returns the saved base, the visual hash, the two interpret paths and the summary.
 */
/**
 * Choose the texture layer from the two possible sources.
 *
 * The order matters: a caller that already fused textures got them from the same `interpretFrames` run,
 * so they are the authoritative layer; `frames` is the compatibility fallback. Supplying neither is an
 * error rather than a silent `fuseTextures([])` — an empty atlas looks like a map whose texture stage
 * ran and found nothing, which is a different and much worse statement than "the caller made a mistake".
 *
 * @param outcome - the interpretation whose grid and poses define the texture space.
 * @param options - the caller's sources.
 * @param tile - the tile size this emit will use.
 * @param cols - grid width in cells.
 * @param rows - grid height in cells.
 * @returns the fused layer to consume.
 * @throws EmitBaseTextureError when no source was given, or the given textures were fused at another tile.
 */
function resolveFusedTextures(
  outcome: InterpretOutcome,
  options: EmitBaseOptions,
  tile: number,
  cols: number,
  rows: number,
): FusedTextures {
  if (options.textures !== undefined) {
    if (options.tile !== undefined && tile !== outcome.lattice.tile) {
      throw new EmitBaseTextureError(
        'EMIT_BASE_TEXTURE_TILE_MISMATCH',
        `textures were fused at tile ${outcome.lattice.tile}, but emitBase was asked for tile ${tile}; pass the same --tile or omit it`,
      );
    }
    return options.textures;
  }
  if (options.frames !== undefined) {
    return fuseTextures(
      options.frames,
      outcome.poses,
      { cols, rows, labels: outcome.grid.labels },
      { tile, phase: outcome.lattice.phase },
    );
  }
  throw new EmitBaseTextureError(
    'EMIT_BASE_NO_TEXTURE_SOURCE',
    'emitBase needs textures (from interpretFrames({ textures: true })) or frames; refusing to fuse an empty set',
  );
}

export async function emitBase(
  store: MapStore,
  outcome: InterpretOutcome,
  options: EmitBaseOptions,
): Promise<EmitBaseResult> {
  await assertStoreAccepts(store, options);

  const tile = Math.max(1, Math.trunc(options.tile ?? outcome.lattice.tile));
  const { width: cols, height: rows } = outcome.grid;
  const cells = cols * rows;

  const walkable = new Uint8Array(cells);
  const terrain = new Uint8Array(cells);
  for (let i = 0; i < cells; i++) {
    const label = outcome.grid.labels[i];
    // D9: only floor is walkable. Wall and unknown both block, because "unknown" must not be
    // traversable on a map that cannot prove it safe.
    walkable[i] = label === LABEL_CODE.floor ? 1 : 0;
    // Terrain codes are the BASE contract, not the interpret enum: void=0, floor=1, wall=2.
    // `unknown` has no BASE code, so it is written as void. Provenance carries the distinction;
    // terrain carries the safety decision.
    terrain[i] = label === LABEL_CODE.floor ? 1 : label === LABEL_CODE.wall ? 2 : 0;
  }

  const report = outcome.report;
  // The low-confidence count is decoded from `provenance.bin`, not taken from memory. The number that
  // gates a freeze has to be the number actually stored in the file; a count derived from in-memory
  // evidence could disagree with the bytes on disk and the gate would be measuring the wrong thing.
  const storedProvenance = decodeProvenance(outcome.artifacts.provenance);
  const summary = {
    cells,
    observed: report.extent.observed_cells,
    lowConfidence: countFlagged(storedProvenance.records, PROVENANCE_FLAGS.low_conf),
    unresolvedComponents: outcome.unresolved.length,
    coverageRatio: report.extent.covered_ratio,
    framesCovered: report.world.frames_covered,
  };

  // Resolve the texture source before any write. Doing it at the old fuse point (after `store.save`)
  // would leave a map on disk with `base.json` and chunks but no visual layer when the caller forgot to
  // pass a source, which looks like a successful emit until someone opens it.
  const fused = resolveFusedTextures(outcome, options, tile, cols, rows);

  const base: BaseMap = {
    schema: 'dsh-map/1',
    id: options.id,
    game: options.game ?? 'image_interpret',
    name: options.name ?? options.id,
    version: 1,
    hash: '',
    profile: {
      perspective: 'top_down',
      movement: 'grid4',
      gravity: false,
      abilities: [],
      interaction: 'proximity',
      view: 'top_down',
      canonical: 'grid2d',
    },
    chunk: { size: [64, 64], count: [Math.ceil(cols / 64), Math.ceil(rows / 64)] },
    coord: {
      type: 'grid2d',
      unit: 'tile',
      size: [cols, rows],
      origin: [0, 0],
      // Native-pixel extent of the canvas: the interpreter's cell grid times the native tile size.
      screen: [cols * tile, rows * tile],
      // An interpreted map's coordinates *are* its grid: the interpreter already resolved every cell
      // against native pixels, so the projection from canvas to tiles is the identity. A real
      // calibration matrix is still required by the schema for visual maps, and this one says exactly
      // that — scale 1, no skew, no offset.
      calibration: { type: 'affine2d', matrix: [1, 0, 0, 0, 1, 0], rmse: 0, method: 'manual' },
    },
    layers: {
      walkable: { format: 'bitboard', path: 'chunks', stride: 8, chunked: true },
      terrain: { format: 'rle', path: 'chunks', chunked: true },
    },
    entities: { spawns: [], pois: [] },
    rules: {
      fog: false,
      team_size: 1,
      build_grid: 1,
      movement: 'grid4',
      corner_cutting: false,
      gravity: false,
      abilities: [],
      interaction: 'proximity',
    },
    meta: {
      status: 'draft',
      source: 'vision',
      confidence: 0.5,
      verified_at: new Date().toISOString(),
      author: 'dsh-map/interpret',
      freeze_hash: null,
      completed_at: null,
      completed_by: null,
      hash_profile: 'dsh-map/hash/2',
    },
    ext: {
      interpret: {
        schema: 'dsh-map/interpret/1',
        provenance: 'interpret/provenance.bin',
        report: 'interpret.json',
        low_confidence_cells: summary.lowConfidence,
        unresolved_components: summary.unresolvedComponents,
        coverage_ratio: summary.coverageRatio,
        frames_covered: summary.framesCovered,
        native_tile: tile,
        extent: 'limited-coverage',
      } satisfies InterpretExtension,
    },
  };

  const saved = await store.save(base, { walkable, terrain });

  // The visual layer is written after the base so the store has already created the directory. This
  // mirrors `build.ts`: the same three artefacts, through the same writer, so `visual.bin` stays
  // readable by the code that already ships.
  const gridSpec = {
    tileSize: tile,
    origin: [0, 0] as [number, number],
    cols,
    rows,
    canvas: [cols * tile, rows * tile] as [number, number],
  };
  const terrainModel = toTerrainModel(fused, gridSpec);
  const sprites: readonly StaticCharacterSprite[] = [];
  const visual = buildVisualAtlas(terrainModel, sprites);
  const visualBin = encodeVisualBinary({
    grid: gridSpec,
    terrain: terrainModel.tiles,
    terrainCount: terrainModel.entries.length,
    characters: visual.characters,
  });
  const visualPng = await encodePng(visual.atlas.data, visual.atlas.width, visual.atlas.height, 4);
  const charactersPng = await encodePng(Buffer.alloc(4), 1, 1, 4);
  const visualManifest: VisualManifest = {
    schema: 'dsh-map/visual/3',
    canvas: gridSpec.canvas,
    tileSize: tile,
    origin: [0, 0],
    grid: [cols, rows],
    screen: [cols * tile, rows * tile],
    calibration: { type: 'none', matrix: [], rmse: 0, method: 'manual' },
    rawTextures: terrainModel.rawTiles,
    uniqueTextures: terrainModel.uniqueTiles,
    mergedTextures: terrainModel.mergedTiles,
    dedupAuditPairs: terrainModel.dedupAuditPairs,
    atlas: {
      file: 'visual.png',
      width: visual.atlas.width,
      height: visual.atlas.height,
      terrainCount: terrainModel.entries.length,
      entries: visual.entries,
    },
    binary: {
      file: 'visual.bin',
      terrainOffset: VISUAL_HEADER_SIZE,
      characterOffset: VISUAL_HEADER_SIZE + terrainModel.tiles.length * 2,
      characterCount: visual.characters.length,
      terrainCount: terrainModel.entries.length,
    },
    coverage: {
      canvas: terrainModel.coverage,
      content: terrainModel.contentCoverage,
      walkable:
        cells === 0 ? 0 : walkable.reduce((sum, value) => sum + (value === 1 ? 1 : 0), 0) / cells,
    },
    characters: visual.characters,
    renders: { withCharacters: 'map.characters.png' },
    source: { kind: 'screenshots', images: [] },
    timings: {},
    warnings: [],
  };
  await writeVisualArtifacts(store, options.id, {
    manifest: visualManifest,
    visualBin,
    visualPng,
    charactersPng,
  });

  // Interpret artefacts, then register them in the manifest.
  //
  // `save` only records the files it writes itself, so these two must be added after the fact. The
  // manifest is rewritten with both entries and its `files_hash` recomputed by the store, which is what
  // makes a tampered provenance a `FILES_HASH_MISMATCH` rather than an unnoticed edit.
  const dir = store.dirFor(options.id);
  await store.safeFs.writeFileAtomic(
    { path: join(dir, 'interpret', 'provenance.bin'), mode: 'write', purpose: 'map' },
    outcome.artifacts.provenance,
  );
  const reportText = outcome.artifacts.json;
  await store.safeFs.writeFileAtomic(
    { path: join(dir, 'interpret', 'interpret.json'), mode: 'write', purpose: 'map' },
    Buffer.from(reportText, 'utf8'),
  );
  await registerInterpretFiles(store, options.id, {
    'interpret/provenance.bin': outcome.artifacts.provenance,
    'interpret/interpret.json': Buffer.from(reportText, 'utf8'),
  });

  const reloaded = await store.load(options.id);
  return {
    base: reloaded.base,
    visualHash: reloaded.base.meta.visual_hash ?? null,
    provenancePath: 'interpret/provenance.bin',
    reportPath: 'interpret.json',
    summary,
  };
}

/**
 * Refuse a write this pipeline has no business making.
 *
 * Independent of the CLI's path check on purpose: the CLI asks "is this inside the repository's maps/",
 * this asks "does this store already hold a map somebody hand-built". Under B1 the repository store is
 * never a legal target, so a store holding even one map without `ext.interpret` is refused outright —
 * true of the repository's `maps/` (12 such maps) and false of the `mkdtemp` roots the tests use.
 * Nothing here reads the clock, the cwd, or the module URL, so it survives bundling into `lib/`.
 *
 * Deliberately no id-prefix check: that judgement belongs to the CLI. Duplicating it here would let a
 * mutation of the CLI check be silently absorbed by this one, and the three layers would collapse into
 * two without any test turning red.
 *
 * @param store - the store the caller intends to write into.
 * @param options - the map id and whether replacement was explicitly allowed.
 * @throws MapStoreError when the target or the store is not this pipeline's to write.
 */
async function assertStoreAccepts(store: MapStore, options: EmitBaseOptions): Promise<void> {
  /** `ext` of an existing map, or `null` when the map (or its base.json) is absent. */
  async function extOf(id: string): Promise<{ interpret?: unknown } | null> {
    const raw = await store.safeFs.tryReadFile({
      path: join(store.dirFor(id), 'base.json'),
      mode: 'read',
      purpose: 'map',
    });
    if (raw === undefined) return null;
    try {
      return (JSON.parse(raw.toString('utf8')) as { ext?: { interpret?: unknown } }).ext ?? {};
    } catch {
      return {}; // unparseable base.json is a map this pipeline did not write
    }
  }

  // 1. The target itself. A map without `ext.interpret` is never replaceable, flags or not.
  if (await store.exists(options.id)) {
    const ext = await extOf(options.id);
    if (ext?.interpret === undefined) {
      throw new MapStoreError(
        'INTERPRET_TARGET_NOT_INTERPRET',
        `map ${options.id} already exists in ${store.root} and was not produced by this pipeline ` +
          `(no ext.interpret); refusing to overwrite it, --replace does not apply`,
      );
    }
    if (options.allowReplace !== true) {
      throw new MapStoreError(
        'INTERPRET_TARGET_EXISTS',
        `map ${options.id} already exists in ${store.root}; refusing to replace it by default ` +
          `(Next: move ${join(store.root, options.id)} out of the store first, or pass --replace)`,
      );
    }
  }

  // 2. Everything else. The target is skipped because step 1 already judged it.
  //
  // `readdir` throws ENOENT for a store that does not exist yet; that is an empty store, not an error.
  // Dot-directories are skipped so a future `.trash` or `.staging` does not make a fresh store look
  // foreign.
  const foreign: string[] = [];
  let entries: Array<{ name: string; isDirectory(): boolean }> = [];
  try {
    entries = await store.safeFs.readdir({ path: store.root, mode: 'list', purpose: 'map' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === options.id || entry.name.startsWith('.')) continue;
    const ext = await extOf(entry.name);
    if (ext !== null && ext.interpret === undefined) foreign.push(entry.name);
  }
  if (foreign.length > 0) {
    throw new MapStoreError(
      'INTERPRET_STORE_FOREIGN',
      `store ${store.root} holds maps this pipeline did not write ` +
        `(${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ', …' : ''}); refusing to write into a ` +
        `store containing hand-built maps (2026-11-23 incident). Next: pass a scratch --maps-root`,
    );
  }
}

/** Count cells with at least one observation, for reports that predate `extent.covered_cells`. */
function countObserved(outcome: InterpretOutcome): number {
  let observed = 0;
  for (const record of outcome.evidence) if (record.obs > 0) observed += 1;
  return observed;
}

/**
 * Add interpret files to the map manifest and recompute its file digest.
 *
 * Written as a small local helper rather than a store method because it is specific to the interpret
 * layout: `meta.files` is the map's list of files whose contents `verify` checks, and a file that is
 * absent from it can be edited without detection. The store's own `refreshManifestHashes` then rebuilds
 * `hashes.files` from the manifest, so the two cannot drift apart.
 */
async function registerInterpretFiles(
  store: MapStore,
  id: string,
  entries: Readonly<Record<string, Buffer>>,
): Promise<void> {
  const dir = store.dirFor(id);
  const metaPath = join(dir, 'meta.json');
  const raw = await store.safeFs.tryReadFile({ path: metaPath, mode: 'read', purpose: 'map' });
  if (raw === undefined) throw new Error(`map ${id} has no meta.json after save`);
  const manifest = JSON.parse(raw.toString('utf8')) as { files?: Record<string, string> };
  manifest.files = { ...(manifest.files ?? {}) };
  for (const [relative, data] of Object.entries(entries)) {
    manifest.files[relative] = sha256(data);
  }
  await store.safeFs.writeFileAtomic(
    { path: metaPath, mode: 'write', purpose: 'map' },
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await store.refreshManifestHashes(id);
}

void readFile;
