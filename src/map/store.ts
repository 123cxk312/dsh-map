import { join, resolve } from 'node:path';
import { createDefaultSafeFs, DEFAULT_SECURITY_LIMITS, FsDeniedError } from '../security/index.ts';
import type { AccessContext, FsErrorCode, SafeFs } from '../security/index.ts';
import { isAuditPath } from '../security/types.ts';
import { ensureEntityAudit } from './audit.ts';
import { bitboardStride, decodeWalkable, encodeWalkable } from './bitboard.ts';
import {
  contentHash,
  filesHash,
  freezeHash,
  hashProfileOf,
  HASH_PROFILE,
  sha256,
} from './hash.ts';
import { decodeRle, encodeRle } from './rle.ts';
import { validateSchema } from './schema.ts';
import { assertNoPlayerInBase } from './static-boundary.ts';
import { errorsOnly, formatIssues, ladderViolation, validateBase } from './validate.ts';
import { layersOf } from './layers.ts';
import { validationCodeHash } from './validation-code.ts';
import { visualHashFromBuffers } from './visual-hash.ts';
import type { VisualManifest } from '../image/types.ts';
import type { BaseMap, BinaryLayers, Issue, LoadedMap, MapSummary } from './types.ts';

const MAP_ID = /^[a-z0-9][a-z0-9_]*$/;
const LAYER_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CRITICAL_FILES = new Set(['base.json', 'visual.json', 'visual.bin', 'vision.json']);

export interface StoreValidationOptions {
  allowLegacySchema?: boolean;
  verifyFiles?: 'none' | 'critical' | 'all';
  /** Migration-only: load a legacy map that still has a player in base/visual. */
  allowPlayerInStatic?: boolean;
}

export interface MapStoreOptions {
  readonly safeFs?: SafeFs;
  readonly context?: AccessContext;
}

export interface MapListResult {
  readonly maps: MapSummary[];
  readonly degraded: boolean;
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

export interface FileIssue {
  path: string;
  code: 'FILE_MISSING' | 'FILES_HASH_MISMATCH' | 'MAP_INVALID';
  expected?: string;
  actual?: string;
}

export interface VerifyReport {
  ok: boolean;
  map_id: string;
  hash_profile: string;
  hashes: {
    content: string;
    visual: string | null;
    files: string | null;
    freeze: string | null;
  };
  issues: FileIssue[];
  files_checked: number;
  /** Whether the last `validation.json` still describes this map. */
  validation: ValidationState;
}

/**
 * State of a map's validation report, reported independently of file integrity.
 *
 * `stale` is not a file problem: the map's bytes can be perfect while the quality
 * report measured a different content hash or a different checker. Keeping it out of
 * `issues` is what lets `verify --all` stay green on healthy maps while still saying
 * the report needs refreshing.
 */
export interface ValidationState {
  readonly status: 'missing' | 'ok' | 'stale';
  /** `code_hash` the report recorded, when it has one. */
  readonly code_hash: string | null;
  /** Whether the report's content hash matches the map. */
  readonly report_hash_match: boolean;
  readonly detail?: string;
}

function isCalibrationIssue(issue: Issue): boolean {
  return (
    issue.path === 'coord.calibration' ||
    issue.path.startsWith('coord.calibration.') ||
    issue.path === 'coord.screen'
  );
}

function blockingIssues(issues: Issue[], options: StoreValidationOptions): Issue[] {
  return issues.filter(
    (issue) =>
      issue.level === 'error' && (!options.allowLegacySchema || !isCalibrationIssue(issue)),
  );
}

interface MapManifest {
  schema?: string;
  map_id?: string;
  version?: number;
  status?: string;
  hash?: string;
  hash_profile?: string;
  hashes?: {
    content?: string;
    visual?: string | null;
    files?: string | null;
    freeze?: string | null;
  };
  freeze_hash?: string | null;
  source?: string;
  game?: string;
  created_at?: string;
  updated_at?: string;
  tool?: { name: string; version: string };
  validation?: Record<string, unknown>;
  visual?: Record<string, unknown>;
  files?: Record<string, string>;
}

interface VisualArtifacts {
  manifest: VisualManifest;
  binary: Buffer;
  hash: string;
}

const TOOL_NAME = 'dsh-map';
const TOOL_VERSION = '0.1.0';
const CHUNK_DIR = 'chunks';
const LEGACY_LAYER_FILES = ['walkable.bin', 'solid.bin', 'terrain.rle'] as const;

export class MapStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MapStoreError';
    this.code = code;
  }
}

function checkMapId(id: string): string {
  if (typeof id !== 'string' || !MAP_ID.test(id)) {
    throw new MapStoreError('INVALID_MAP_ID', `invalid map id: ${String(id)}`);
  }
  return id;
}

function layerPath(dir: string, refPath: unknown, label: string): string {
  if (typeof refPath !== 'string' || !LAYER_FILE.test(refPath)) {
    throw new MapStoreError('INVALID_LAYER_PATH', `invalid ${label} layer path: ${String(refPath)}`);
  }
  return join(dir, refPath);
}

export class MapStore {
  readonly root: string;
  readonly safeFs: SafeFs;
  private readonly context: AccessContext | undefined;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(root = 'maps', options: MapStoreOptions = {}) {
    this.root = resolve(root);
    this.safeFs = options.safeFs ?? createDefaultSafeFs(this.root);
    this.context = options.context;
  }

  private async withLock<T>(id: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const task = previous.then(run, run);
    const tail = task.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(id, tail);
    try {
      return await task;
    } finally {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }

  dirFor(id: string): string {
    return join(this.root, checkMapId(id));
  }

  /** Read-only scoped view used by map/nav tools for per-call audit context. */
  withContext(context: AccessContext): MapStore {
    return new MapStore(this.root, {
      safeFs: this.safeFs,
      context,
    });
  }

  private contextFields(): { context?: AccessContext } {
    return this.context === undefined ? {} : { context: this.context };
  }

  private async fileExists(path: string): Promise<boolean> {
    return this.safeFs.exists({
      path,
      mode: 'stat',
      purpose: 'map',
      ...this.contextFields(),
    });
  }

  private async readFile(path: string): Promise<Buffer> {
    return this.safeFs.readFile({
      path,
      mode: 'read',
      purpose: 'map',
      ...this.contextFields(),
    });
  }

  private async readText(path: string): Promise<string> {
    return this.safeFs.readText({
      path,
      mode: 'read',
      purpose: 'map',
      ...this.contextFields(),
    });
  }

  private async writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
    await this.safeFs.writeFileAtomic(
      { path, mode: 'write', purpose: 'map', ...this.contextFields() },
      data,
    );
  }

  private async mkdir(path: string): Promise<void> {
    await this.safeFs.mkdir({
      path,
      mode: 'write',
      purpose: 'map',
      ...this.contextFields(),
    });
  }

  /** List a directory, or return `[]` when it cannot be listed. */
  private async listDir(path: string): Promise<Array<{ name: string; isDirectory: boolean }>> {
    try {
      const entries = await this.safeFs.readdir({
        path,
        mode: 'list',
        purpose: 'map',
        ...this.contextFields(),
      });
      return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }));
    } catch {
      return [];
    }
  }

  private async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } = {},
  ): Promise<void> {
    await this.safeFs.remove(
      { path, mode: 'write', purpose: 'map', ...this.contextFields() },
      { recursive: options.recursive ?? false, force: options.force ?? false },
    );
  }

  private assertMapSize(base: BaseMap): void {
    const [width, height] = base.coord.size;
    const tiles = width * height;
    if (tiles > DEFAULT_SECURITY_LIMITS.maxMapTiles) {
      throw new MapStoreError(
        'MAP_TOO_LARGE',
        `map ${base.id} has ${tiles} tiles, limit is ${DEFAULT_SECURITY_LIMITS.maxMapTiles}`,
      );
    }
  }

  /**
   * Every ladder tile must also be walkable.
   *
   * The build path sets both bits, so ordinary grid pathfinding reaches ladders
   * with no planner change. A ladder marked non-walkable would be a tile the
   * map calls climbable but no route can enter — a silent contradiction, so it
   * is rejected at load rather than discovered as a broken route.
   *
   * @param id - map id, for the diagnostic.
   * @param walkable - the walkable grid, or undefined when the map has none.
   * @param ladders - the ladder grid, or undefined when the map has none.
   * @throws {MapStoreError} `MAP_INVALID` naming the first offending tile.
   */
  private assertLaddersWalkable(
    id: string,
    walkable: Uint8Array | undefined,
    ladders: Uint8Array | undefined,
  ): void {
    // The rule itself lives in `ladderViolation` so merged snapshots and the
    // store cannot disagree; only the error code/message is store-specific.
    const violation = ladderViolation({ walkable, ladders });
    if (violation === undefined) return;
    if (violation.kind === 'no-walkable') {
      throw new MapStoreError(
        'MAP_INVALID',
        `map ${id} declares a ladders layer but no walkable layer to place it on`,
      );
    }
    if (violation.kind === 'size') {
      throw new MapStoreError(
        'MAP_INVALID',
        `map ${id} ladders length ${violation.ladders} does not match walkable ${violation.walkable}`,
      );
    }
    throw new MapStoreError(
      'MAP_INVALID',
      `map ${id} has a ladder at tile ${String(violation.index)} that is not walkable`,
    );
  }

  async exists(id: string): Promise<boolean> {
    return this.fileExists(join(this.dirFor(id), 'base.json'));
  }

  async load(id: string, options: StoreValidationOptions = {}): Promise<LoadedMap> {
    const mapId = checkMapId(id);
    return this.withLock(mapId, () => this.loadUnlocked(mapId, options));
  }

  private async loadUnlocked(id: string, options: StoreValidationOptions = {}): Promise<LoadedMap> {
    const dir = this.dirFor(id);
    const basePath = join(dir, 'base.json');
    if (!(await this.fileExists(basePath))) {
      throw new MapStoreError('MAP_NOT_FOUND', `no base.json for map ${id}`);
    }
    let base: BaseMap;
    try {
      base = JSON.parse(await this.readText(basePath)) as BaseMap;
    } catch {
      throw new MapStoreError('MAP_INVALID', 'base.json is not valid JSON');
    }
    const schemaIssues = blockingIssues(validateSchema(base), options);
    if (schemaIssues.length > 0) {
      throw new MapStoreError('MAP_INVALID', formatIssues(schemaIssues));
    }
    this.assertMapSize(base);
    if (base.id !== id) {
      throw new MapStoreError('MAP_INVALID', `base.id ${String(base.id)} does not match directory ${id}`);
    }
    if (options.allowPlayerInStatic !== true) {
      assertNoPlayerInBase(base);
    }
    const manifest = await this.readManifest(dir, id);
    const freezeEvidence =
      (base.meta.freeze_hash !== undefined && base.meta.freeze_hash !== null) ||
      (manifest?.freeze_hash !== undefined && manifest.freeze_hash !== null) ||
      manifest?.status === 'completed';
    if (freezeEvidence && base.meta.status !== 'completed') {
      throw new MapStoreError(
        'FREEZE_STATE_INVALID',
        `map ${id} has freeze evidence but status is ${base.meta.status}`,
      );
    }

    const walkable = await this.readWalkable(base, dir);
    const solid = await this.readSolid(base, dir);
    const terrain = await this.readTerrain(base, dir);
    const ladders = await this.readLadders(base, dir);
    this.assertLaddersWalkable(id, walkable, ladders);
    const profile = hashProfileOf(base);
    // Ladders are part of the preimage: they decide which routes exist, so a
    // map with ladders commits to their shape. Maps without the layer hash
    // exactly as before, since an absent layer contributes nothing.
    const actual = contentHash(base, { walkable, solid, terrain, ladders }, { profile });
    const visual = await this.readVisualArtifacts(
      dir,
      base.ext?.visual !== undefined,
      options.allowPlayerInStatic === true,
    );
    const visualHash = visual?.hash ?? null;
    if (base.meta.status === 'completed') {
      const expected = profile === HASH_PROFILE ? freezeHash(actual, visualHash) : actual;
      if (base.meta.freeze_hash !== expected) {
        throw new MapStoreError('FREEZE_HASH_MISMATCH', `freeze_hash mismatch for map ${id}`);
      }
    }
    const verifyMode = options.verifyFiles ?? (base.meta.status === 'completed' ? 'critical' : 'none');
    if (verifyMode !== 'none') {
      const fileIssues = await this.verifyManifestFiles(dir, manifest, verifyMode);
      if (fileIssues.length > 0) {
        const first = fileIssues[0]!;
        throw new MapStoreError(first.code, `${first.path}: expected ${first.expected ?? '?'} got ${first.actual ?? 'missing'}`);
      }
    }
    const issues = blockingIssues(
      errorsOnly(
        validateBase(
          base,
          { walkable, solid, terrain, ladders },
          { checkReachability: false, visualHash },
        ),
      ),
      options,
    );
    if (issues.length > 0) {
      throw new MapStoreError('MAP_INVALID', formatIssues(issues));
    }
    base.hash = actual;
    return {
      base,
      walkable,
      solid,
      terrain,
      ...(ladders === undefined ? {} : { ladders }),
      hash_profile: profile,
      visual_hash: visualHash,
      files_hash: manifest?.hashes?.files ?? null,
      ...(visual === undefined
        ? {}
        : { visual: { manifest: visual.manifest, binary: visual.binary } }),
    };
  }

  async save(
    base: BaseMap,
    layers: BinaryLayers = {},
    options: StoreValidationOptions = {},
  ): Promise<BaseMap> {
    const mapId = checkMapId(base.id);
    return this.withLock(mapId, () => this.saveUnlocked(base, layers, options));
  }

  private async saveUnlocked(
    base: BaseMap,
    layers: BinaryLayers = {},
    options: StoreValidationOptions = {},
  ): Promise<BaseMap> {
    const dir = this.dirFor(base.id);
    const previous = (await this.exists(base.id))
      ? await this.loadUnlocked(base.id, {
          ...options,
          allowLegacySchema: true,
          allowPlayerInStatic: true,
        })
      : undefined;
    if (previous?.base.meta.status === 'completed') {
      throw new MapStoreError('BASE_FROZEN', `map ${base.id} is completed and cannot be modified`);
    }
    assertNoPlayerInBase(base);

    const next: BaseMap = structuredClone(base);
    this.assertMapSize(next);
    next.meta.status = 'draft';
    next.meta.freeze_hash = null;
    next.meta.completed_at = null;
    next.meta.completed_by = null;
    next.meta.hash_profile = HASH_PROFILE;
    delete next.meta.visual_hash;
    next.version = previous ? Math.max(next.version, previous.base.version + 1) : Math.max(1, next.version);

    const [width, height] = next.coord.size;
    if (layers.walkable) {
      if (layers.walkable.length !== width * height) {
        throw new MapStoreError(
          'WALKABLE_SIZE',
          `walkable length ${layers.walkable.length} does not match ${width}x${height}`,
        );
      }
      next.layers.walkable = {
        ...(next.layers.walkable ?? {}),
        format: 'bitboard',
        path: CHUNK_DIR,
        chunked: true,
        stride: bitboardStride(next.chunk.size[0]),
      };
    }
    if (layers.solid) {
      if (layers.solid.length !== width * height) {
        throw new MapStoreError(
          'SOLID_SIZE',
          `solid length ${layers.solid.length} does not match ${width}x${height}`,
        );
      }
      next.layers.solid = {
        ...(next.layers.solid ?? {}),
        format: 'bitboard',
        path: CHUNK_DIR,
        chunked: true,
        stride: bitboardStride(next.chunk.size[0]),
      };
    }
    if (layers.terrain) {
      if (layers.terrain.length !== width * height) {
        throw new MapStoreError(
          'TERRAIN_SIZE',
          `terrain length ${layers.terrain.length} does not match ${width}x${height}`,
        );
      }
      next.layers.terrain = {
        ...(next.layers.terrain ?? {}),
        format: 'rle',
        path: CHUNK_DIR,
        chunked: true,
      };
    }
    if (layers.ladders) {
      if (layers.ladders.length !== width * height) {
        throw new MapStoreError(
          'LADDERS_SIZE',
          `ladders length ${layers.ladders.length} does not match ${width}x${height}`,
        );
      }
      next.layers.ladders = {
        ...(next.layers.ladders ?? {}),
        format: 'bitboard',
        path: CHUNK_DIR,
        chunked: true,
        stride: bitboardStride(next.chunk.size[0]),
      };
    }

    const walkable = layers.walkable ?? previous?.walkable;
    const solid = layers.solid ?? previous?.solid;
    const terrain = layers.terrain ?? previous?.terrain;
    const ladders = layers.ladders ?? previous?.ladders;
    if (next.layers.walkable && !walkable) {
      throw new MapStoreError('LAYER_MISSING', 'walkable layer reference has no binary data');
    }
    if (next.layers.solid && !solid) {
      throw new MapStoreError('LAYER_MISSING', 'solid layer reference has no binary data');
    }
    if (next.layers.terrain && !terrain) {
      throw new MapStoreError('LAYER_MISSING', 'terrain layer reference has no binary data');
    }
    if (next.layers.ladders && !ladders) {
      throw new MapStoreError('LAYER_MISSING', 'ladders layer reference has no binary data');
    }
    // Reject the contradiction before it is written: a ladder must be walkable,
    // or the map claims a tile is climbable while no route can enter it.
    if (ladders !== undefined && walkable !== undefined && ladders.length === walkable.length) {
      for (let index = 0; index < ladders.length; index++) {
        if (ladders[index] !== 0 && walkable[index] === 0) {
          throw new MapStoreError(
            'LADDERS_NOT_WALKABLE',
            `ladder at tile ${String(index)} is not walkable`,
          );
        }
      }
    }
    // Ladders are hashed: they change which routes exist, so a map commits to
    // their shape rather than letting the tile layout drift undetected.
    next.hash = contentHash(next, { walkable, solid, terrain, ladders }, { profile: HASH_PROFILE });
    const issues = errorsOnly(validateBase(next, { walkable, solid, terrain, ladders }));
    if (issues.length > 0) {
      throw new MapStoreError('MAP_INVALID', formatIssues(issues));
    }

    await this.writeFiles(next, dir, { walkable, solid, terrain, ladders });
    return next;
  }

  async freeze(id: string, by = 'mapforge'): Promise<BaseMap> {
    const mapId = checkMapId(id);
    return this.withLock(mapId, () => this.freezeUnlocked(mapId, by));
  }

  private async freezeUnlocked(id: string, by: string): Promise<BaseMap> {
    const loaded = await this.loadUnlocked(id, { verifyFiles: 'critical' });
    if (loaded.base.meta.status === 'completed') {
      throw new MapStoreError('ALREADY_FROZEN', `map ${id} is already completed`);
    }
    await this.assertValidationAllowsFreeze(id, loaded);
    const base = loaded.base;
    base.meta.hash_profile = HASH_PROFILE;
    base.meta.status = 'completed';
    base.meta.completed_at = new Date().toISOString();
    base.meta.completed_by = by;
    // One layer bundle for hash, validation, and the files written to disk.
    // Listing layers by hand here is what let `freeze` drop `ladders.bin` and
    // compute a freeze hash that `load` immediately rejected.
    const layers = layersOf(loaded);
    const content = contentHash(base, layers, { profile: HASH_PROFILE });
    const visualHash = loaded.visual_hash ?? null;
    base.hash = content;
    base.meta.visual_hash = visualHash;
    base.meta.freeze_hash = freezeHash(content, visualHash);

    const issues = errorsOnly(validateBase(base, layers, { visualHash }));
    if (issues.length > 0) {
      throw new MapStoreError('MAP_INVALID', formatIssues(issues));
    }
    await this.writeFiles(base, this.dirFor(id), layers);
    return base;
  }

  /**
   * @deprecated Use `listWithStatus()` so degraded roots are handled explicitly.
   * Production throws `MAP_STORE_DEGRADED`; development/test warn and return [].
   */
  async list(): Promise<MapSummary[]> {
    const result = await this.listWithStatus();
    if (result.degraded) {
      const message = result.error?.message ?? 'map store is degraded';
      if (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development') {
        console.warn(
          `[dsh-map] MapStore.list() is deprecated; use listWithStatus(). ${message}`,
        );
      } else {
        throw new MapStoreError('MAP_STORE_DEGRADED', message);
      }
    }
    return result.maps;
  }

  async listWithStatus(): Promise<MapListResult> {
    let entries;
    try {
      entries = await this.safeFs.readdir({
        path: this.root,
        mode: 'list',
        purpose: 'map',
        ...this.contextFields(),
      });
    } catch (error) {
      const code: FsErrorCode =
        error instanceof FsDeniedError ? error.code : 'FS_DENIED_READ';
      this.safeFs.record({
        level: 'warn',
        tool: this.context?.toolName,
        callId: this.context?.callId,
        op: 'list',
        decision: 'degrade',
        code,
        root: this.root,
        rootLabel: 'workspace',
      });
      return {
        maps: [],
        degraded: true,
        error: { code, message: 'map root is unreadable' },
      };
    }

    const summaries: MapSummary[] = [];
    let degraded = false;
    let firstError: { code: string; message: string } | undefined;
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        isAuditPath(entry.name) ||
        !MAP_ID.test(entry.name)
      ) {
        continue;
      }
      try {
        const raw = await this.readText(join(this.root, entry.name, 'base.json'));
        const base = JSON.parse(raw) as BaseMap;
        summaries.push({
          id: entry.name,
          name: base.name,
          game: base.game,
          version: base.version,
          status: base.meta?.status ?? 'draft',
          size: base.coord.size,
          path: join(this.root, entry.name),
        });
      } catch (error) {
        const code: FsErrorCode =
          error instanceof FsDeniedError ? error.code : 'FS_DENIED_READ';
        degraded = true;
        firstError ??= { code, message: `map ${entry.name} is unreadable` };
        this.safeFs.record({
          level: 'warn',
          tool: this.context?.toolName,
          callId: this.context?.callId,
          op: 'list',
          decision: 'degrade',
          code,
          root: this.root,
          rootLabel: 'workspace',
          relative: entry.name,
        });
        continue;
      }
    }
    return {
      maps: summaries.sort((a, b) => a.id.localeCompare(b.id)),
      degraded,
      ...(firstError === undefined ? {} : { error: firstError }),
    };
  }

  private assertChunkedLayout(
    base: BaseMap,
    ref: NonNullable<BaseMap['layers']['walkable']>,
    label: string,
  ): void {
    if (ref.chunked !== true || ref.path !== CHUNK_DIR) {
      throw new MapStoreError(
        'LEGACY_LAYOUT',
        `map ${base.id} ${label} layer is not chunked; run mapforge migrate-layout ${base.id}`,
      );
    }
  }

  private chunkedLayerPath(dir: string, cx: number, cy: number, file: string): string {
    return join(dir, CHUNK_DIR, `${cx}_${cy}`, file);
  }

  private async readChunkedLayer(
    base: BaseMap,
    dir: string,
    file: string,
    label: string,
    decode: (buffer: Uint8Array, width: number, height: number) => Uint8Array,
  ): Promise<Uint8Array> {
    const [width, height] = base.coord.size;
    const [chunkWidth, chunkHeight] = base.chunk.size;
    const [countX, countY] = base.chunk.count;
    const out = new Uint8Array(width * height);
    for (let cy = 0; cy < countY; cy++) {
      for (let cx = 0; cx < countX; cx++) {
        const path = this.chunkedLayerPath(dir, cx, cy, file);
        if (!(await this.fileExists(path))) {
          throw new MapStoreError(
            'FILE_MISSING',
            `${label} chunk missing: ${CHUNK_DIR}/${cx}_${cy}/${file}`,
          );
        }
        const chunk = decode(
          new Uint8Array(await this.readFile(path)),
          chunkWidth,
          chunkHeight,
        );
        const copyWidth = Math.min(chunkWidth, width - cx * chunkWidth);
        const copyHeight = Math.min(chunkHeight, height - cy * chunkHeight);
        for (let y = 0; y < copyHeight; y++) {
          for (let x = 0; x < copyWidth; x++) {
            out[(cy * chunkHeight + y) * width + cx * chunkWidth + x] =
              chunk[y * chunkWidth + x]!;
          }
        }
      }
    }
    return out;
  }

  private async readWalkable(base: BaseMap, dir: string): Promise<Uint8Array | undefined> {
    const ref = base.layers.walkable;
    if (!ref) return undefined;
    this.assertChunkedLayout(base, ref, 'walkable');
    return this.readChunkedLayer(base, dir, 'walkable.bin', 'walkable', (buffer, w, h) =>
      decodeWalkable(buffer, w, h),
    );
  }

  private async readSolid(base: BaseMap, dir: string): Promise<Uint8Array | undefined> {
    const ref = base.layers.solid;
    if (!ref) return undefined;
    this.assertChunkedLayout(base, ref, 'solid');
    return this.readChunkedLayer(base, dir, 'solid.bin', 'solid', (buffer, w, h) =>
      decodeWalkable(buffer, w, h),
    );
  }

  private async readTerrain(base: BaseMap, dir: string): Promise<Uint8Array | undefined> {
    const ref = base.layers.terrain;
    if (!ref) return undefined;
    this.assertChunkedLayout(base, ref, 'terrain');
    return this.readChunkedLayer(base, dir, 'terrain.rle', 'terrain', (buffer, w, h) =>
      decodeRle(buffer, w * h),
    );
  }

  /**
   * Read the ladder layer.
   *
   * Ladders share the walkable encoding: one bit per tile, so a ladder tile can
   * also be walkable and plain grid pathfinding needs no special case. This
   * reader does not enforce the subset rule — `loadUnlocked` does, so the rule
   * holds for every caller rather than only for this path.
   */
  private async readLadders(base: BaseMap, dir: string): Promise<Uint8Array | undefined> {
    const ref = base.layers.ladders;
    if (!ref) return undefined;
    this.assertChunkedLayout(base, ref, 'ladders');
    return this.readChunkedLayer(base, dir, 'ladders.bin', 'ladders', (buffer, w, h) =>
      decodeWalkable(buffer, w, h),
    );
  }

  private async readManifest(dir: string, id: string): Promise<MapManifest | undefined> {
    const path = join(dir, 'meta.json');
    if (!(await this.fileExists(path))) return undefined;
    try {
      return JSON.parse(await this.readText(path)) as MapManifest;
    } catch {
      throw new MapStoreError('MAP_INVALID', `meta.json is not valid JSON for map ${id}`);
    }
  }

  private async readVisualArtifacts(
    dir: string,
    required: boolean,
    allowPlayer = false,
  ): Promise<VisualArtifacts | undefined> {
    const manifestPath = join(dir, 'visual.json');
    const binaryPath = join(dir, 'visual.bin');
    const [hasManifest, hasBinary] = await Promise.all([
      this.fileExists(manifestPath),
      this.fileExists(binaryPath),
    ]);
    if (!hasManifest && !hasBinary) {
      if (required) {
        throw new MapStoreError('VISUAL_MISSING', 'visual.json and visual.bin are required');
      }
      return undefined;
    }
    if (!hasManifest || !hasBinary) {
      throw new MapStoreError('VISUAL_MISSING', 'visual.json and visual.bin must both exist');
    }
    let manifest: VisualManifest;
    try {
      manifest = JSON.parse(await this.readText(manifestPath)) as VisualManifest;
    } catch {
      throw new MapStoreError('VISUAL_INVALID', 'visual.json is not valid JSON');
    }
    const binary = await this.readFile(binaryPath);
    try {
      return {
        manifest,
        binary,
        hash: visualHashFromBuffers(manifest, binary, { allowPlayer }),
      };
    } catch (error) {
      const code =
        typeof (error as Error & { code?: unknown }).code === 'string'
          ? String((error as Error & { code: string }).code)
          : 'VISUAL_INVALID';
      throw new MapStoreError(code, (error as Error).message);
    }
  }

  private safeManifestPath(dir: string, relative: string): string {
    const root = resolve(dir);
    const target = resolve(dir, relative);
    if (target !== root && !target.startsWith(`${root}\\`) && !target.startsWith(`${root}/`)) {
      throw new MapStoreError('INVALID_LAYER_PATH', `manifest path escapes the map directory: ${relative}`);
    }
    return target;
  }

  private async verifyManifestFiles(
    dir: string,
    manifest: MapManifest | undefined,
    mode: 'critical' | 'all',
  ): Promise<FileIssue[]> {
    if (manifest?.files === undefined) return [];
    const entries = Object.entries(manifest.files);
    const selected =
      mode === 'all' ? entries : entries.filter(([relative]) => CRITICAL_FILES.has(relative));
    const issues: FileIssue[] = [];
    for (const [relative, expected] of selected) {
      if (isAuditPath(relative)) continue;
      const path = this.safeManifestPath(dir, relative);
      if (!(await this.fileExists(path))) {
        issues.push({ path: relative, code: 'FILE_MISSING', expected });
        continue;
      }
      const actual = sha256(new Uint8Array(await this.readFile(path)));
      if (actual !== expected) {
        issues.push({ path: relative, code: 'FILES_HASH_MISMATCH', expected, actual });
      }
    }
    return issues;
  }

  async refreshManifestHashes(id: string): Promise<void> {
    const mapId = checkMapId(id);
    await this.withLock(mapId, async () => {
      const dir = this.dirFor(mapId);
      const manifest = await this.readManifest(dir, mapId);
      if (manifest === undefined) return;
      const visual = await this.readVisualArtifacts(dir, false);
      manifest.hashes = {
        content: manifest.hash,
        visual: visual?.hash ?? null,
        files: filesHash(manifest.files ?? {}),
        freeze: manifest.freeze_hash ?? null,
      };
      await this.writeAtomic(join(dir, 'meta.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    });
  }

  async rehash(id: string): Promise<BaseMap> {
    const mapId = checkMapId(id);
    return this.withLock(mapId, async () => {
      const loaded = await this.loadUnlocked(mapId, { allowLegacySchema: true });
      if (loaded.base.meta.status === 'completed') {
        throw new MapStoreError('BASE_FROZEN', `map ${mapId} is completed and cannot be rehashed`);
      }
      const base = loaded.base;
      base.meta.hash_profile = HASH_PROFILE;
      delete base.meta.visual_hash;
      const layers = layersOf(loaded);
      base.hash = contentHash(base, layers, { profile: HASH_PROFILE });
      const issues = errorsOnly(
        validateBase(base, layers, { visualHash: loaded.visual_hash ?? null }),
      );
      if (issues.length > 0) {
        throw new MapStoreError('MAP_INVALID', formatIssues(issues));
      }
      await this.writeFiles(base, this.dirFor(mapId), layers);
      return base;
    });
  }

  async verify(id: string): Promise<VerifyReport> {
    const mapId = checkMapId(id);
    return this.withLock(mapId, async () => {
      const dir = this.dirFor(mapId);
      const basePath = join(dir, 'base.json');
      if (!(await this.fileExists(basePath))) {
        throw new MapStoreError('MAP_NOT_FOUND', `no base.json for map ${mapId}`);
      }
      let base: BaseMap;
      try {
        base = JSON.parse(await this.readText(basePath)) as BaseMap;
      } catch {
        throw new MapStoreError('MAP_INVALID', 'base.json is not valid JSON');
      }
      this.assertMapSize(base);
      assertNoPlayerInBase(base);
      const manifest = await this.readManifest(dir, mapId);
      const walkable = await this.readWalkable(base, dir);
      const solid = await this.readSolid(base, dir);
      const terrain = await this.readTerrain(base, dir);
      const ladders = await this.readLadders(base, dir);
      const profile = hashProfileOf(base);
      const content = contentHash(base, layersOf({ walkable, solid, terrain, ladders }), {
        profile,
      });
      const visual = await this.readVisualArtifacts(dir, base.ext?.visual !== undefined);
      const visualHash = visual?.hash ?? null;
      const files = manifest?.files ?? {};
      const filesDigest = filesHash(files);
      const completed = base.meta.status === 'completed' || manifest?.status === 'completed';
      const freeze = completed
        ? profile === HASH_PROFILE
          ? freezeHash(content, visualHash)
          : content
        : null;
      const issues = await this.verifyManifestFiles(dir, manifest, 'all');
      if (manifest === undefined) {
        issues.push({ path: 'meta.json', code: 'FILE_MISSING' });
      }
      // A contradictory ladder layer is a map-integrity problem, not a missing
      // file. Report it instead of throwing so `verify --all` keeps checking the
      // rest of the map and the JSON report stays usable.
      const ladderProblem = ladderViolation({ walkable, ladders });
      if (ladderProblem !== undefined) {
        const actual =
          ladderProblem.kind === 'no-walkable'
            ? 'no walkable layer'
            : ladderProblem.kind === 'size'
              ? `ladders=${ladderProblem.ladders} walkable=${ladderProblem.walkable}`
              : `tile ${ladderProblem.index} is not walkable`;
        issues.push({
          path: 'layers.ladders',
          code: 'MAP_INVALID',
          expected: 'ladders are a walkable subset',
          actual,
        });
      }
      if (base.hash !== content) {
        issues.push({
          path: 'base.json#hash',
          code: 'FILES_HASH_MISMATCH',
          expected: base.hash,
          actual: content,
        });
      }
      if (manifest?.hash !== undefined && manifest.hash !== content) {
        issues.push({
          path: 'meta.json#hash',
          code: 'FILES_HASH_MISMATCH',
          expected: manifest.hash,
          actual: content,
        });
      }
      if (manifest?.hash_profile !== undefined && manifest.hash_profile !== profile) {
        issues.push({
          path: 'meta.json#hash_profile',
          code: 'FILES_HASH_MISMATCH',
          expected: manifest.hash_profile,
          actual: profile,
        });
      }
      if (
        manifest?.hashes?.content !== undefined &&
        manifest.hashes.content !== content
      ) {
        issues.push({
          path: 'meta.json#hashes.content',
          code: 'FILES_HASH_MISMATCH',
          expected: manifest.hashes.content,
          actual: content,
        });
      }
      if (
        manifest?.hashes?.visual !== undefined &&
        manifest.hashes.visual !== visualHash
      ) {
        issues.push({
          path: 'meta.json#hashes.visual',
          code: 'FILES_HASH_MISMATCH',
          expected: manifest.hashes.visual ?? 'null',
          actual: visualHash ?? 'null',
        });
      }
      if (manifest?.hashes?.files !== undefined && manifest.hashes.files !== filesDigest) {
        issues.push({
          path: 'meta.json#hashes.files',
          code: 'FILES_HASH_MISMATCH',
          expected: manifest.hashes.files ?? 'null',
          actual: filesDigest,
        });
      }
      const manifestHashes = manifest?.hashes;
      if (completed) {
        if (base.meta.freeze_hash !== freeze) {
          issues.push({
            path: 'base.json#freeze_hash',
            code: 'FILES_HASH_MISMATCH',
            expected: base.meta.freeze_hash ?? 'null',
            actual: freeze ?? 'null',
          });
        }
        if (manifest?.freeze_hash !== undefined && manifest.freeze_hash !== freeze) {
          issues.push({
            path: 'meta.json#freeze_hash',
            code: 'FILES_HASH_MISMATCH',
            expected: manifest.freeze_hash ?? 'null',
            actual: freeze ?? 'null',
          });
        }
        if (manifestHashes?.freeze !== undefined && manifestHashes.freeze !== freeze) {
          issues.push({
            path: 'meta.json#hashes.freeze',
            code: 'FILES_HASH_MISMATCH',
            expected: manifestHashes.freeze ?? 'null',
            actual: freeze ?? 'null',
          });
        }
      }
      // Validation is reported separately from file integrity: a stale quality
      // report is not a missing or mismatched file, and folding it into `issues`
      // would make `verify` fail for a map whose bytes are all correct.
      const validation = await this.probeValidation(mapId, content);
      return {
        ok: issues.length === 0,
        map_id: mapId,
        hash_profile: profile,
        hashes: {
          content,
          visual: visualHash,
          files: filesDigest,
          freeze,
        },
        issues,
        files_checked: Object.keys(files).length,
        validation,
      };
    });
  }

  private chunkLayer(
    base: BaseMap,
    layer: Uint8Array,
    cx: number,
    cy: number,
  ): Uint8Array {
    const [width, height] = base.coord.size;
    const [chunkWidth, chunkHeight] = base.chunk.size;
    const out = new Uint8Array(chunkWidth * chunkHeight);
    for (let y = 0; y < chunkHeight; y++) {
      const sourceY = cy * chunkHeight + y;
      if (sourceY >= height) break;
      for (let x = 0; x < chunkWidth; x++) {
        const sourceX = cx * chunkWidth + x;
        if (sourceX >= width) break;
        out[y * chunkWidth + x] = layer[sourceY * width + sourceX]!;
      }
    }
    return out;
  }

  /**
   * Write one bitboard/RLE layer chunk by chunk, skipping chunks whose bytes did not
   * change.
   *
   * A save used to delete `chunks/` and rewrite every chunk of every layer, so
   * editing one tile rewrote the whole map. That is wasteful for a large map and
   * needlessly risky: a crash mid-rewrite leaves more to recover than a crash while
   * writing one file.
   *
   * @param base - map being written.
   * @param dir - map directory.
   * @param layer - decoded tiles for this layer.
   * @param file - file name inside each chunk directory.
   * @param encode - encoder for one chunk.
   * @param files - manifest entries to fill in, keyed by path relative to the map.
   * @param previous - the manifest before this save, for skipping unchanged chunks.
   * @returns the number of chunks actually written.
   */
  private async writeChunkLayer(
    base: BaseMap,
    dir: string,
    layer: Uint8Array,
    file: string,
    encode: (chunk: Uint8Array, width: number, height: number) => Uint8Array,
    files: Record<string, string>,
    previous?: Record<string, string>,
  ): Promise<number> {
    const [chunkWidth, chunkHeight] = base.chunk.size;
    const [countX, countY] = base.chunk.count;
    let written = 0;
    for (let cy = 0; cy < countY; cy++) {
      for (let cx = 0; cx < countX; cx++) {
        const chunk = this.chunkLayer(base, layer, cx, cy);
        const encoded = encode(chunk, chunkWidth, chunkHeight);
        const digest = sha256(encoded);
        const relative = `${CHUNK_DIR}/${cx}_${cy}/${file}`;
        files[relative] = digest;
        // Same bytes as last time: the file on disk already holds them. Comparing the
        // digest rather than the mtime is what makes "unchanged" mean the content.
        if (previous?.[relative] === digest) continue;
        const chunkDir = join(dir, CHUNK_DIR, `${cx}_${cy}`);
        await this.mkdir(chunkDir);
        await this.writeAtomic(join(dir, relative), encoded);
        written += 1;
      }
    }
    return written;
  }

  /**
   * Read a map's `validation.json` and say whether it still applies.
   *
   * Read-only and never throws: `verify` reports what it finds, including a report
   * that cannot be parsed. The freeze gate is the one that refuses.
   *
   * @param id - map id.
   * @param contentHash - the map's current content hash.
   * @returns the state, with a reason when it is not `ok`.
   */
  private async probeValidation(id: string, contentHash: string): Promise<ValidationState> {
    const path = join(this.dirFor(id), 'validation.json');
    let payload: Buffer | undefined;
    try {
      payload = await this.readFile(path);
    } catch {
      payload = undefined;
    }
    if (payload === undefined) {
      return { status: 'missing', code_hash: null, report_hash_match: false };
    }
    let report: { hash?: unknown; code_hash?: unknown; map_id?: unknown };
    try {
      report = JSON.parse(payload.toString('utf8')) as typeof report;
    } catch {
      return {
        status: 'stale',
        code_hash: null,
        report_hash_match: false,
        detail: 'validation.json is not valid JSON',
      };
    }
    const reportHashMatch = report.hash === contentHash;
    const codeHash = typeof report.code_hash === 'string' ? report.code_hash : null;
    const expectedCode = await validationCodeHash();
    if (report.map_id !== id) {
      return {
        status: 'stale',
        code_hash: codeHash,
        report_hash_match: reportHashMatch,
        detail: `report belongs to ${String(report.map_id)}`,
      };
    }
    if (!reportHashMatch) {
      return {
        status: 'stale',
        code_hash: codeHash,
        report_hash_match: false,
        detail: `report measured ${String(report.hash)}, map is ${contentHash}`,
      };
    }
    if (codeHash !== expectedCode) {
      return {
        status: 'stale',
        code_hash: codeHash,
        report_hash_match: true,
        detail: `report produced by validation code ${codeHash ?? 'none'}, current is ${expectedCode}`,
      };
    }
    return { status: 'ok', code_hash: codeHash, report_hash_match: true };
  }

  /**
   * Refuse to freeze a map whose last validation does not describe it.
   *
   * Freezing is the format's only immutability primitive: after it, the content hash
   * is what a reader trusts. Certifying a map on the strength of a report that
   * measured a different content hash, a different checker, or a failing check would
   * mint that trust for something never verified.
   *
   * Only failures block. `unmeasured` is a warning: most maps have checks whose
   * evidence is not collected, and refusing every freeze over them would make the
   * gate unusable rather than stricter.
   *
   * @param id - map id.
   * @param loaded - the map about to be frozen.
   * @throws {MapStoreError} `VALIDATION_MISSING`, `VALIDATION_STALE`, or
   *   `VALIDATION_FAILED`, each with a `Next:` hint.
   */
  private async assertValidationAllowsFreeze(id: string, loaded: LoadedMap): Promise<void> {
    const path = join(this.dirFor(id), 'validation.json');
    let payload: Buffer | undefined;
    try {
      payload = await this.readFile(path);
    } catch {
      payload = undefined;
    }
    if (payload === undefined) {
      throw new MapStoreError(
        'VALIDATION_MISSING',
        `map ${id} has no validation.json; run \`mapforge finalize ${id}\` first ` +
          '(Next: node lib/mapforge.js finalize ' + id + ')',
      );
    }
    let report: {
      map_id?: unknown;
      hash?: unknown;
      code_hash?: unknown;
      summary?: { fail?: unknown };
    };
    try {
      report = JSON.parse(payload.toString('utf8')) as typeof report;
    } catch {
      throw new MapStoreError(
        'VALIDATION_STALE',
        `map ${id} validation.json is not valid JSON; re-run finalize ` +
          `(Next: node lib/mapforge.js finalize ${id})`,
      );
    }
    if (report.map_id !== id) {
      throw new MapStoreError(
        'VALIDATION_STALE',
        `validation.json belongs to ${String(report.map_id)}, not ${id}; re-run finalize`,
      );
    }
    if (report.hash !== loaded.base.hash) {
      throw new MapStoreError(
        'VALIDATION_STALE',
        `validation.json measured ${String(report.hash)} but the map is ${loaded.base.hash}; ` +
          `re-run finalize (Next: node lib/mapforge.js finalize ${id})`,
      );
    }
    const expectedCode = await validationCodeHash();
    if (report.code_hash !== expectedCode) {
      throw new MapStoreError(
        'VALIDATION_STALE',
        `validation.json was produced by different validation code ` +
          `(${String(report.code_hash ?? 'none')} != ${expectedCode}); ` +
          `re-run finalize (Next: node lib/mapforge.js finalize ${id})`,
      );
    }
    const failed = typeof report.summary?.fail === 'number' ? report.summary.fail : 0;
    if (failed > 0) {
      throw new MapStoreError(
        'VALIDATION_FAILED',
        `map ${id} has ${String(failed)} failing validation check(s); fix them or re-run finalize ` +
          `after the map changes (Next: node lib/mapforge.js validate ${id})`,
      );
    }
  }

  private async writeFiles(base: BaseMap, dir: string, layers: BinaryLayers): Promise<void> {
    await this.mkdir(dir);
    // Read the previous manifest before writing anything: it says which chunks are
    // already on disk with the bytes this save would produce.
    const previous = await this.readManifest(dir, base.id);
    const previousFiles = previous?.files ?? {};
    const files: Record<string, string> = {};
    // No `remove(chunks/)` here. Deleting the directory first forced a full rewrite
    // and meant a crash between the removal and the rewrite left the map with no
    // chunk data at all. Unchanged chunks stay; orphans are swept after the
    // manifest is committed, so a failure before that point leaves a consistent map.
    if (layers.walkable) {
      await this.writeChunkLayer(
        base,
        dir,
        layers.walkable,
        'walkable.bin',
        (chunk, width, height) => encodeWalkable(chunk, width, height),
        files,
        previousFiles,
      );
    }
    if (layers.solid) {
      await this.writeChunkLayer(
        base,
        dir,
        layers.solid,
        'solid.bin',
        (chunk, width, height) => encodeWalkable(chunk, width, height),
        files,
        previousFiles,
      );
    }
    if (layers.ladders) {
      await this.writeChunkLayer(
        base,
        dir,
        layers.ladders,
        'ladders.bin',
        (chunk, width, height) => encodeWalkable(chunk, width, height),
        files,
        previousFiles,
      );
    }
    if (layers.terrain) {
      await this.writeChunkLayer(
        base,
        dir,
        layers.terrain,
        'terrain.rle',
        (chunk) => encodeRle(chunk),
        files,
        previousFiles,
      );
    }
    for (const legacy of LEGACY_LAYER_FILES) {
      await this.remove(join(dir, legacy), { force: true });
    }

    const baseText = `${JSON.stringify(base, null, 2)}\n`;
    await this.writeAtomic(join(dir, 'base.json'), baseText);
    files['base.json'] = sha256(baseText);

    const now = new Date().toISOString();
    const mergedFiles: Record<string, string> = { ...previousFiles };
    for (const legacy of LEGACY_LAYER_FILES) delete mergedFiles[legacy];
    Object.assign(mergedFiles, files);
    // A layer that is no longer part of this map must lose its chunk entries from
    // the manifest, or its files stay "referenced" and the sweep has nothing to do.
    // The reference lives in `base.layers`, so the set of live chunk paths is derived
    // from it rather than from whatever the old manifest happened to contain.
    const liveChunks = this.liveChunkPaths(base, files);
    for (const relative of Object.keys(mergedFiles)) {
      if (relative.startsWith(`${CHUNK_DIR}/`) && !liveChunks.has(relative)) {
        delete mergedFiles[relative];
      }
    }
    for (const relative of Object.keys(mergedFiles)) {
      const path = this.safeManifestPath(dir, relative);
      if (!(await this.fileExists(path))) delete mergedFiles[relative];
    }
    const visual = await this.readVisualArtifacts(dir, false);
    const manifest: MapManifest = {
      schema: 'dsh-map/manifest/1',
      map_id: base.id,
      version: base.version,
      status: base.meta.status,
      hash: base.hash,
      hash_profile: base.meta.hash_profile,
      hashes: {
        content: base.hash,
        visual: visual?.hash ?? null,
        files: filesHash(mergedFiles),
        freeze: base.meta.freeze_hash ?? null,
      },
      freeze_hash: base.meta.freeze_hash ?? null,
      source: base.meta.source,
      game: base.game,
      created_at: previous?.created_at ?? now,
      updated_at: now,
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      validation: previous?.validation,
      visual: previous?.visual,
      files: mergedFiles,
    };
    await this.writeAtomic(join(dir, 'meta.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    // Only now, with the new manifest on disk, is it safe to delete chunk files it
    // does not mention: before this point a failure would leave the map pointing at
    // chunks that had already been swept.
    await this.sweepOrphanChunks(dir, mergedFiles);
  }

  /**
   * The chunk paths a map's declared layers should have.
   *
   * Derived from `base.layers` rather than from the previous manifest, so dropping a
   * layer also drops its entries and the sweep can delete the files. Without this, a
   * removed layer kept its manifest entries, and the "delete files the manifest does
   * not mention" sweep had nothing to act on.
   *
   * @param base - map being written; only `layers` and `chunk` are read.
   * @param written - entries this save produced, used for the file name of each layer.
   * @returns the set of live `chunks/...` paths.
   */
  private liveChunkPaths(base: BaseMap, written: Record<string, string>): Set<string> {
    const live = new Set<string>();
    const [countX, countY] = base.chunk.count;
    const names: Array<[string, boolean]> = [
      ['walkable', base.layers.walkable !== undefined],
      ['solid', base.layers.solid !== undefined],
      ['ladders', base.layers.ladders !== undefined],
      ['terrain', base.layers.terrain !== undefined],
    ];
    for (const [layer, present] of names) {
      if (!present) continue;
      const file = layer === 'terrain' ? 'terrain.rle' : `${layer}.bin`;
      for (let cy = 0; cy < countY; cy++) {
        for (let cx = 0; cx < countX; cx++) {
          const relative = `${CHUNK_DIR}/${cx}_${cy}/${file}`;
          if (written[relative] !== undefined) live.add(relative);
        }
      }
    }
    return live;
  }

  /**
   * Delete chunk files the current manifest does not mention.
   *
   * Runs after `meta.json` is committed, so an interrupted save leaves extra files
   * rather than dangling references. `verify` reports orphans as a missing-file
   * mismatch only when they are *referenced*, so leftovers are harmless until the
   * next sweep.
   *
   * @param dir - map directory.
   * @param files - the manifest's file map.
   */
  private async sweepOrphanChunks(dir: string, files: Record<string, string>): Promise<void> {
    const chunkRoot = join(dir, CHUNK_DIR);
    if (!(await this.fileExists(chunkRoot))) return;
    for (const entry of await this.listDir(chunkRoot)) {
      if (!entry.isDirectory) continue;
      for (const inner of await this.listDir(join(chunkRoot, entry.name))) {
        const relative = `${CHUNK_DIR}/${entry.name}/${inner.name}`;
        if (files[relative] !== undefined) continue;
        await this.remove(join(dir, relative), { force: true });
      }
    }
  }

  async migrateLayout(
    id: string,
    options: { game?: string; gameName?: string; evidence?: string } = {},
  ): Promise<BaseMap> {
    const mapId = checkMapId(id);
    return this.withLock(mapId, async () => {
      const dir = this.dirFor(mapId);
      const basePath = join(dir, 'base.json');
      if (!(await this.fileExists(basePath))) {
        throw new MapStoreError('MAP_NOT_FOUND', `no base.json for map ${mapId}`);
      }
      let base: BaseMap;
      try {
        base = JSON.parse(await this.readText(basePath)) as BaseMap;
      } catch {
        throw new MapStoreError('MAP_INVALID', 'base.json is not valid JSON');
      }
      if (base.id !== mapId) {
        throw new MapStoreError('MAP_INVALID', `base.id ${String(base.id)} does not match directory ${mapId}`);
      }
      this.assertMapSize(base);
      if (base.meta.status === 'completed') {
        throw new MapStoreError('BASE_FROZEN', `map ${mapId} is completed and cannot be migrated`);
      }
      const [width, height] = base.coord.size;
      const readLayer = async (
        ref: NonNullable<BaseMap['layers']['walkable']>,
        file: string,
        label: string,
        decode: (buffer: Uint8Array, w: number, h: number) => Uint8Array,
      ): Promise<Uint8Array> => {
        if (ref.chunked === true && ref.path === CHUNK_DIR) {
          return this.readChunkedLayer(base, dir, file, label, decode);
        }
        const path = layerPath(dir, ref.path, label);
        if (!(await this.fileExists(path))) {
          throw new MapStoreError('FILE_MISSING', `${label} file missing: ${ref.path}`);
        }
        return decode(new Uint8Array(await this.readFile(path)), width, height);
      };

      const walkable = base.layers.walkable
        ? await readLayer(base.layers.walkable, 'walkable.bin', 'walkable', (buffer, w, h) =>
            decodeWalkable(buffer, w, h),
          )
        : undefined;
      const solid = base.layers.solid
        ? await readLayer(base.layers.solid, 'solid.bin', 'solid', (buffer, w, h) =>
            decodeWalkable(buffer, w, h),
          )
        : undefined;
      const terrain = base.layers.terrain
        ? await readLayer(base.layers.terrain, 'terrain.rle', 'terrain', (buffer, w, h) =>
            decodeRle(buffer, w * h),
          )
        : undefined;
      const ladders = base.layers.ladders
        ? await readLayer(base.layers.ladders, 'ladders.bin', 'ladders', (buffer, w, h) =>
            decodeWalkable(buffer, w, h),
          )
        : undefined;

      const oldGameName = typeof base.game === 'string' ? base.game : undefined;
      if (options.game !== undefined) {
        base.game = options.game;
      } else if (typeof base.game !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/.test(base.game)) {
        base.game = 'dsh_demo';
      }
      const ext = { ...(base.ext ?? {}) };
      ext.game = {
        name: options.gameName ?? oldGameName ?? base.name,
        migrated_from: oldGameName,
        evidence: options.evidence ?? 'migrate-layout',
      };
      base.ext = ext;

      if (base.layers.walkable) {
        base.layers.walkable = {
          ...base.layers.walkable,
          format: 'bitboard',
          path: CHUNK_DIR,
          chunked: true,
          stride: bitboardStride(base.chunk.size[0]),
        };
      }
      if (base.layers.solid) {
        base.layers.solid = {
          ...base.layers.solid,
          format: 'bitboard',
          path: CHUNK_DIR,
          chunked: true,
          stride: bitboardStride(base.chunk.size[0]),
        };
      }
      if (base.layers.terrain) {
        base.layers.terrain = {
          ...base.layers.terrain,
          format: 'rle',
          path: CHUNK_DIR,
          chunked: true,
        };
      }
      if (base.layers.ladders) {
        base.layers.ladders = {
          ...base.layers.ladders,
          format: 'bitboard',
          path: CHUNK_DIR,
          chunked: true,
          stride: bitboardStride(base.chunk.size[0]),
        };
      }
      base.version = Math.max(1, base.version + 1);
      base.meta.hash_profile = HASH_PROFILE;
      base.meta.verified_at = new Date().toISOString();
      ensureEntityAudit(base, {
        version: base.version,
        evidence: options.evidence ?? 'migrate-layout',
      });
      const layers = layersOf({ walkable, solid, terrain, ladders });
      base.hash = contentHash(base, layers, { profile: HASH_PROFILE });
      const issues = errorsOnly(validateBase(base, layers));
      if (issues.length > 0) {
        throw new MapStoreError('MAP_INVALID', formatIssues(issues));
      }
      await this.writeFiles(base, dir, layers);
      return base;
    });
  }

  async updateManifest(
    id: string,
    patch: {
      files?: Record<string, string>;
      validation?: Record<string, unknown>;
    },
  ): Promise<void> {
    const mapId = checkMapId(id);
    await this.withLock(mapId, async () => {
      const dir = this.dirFor(mapId);
      const manifest = (await this.readManifest(dir, mapId)) ?? {
        map_id: mapId,
        files: {},
        tool: { name: TOOL_NAME, version: TOOL_VERSION },
        updated_at: new Date().toISOString(),
      };
      manifest.files = { ...(manifest.files ?? {}), ...(patch.files ?? {}) };
      if (patch.validation !== undefined) manifest.validation = patch.validation;
      const visual = await this.readVisualArtifacts(dir, false);
      manifest.hashes = {
        content: manifest.hash,
        visual: visual?.hash ?? null,
        files: filesHash(manifest.files),
        freeze: manifest.freeze_hash ?? null,
      };
      manifest.updated_at = new Date().toISOString();
      await this.writeAtomic(join(dir, 'meta.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    });
  }
}
