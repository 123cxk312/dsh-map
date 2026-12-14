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
  HASH_PROFILE_EXCLUDE_AUDIT,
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
import type { BaseMap, BinaryLayers, FreezeAuthorization, Issue, LoadedMap, MapSummary } from './types.ts';

// Map ids are normally `^[a-z0-9][a-z0-9_]*$`. The one exception is the interpreted-map
// candidate namespace, which is written as `_interpret_*` so `--write-base` cannot collide with a
// real map name while the interpreter is under verification. The underscore must be followed by a
// letter, which keeps bare `_` and `__x` out.
const MAP_ID = /^(?:[a-z0-9]|_[a-z])[a-z0-9_]*$/;
const LAYER_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CRITICAL_FILES = new Set(['base.json', 'visual.json', 'visual.bin', 'vision.json']);

export interface StoreValidationOptions {
  allowLegacySchema?: boolean;
  verifyFiles?: 'none' | 'critical' | 'all';
  /** Migration-only: load a legacy map that still has a player in base/visual. */
  allowPlayerInStatic?: boolean;
  /**
   * Provenance for the version being written: the hash this base was rolled back from.
   *
   * `rollback` passes it; every other caller omits it, and `save` then records `null`. It cannot come from
   * `base.meta` because a caller re-saving a loaded map would otherwise carry a stale parent into a version
   * that was not rolled back from anything.
   */
  parentVersion?: string | null;
}

export interface MapStoreOptions {
  readonly safeFs?: SafeFs;
  readonly context?: AccessContext;
}

/** One reason `freeze()` would refuse right now. */
export interface FreezeBlocker {
  readonly code: string;
  /** Human-readable, and ends with a `Next:` when there is an action to take. */
  readonly message: string;
}

/** Options for {@link MapStore.freeze}. */
export interface FreezeOptions {
  allowLowConfidence?: boolean;
  allowUnresolved?: boolean;
  allowLimitedCoverage?: boolean;
  /**
   * Which channel authorised this freeze.
   *
   * Defaults to `library` — honest: a direct `store.freeze()` cannot know whether a human, a CLI flag or
   * another module called it. Callers that do know pass their own value; an RPC parameter never does.
   */
  authorization?: FreezeAuthorization;
}

/** Normalise an unknown throwable into a blocker, so a preview never itself throws. */
function asBlocker(error: unknown): FreezeBlocker {
  const typed = error as { code?: string; message?: string };
  return {
    code: typed.code ?? 'FREEZE_BLOCKED',
    message: typed.message ?? String(error),
  };
}

/**
 * The interpret freeze gates as data instead of throws.
 *
 * Extracted so the refusal text has exactly one source: `freezeBlockers()` previews it and
 * `assertInterpretAllowsFreeze()` throws the first entry. Two copies of these messages would drift, and
 * the settings page would start advertising a freeze that then fails with different wording.
 *
 * @param id - map id, for the message text.
 * @param base - the map being frozen; only `ext.interpret` is read.
 * @param hasProvenance - whether `interpret/provenance.bin` exists.
 * @returns every gate that would fire with no `--allow-*` set.
 */
function interpretGateFindings(id: string, base: BaseMap, hasProvenance: boolean): FreezeBlocker[] {
  const interpret = (base.ext?.interpret ?? undefined) as
    | {
        low_confidence_cells?: number;
        unresolved_components?: number;
        frames_covered?: number;
        provenance?: string;
        report?: string;
      }
    | undefined;
  if (interpret === undefined) return [];

  const findings: FreezeBlocker[] = [];
  if (!hasProvenance) {
    findings.push({
      code: 'INTERPRET_PROVENANCE_MISSING',
      message:
        `map ${id} declares interpret provenance but ${join('interpret', 'provenance.bin')} is absent; ` +
        `re-run emitBase (Next: mapforge interpret ... --write-base)`,
    });
  }

  const lowConfidence = Number(interpret.low_confidence_cells ?? 0);
  if (lowConfidence > 0) {
    findings.push({
      code: 'INTERPRET_LOW_CONFIDENCE',
      message:
        `map ${id} has ${String(lowConfidence)} low-confidence cells; freeze refuses by default ` +
        `(Next: mapforge freeze ${id} --allow-low-confidence, which writes an audit entry)`,
    });
  }

  const unresolved = Number(interpret.unresolved_components ?? 0);
  if (unresolved > 0) {
    findings.push({
      code: 'INTERPRET_UNRESOLVED',
      message:
        `map ${id} has ${String(unresolved)} unresolved components; freeze refuses by default ` +
        `(Next: mapforge freeze ${id} --allow-unresolved)`,
    });
  }

  const framesCovered = Number(interpret.frames_covered ?? 1);
  if (framesCovered < 0.6) {
    findings.push({
      code: 'INTERPRET_LIMITED_COVERAGE',
      message:
        `map ${id} was independently verified on ${(framesCovered * 100).toFixed(1)}% of its frames; ` +
        `freeze refuses below 60% (Next: mapforge freeze ${id} --allow-limited-coverage)`,
    });
  }

  return findings;
}

export interface MapListResult {
  readonly maps: MapSummary[];
  readonly degraded: boolean;
  /** Directories that look like maps but have no base.json; they are not errors. */
  readonly ignored?: readonly string[];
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

/** Header of one stored version snapshot; enough to offer it as a rollback target. */
export interface VersionSnapshotHeader {
  readonly version: number;
  readonly hash: string;
  readonly freeze_hash: string | null;
  readonly status: string;
  readonly saved_at: string | null;
}

/** A stored version snapshot, with the layer bytes needed to replay it. */
export interface VersionSnapshot {
  readonly base: BaseMap;
  readonly walkable?: Uint8Array;
  readonly solid?: Uint8Array;
  readonly terrain?: Uint8Array;
  readonly ladders?: Uint8Array;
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
const TOOL_VERSION = '0.2.0';
const CHUNK_DIR = 'chunks';
/** Snapshot schema. Fixed on purpose: readers of old snapshots must not follow `schema.ts` as it evolves. */
const VERSION_SNAPSHOT_SCHEMA = 'dsh-map/version/1';
/** How many snapshots one map keeps. Five covers "undo the last few edits" without unbounded growth. */
const VERSION_SNAPSHOT_KEEP = 5;
const LEGACY_LAYER_FILES = ['walkable.bin', 'solid.bin', 'terrain.rle'] as const;

/**
 * Whether two bases differ only in the fields a save is allowed to rewrite on its own.
 *
 * Version comparison alone is not enough to decide whether to bump: `contentHash` deliberately ignores
 * `version`, `hash`, `meta`, and the dependency fields, so two bases can hash the same while genuinely
 * different (a renamed map, a changed asset reference). Comparing the stored shape after dropping exactly
 * those fields answers "would a reader see a different map?".
 *
 * `version` and `hash` are derived bookkeeping; `meta` is rewritten unconditionally by `save`, so treating it
 * as a difference would make every save look like a change.
 *
 * @param a - the base being written.
 * @param b - the base currently on disk.
 * @returns true when the two are indistinguishable apart from version, hash and meta.
 */
function sameStoredBase(a: BaseMap, b: BaseMap): boolean {
  const strip = (value: BaseMap): string => {
    const copy = structuredClone(value) as unknown as Record<string, unknown>;
    delete copy.version;
    delete copy.hash;
    delete copy.meta;
    return JSON.stringify(copy);
  };
  return strip(a) === strip(b);
}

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
    } catch (error) {
      // A read that fails for another reason (permission, hard-link policy, I/O) is
      // not a malformed file. MAP_INVALID here sends the reader hunting for a JSON
      // problem that does not exist.
      if (error instanceof SyntaxError) {
        throw new MapStoreError('MAP_INVALID', `base.json is not valid JSON: ${error.message}`);
      }
      throw error;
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
    // `parentVersion` belongs to `save`, not to `loadUnlocked`; passing it down would only be noise.
    const { parentVersion, ...loadOptions } = options;
    const previous = (await this.exists(base.id))
      ? await this.loadUnlocked(base.id, {
          ...loadOptions,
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
    // A draft is not authorised to freeze: carrying the previous channel forward would make a fresh draft
    // look reviewed. `meta` is reset as a group for exactly this reason.
    next.meta.freeze_authorization = null;
    // Provenance is opt-in: only `rollback` names a parent, and it does so through `options.parentVersion`
    // rather than through `base.meta`, because a caller that re-saves a loaded base must not inherit the old
    // parent by accident. Any `parent_version` already present on the input is therefore dropped here.
    next.meta.parent_version = options.parentVersion ?? null;
    // Refuse rather than downgrade: `hash/3` maps cannot be written yet, and silently rewriting the profile to
    // `/2` would store a hash computed under a different domain than the one the caller asked for.
    if (hashProfileOf(next) === HASH_PROFILE_EXCLUDE_AUDIT) {
      throw new MapStoreError(
        'HASH_PROFILE_UNSUPPORTED',
        `map ${next.id} declares ${HASH_PROFILE_EXCLUDE_AUDIT}; the write path only produces ${HASH_PROFILE} ` +
          `(Next: omit meta.hash_profile, or hash it yourself with contentHash({ profile }))`,
      );
    }
    next.meta.hash_profile = HASH_PROFILE;
    delete next.meta.visual_hash;
    // Version is decided after the content hash is known (see the assignment below). Setting it here would
    // mean comparing against a hash that has not been computed yet.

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
    // A version only advances when the stored map actually changed. "Changed" is content hash *or* stored
    // shape: the hash ignores `name` / `dependencies` / `assets`, and those are real edits a reader can see.
    // `meta` is excluded because `save` rewrites it unconditionally, so counting it would make every save a
    // version bump again — the behaviour this replaces.
    //
    // Both branches use `Math.max(next.version, …)`, so a caller passing a larger version (rollback does) keeps
    // it; the rule decides the floor, never lowers what the caller asked for.
    if (previous === undefined) {
      next.version = Math.max(1, next.version);
    } else if (previous.base.hash === next.hash && sameStoredBase(next, previous.base)) {
      next.version = Math.max(next.version, previous.base.version);
    } else {
      next.version = Math.max(next.version, previous.base.version + 1);
    }
    // Snapshot the version being replaced, and do it here: `writeFiles` below overwrites `chunks/` in place, so
    // anything captured after it would store the new bytes under the old hash.
    if (previous !== undefined && previous.base.hash !== next.hash) {
      await this.writeVersionSnapshot(previous, dir);
    }
    const issues = errorsOnly(validateBase(next, { walkable, solid, terrain, ladders }));
    if (issues.length > 0) {
      throw new MapStoreError('MAP_INVALID', formatIssues(issues));
    }

    await this.writeFiles(next, dir, { walkable, solid, terrain, ladders });
    return next;
  }

  /**
   * Everything that would stop `freeze()` right now, without freezing.
   *
   * Read-only and never throws: a settings page that 500s because a map is broken is useless exactly when
   * somebody is trying to diagnose it. The order matches {@link freeze}, so the first entry is the error a
   * freeze would raise.
   *
   * @param id - map id.
   * @returns every blocker with no allowance applied; empty means the freeze would proceed.
   */
  async freezeBlockers(id: string): Promise<FreezeBlocker[]> {
    const mapId = checkMapId(id);
    return this.withLock(mapId, async () => {
      let loaded: LoadedMap;
      try {
        loaded = await this.loadUnlocked(mapId, { verifyFiles: 'critical' });
      } catch (error) {
        return [asBlocker(error)];
      }
      if (loaded.base.meta.status === 'completed') {
        return [{ code: 'ALREADY_FROZEN', message: `map ${mapId} is already completed` }];
      }

      const found: FreezeBlocker[] = [];
      try {
        await this.assertValidationAllowsFreeze(mapId, loaded);
      } catch (error) {
        found.push(asBlocker(error));
      }
      if (loaded.base.ext?.interpret !== undefined) {
        const provenance = await this.safeFs.tryReadFile({
          path: join(this.dirFor(mapId), 'interpret', 'provenance.bin'),
          mode: 'read',
          purpose: 'map',
        });
        found.push(...interpretGateFindings(mapId, loaded.base, provenance !== undefined));
      }
      return found;
    });
  }

  async freeze(
    id: string,
    by = 'mapforge',
    options: FreezeOptions = {},
  ): Promise<BaseMap> {
    const mapId = checkMapId(id);
    return this.withLock(mapId, () => this.freezeUnlocked(mapId, by, options));
  }

  private async freezeUnlocked(
    id: string,
    by: string,
    options: FreezeOptions = {},
  ): Promise<BaseMap> {
    const loaded = await this.loadUnlocked(id, { verifyFiles: 'critical' });
    if (loaded.base.meta.status === 'completed') {
      throw new MapStoreError('ALREADY_FROZEN', `map ${id} is already completed`);
    }
    await this.assertValidationAllowsFreeze(id, loaded);
    await this.assertInterpretAllowsFreeze(id, loaded, options);
    const base = loaded.base;
    // Same refusal as `save`: freezing would stamp `/2` onto a map whose hash was computed as `/3`, leaving
    // `base.hash` and the profile disagreeing for an artefact that can never be recomputed.
    if (hashProfileOf(base) === HASH_PROFILE_EXCLUDE_AUDIT) {
      throw new MapStoreError(
        'HASH_PROFILE_UNSUPPORTED',
        `map ${id} declares ${HASH_PROFILE_EXCLUDE_AUDIT}; freeze only completes ${HASH_PROFILE} maps`,
      );
    }
    base.meta.hash_profile = HASH_PROFILE;
    base.meta.status = 'completed';
    base.meta.completed_at = new Date().toISOString();
    base.meta.completed_by = by;
    // The authorisation channel is written HERE, with the freeze, so a completed map always says how it
    // was authorised. `library` is the honest default: a direct `store.freeze()` cannot know who called.
    base.meta.freeze_authorization = options.authorization ?? 'library';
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
    const ignored: string[] = [];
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
      // A leftover log directory (a typo once created `<typo>/log/tokens.jsonl`)
      // is not a broken map. Degrading the whole store for it made every later
      // list/overview/selfcheck report a failure that did not exist.
      if (!(await this.fileExists(join(this.root, entry.name, 'base.json')))) {
        ignored.push(entry.name);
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
      ...(ignored.length === 0 ? {} : { ignored }),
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
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new MapStoreError(
        'MAP_INVALID',
        `meta.json is not valid JSON for map ${id}: ${error.message}`,
      );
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
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new MapStoreError('VISUAL_INVALID', `visual.json is not valid JSON: ${error.message}`);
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
      // Rehashing a `/3` map would recompute a `/2` hash over its content and rewrite the profile, which is the
      // same silent downgrade `save` refuses.
      if (hashProfileOf(base) === HASH_PROFILE_EXCLUDE_AUDIT) {
        throw new MapStoreError(
          'HASH_PROFILE_UNSUPPORTED',
          `map ${mapId} declares ${HASH_PROFILE_EXCLUDE_AUDIT}; rehash only produces ${HASH_PROFILE}`,
        );
      }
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
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new MapStoreError('MAP_INVALID', `base.json is not valid JSON: ${error.message}`);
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

  /**
   * Refuse to freeze an interpreted map whose own report says it is not ready.
   *
   * Three separate facts, because they fail for different reasons and a caller needs to know which one:
   *
   * - **Provenance must exist.** A map that declares provenance but has no `provenance.bin` has lost the
   *   per-cell record of what each cell was measured from. Freezing it would create an immutable map
   *   whose cells cannot be traced back to any frame.
   * - **Low confidence blocks.** On this capture 2532 of 4015 cells are guesses. D3 says a map that is
   *   mostly guesses must not be frozen without someone saying so out loud.
   * - **Limited coverage blocks.** G21 fails at `frames_covered = 0.2619`: the independent check saw 26%
   *   of the frames. A map verified on a quarter of its frames is a different artefact from one verified
   *   on all of them, and the difference has to be acknowledged rather than averaged away.
   *
   * Each is bypassable, but only by a named flag, and every bypass is recorded. A gate that can be passed
   * silently is not a gate.
   *
   * A map with no `ext.interpret` is not an interpreted map and is left alone: this is a check on this
   * pipeline's output, not a new condition on every map in the repository.
   *
   * @param id - map id, for messages and paths.
   * @param loaded - the map as loaded, whose `ext.interpret` drives every check.
   * @param options - the three explicit allowances, all defaulting to false.
   */
  private async assertInterpretAllowsFreeze(
    id: string,
    loaded: LoadedMap,
    options: FreezeOptions,
  ): Promise<void> {
    const interpret = (loaded.base.ext?.interpret ?? undefined) as
      | {
          low_confidence_cells?: number;
          unresolved_components?: number;
          frames_covered?: number;
          provenance?: string;
          report?: string;
        }
      | undefined;
    if (interpret === undefined) return;

    const dir = this.dirFor(id);

    const provenancePath = join(dir, 'interpret', 'provenance.bin');
    const provenance = await this.safeFs.tryReadFile({
      path: provenancePath,
      mode: 'read',
      purpose: 'map',
    });

    // One source for the refusal text: the preview a settings page shows and the error a freeze throws are
    // the same list. Two copies would drift, and the page would start promising a freeze that then fails.
    const findings = interpretGateFindings(id, loaded.base, provenance !== undefined);
    const first = findings.find(
      (blocker) =>
        (blocker.code !== 'INTERPRET_LOW_CONFIDENCE' || options.allowLowConfidence !== true) &&
        (blocker.code !== 'INTERPRET_UNRESOLVED' || options.allowUnresolved !== true) &&
        (blocker.code !== 'INTERPRET_LIMITED_COVERAGE' || options.allowLimitedCoverage !== true),
    );
    if (first !== undefined) throw new MapStoreError(first.code, first.message);

    // Record every allowance that was actually needed. Writing only when a flag was used keeps the audit
    // free of entries that say "nothing was bypassed" for maps that need no bypass at all.
    const lowConfidence = Number(interpret.low_confidence_cells ?? 0);
    const unresolved = Number(interpret.unresolved_components ?? 0);
    const framesCovered = Number(interpret.frames_covered ?? 1);
    if (lowConfidence > 0 && options.allowLowConfidence === true) {
      this.recordInterpretAllowance('INTERPRET_LOW_CONFIDENCE', `low_confidence_cells=${String(lowConfidence)}`);
    }
    if (unresolved > 0 && options.allowUnresolved === true) {
      this.recordInterpretAllowance('INTERPRET_UNRESOLVED', `unresolved_components=${String(unresolved)}`);
    }
    if (framesCovered < 0.6 && options.allowLimitedCoverage === true) {
      this.recordInterpretAllowance('INTERPRET_LIMITED_COVERAGE', `frames_covered=${String(framesCovered)}`);
    }
  }

  /** Write one freeze-allowance line to the audit sink, so a bypass is never silent. */
  private recordInterpretAllowance(code: string, reason: string): void {
    // `FsErrorCode` has no interpret-specific members, and inventing one would make the audit claim a
    // filesystem denial that did not happen. The gate's own code travels in `rootLabel`, which the sink
    // copies verbatim: `relative` is rewritten from the resolved path by the file-operation logger, so a
    // caller cannot rely on it surviving as written.
    this.safeFs.record({
      level: 'warn',
      tool: this.context?.toolName,
      callId: this.context?.callId,
      op: 'write',
      decision: 'degrade',
      root: this.root,
      rootLabel: `${code} ${reason}`,
    });
  }

  /** Root of a map's version snapshots. */
  private versionsDir(dir: string): string {
    return join(dir, 'versions');
  }

  /**
   * Directory/file name for a snapshot: the hash without its `sha256:` prefix.
   *
   * The prefix cannot appear in a filename. On Windows a colon is an alternate-data-stream separator, so
   * `versions/sha256:abc.json` is not merely awkward — the security layer rejects it outright
   * (`policy.ts` `FS_UNSUPPORTED_PATH`), and a native write would either fail or merge two snapshots into one
   * file. Hex is also self-checking: the name must agree with `snapshot.hash`.
   *
   * @param hash - a `sha256:<64 lowercase hex>` string.
   * @returns the 64-character hex body.
   */
  private snapshotHex(hash: string): string {
    if (typeof hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(hash)) {
      throw new MapStoreError('SNAPSHOT_INVALID', `not a sha256 hash: ${String(hash)}`);
    }
    return hash.slice('sha256:'.length);
  }

  /**
   * Copy the previous version of a map aside before `writeFiles` overwrites it.
   *
   * Timing is the whole point: `writeFiles` overwrites `chunks/` in place and does not clear the directory, so
   * a snapshot taken afterwards would record the *new* bytes under the *old* hash. That is why this runs
   * between the new hash being computed and the write.
   *
   * Only `saveUnlocked` calls this. `freeze` re-stamps one existing version (no history is being replaced),
   * `rehash` recomputes a hash for the same bytes, and `migrateLayout` rewrites a layout. None of them destroys
   * a recoverable version, so none of them earns a snapshot — do not add them.
   *
   * @param previous - the map as loaded before this save, with its hash recomputed by `loadUnlocked`.
   * @param dir - map directory.
   */
  private async writeVersionSnapshot(previous: LoadedMap, dir: string): Promise<void> {
    // A `/1` map's hash lives in a different domain. Replaying its content through `save` would upgrade it to
    // `/2` and produce a different hash, i.e. a snapshot that looks restorable but is not. Record the refusal
    // instead of writing a misleading copy.
    if (hashProfileOf(previous.base) !== HASH_PROFILE) {
      this.recordInterpretAllowance(
        'SNAPSHOT_PROFILE_UNSUPPORTED',
        `version ${String(previous.base.version)} is ${String(previous.base.meta.hash_profile)}; snapshots are only written for ${HASH_PROFILE}`,
      );
      return;
    }
    const hex = this.snapshotHex(previous.base.hash);
    const root = this.versionsDir(dir);
    const snapshotDir = join(root, hex);
    await this.mkdir(join(snapshotDir, CHUNK_DIR));

    // Copy only the layers the map actually declares: an absent layer must stay absent, or the replay would
    // invent bytes that the original hash never covered.
    const [countX, countY] = previous.base.chunk.count;
    const layerFiles: Array<[string, boolean]> = [
      ['walkable.bin', previous.base.layers.walkable !== undefined],
      ['solid.bin', previous.base.layers.solid !== undefined],
      ['terrain.rle', previous.base.layers.terrain !== undefined],
      ['ladders.bin', previous.base.layers.ladders !== undefined],
    ];
    for (const [file, present] of layerFiles) {
      if (!present) continue;
      for (let cy = 0; cy < countY; cy++) {
        for (let cx = 0; cx < countX; cx++) {
          const source = this.chunkedLayerPath(dir, cx, cy, file);
          if (!(await this.fileExists(source))) continue;
          const bytes = await this.readFile(source);
          await this.writeAtomic(this.chunkedLayerPath(snapshotDir, cx, cy, file), bytes);
        }
      }
    }

    const snapshot = {
      schema: VERSION_SNAPSHOT_SCHEMA,
      map_id: previous.base.id,
      version: previous.base.version,
      hash: previous.base.hash,
      visual_hash: previous.base.meta.visual_hash ?? null,
      freeze_hash: previous.base.meta.freeze_hash ?? null,
      status: previous.base.meta.status,
      saved_at: new Date().toISOString(),
      base: previous.base,
    };
    await this.writeAtomic(join(root, `${hex}.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
    await this.pruneVersionSnapshots(dir);
  }

  /**
   * Keep only the newest snapshots for a map.
   *
   * Order is `version` descending, then `hash` ascending. The tie-break is plain string comparison, not
   * `localeCompare`: locale rules differ between hosts, and a retention policy that keeps a different five
   * files on a German machine than on an English one is not a policy.
   *
   * @param dir - map directory.
   * @param keep - how many snapshots to retain.
   */
  private async pruneVersionSnapshots(dir: string, keep = VERSION_SNAPSHOT_KEEP): Promise<void> {
    const root = this.versionsDir(dir);
    if (!(await this.fileExists(root))) return;
    const entries = await this.listDir(root);
    const records: Array<{ hex: string; version: number }> = [];
    for (const entry of entries) {
      if (entry.isDirectory || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
      const payload = await this.tryReadFile(join(root, entry.name));
      if (payload === undefined) continue;
      try {
        const parsed = JSON.parse(payload.toString('utf8')) as { version?: unknown };
        records.push({
          hex: entry.name.slice(0, -'.json'.length),
          version: typeof parsed.version === 'number' ? parsed.version : 0,
        });
      } catch {
        continue;
      }
    }
    records.sort((a, b) => (b.version - a.version) || (a.hex < b.hex ? -1 : a.hex > b.hex ? 1 : 0));
    for (const stale of records.slice(keep)) {
      await this.remove(join(root, `${stale.hex}.json`), { force: true });
      await this.remove(join(root, stale.hex), { recursive: true, force: true });
    }
  }

  private async tryReadFile(path: string): Promise<Buffer | undefined> {
    return this.safeFs.tryReadFile({
      path,
      mode: 'read',
      purpose: 'map',
      ...this.contextFields(),
    });
  }

  /**
   * Snapshot headers for a map, newest first.
   *
   * Headers only: a caller deciding what to offer as a rollback target does not need the chunk bytes.
   * Corrupt entries are skipped rather than thrown, because one bad file must not hide the rest.
   *
   * @param id - map id.
   * @returns up to 10 snapshot headers.
   */
  async versionSnapshots(id: string): Promise<VersionSnapshotHeader[]> {
    const mapId = checkMapId(id);
    const root = this.versionsDir(this.dirFor(mapId));
    if (!(await this.fileExists(root))) return [];
    const entries = await this.listDir(root);
    const out: VersionSnapshotHeader[] = [];
    for (const entry of entries) {
      if (entry.isDirectory || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
      const payload = await this.tryReadFile(join(root, entry.name));
      if (payload === undefined) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      const hex = entry.name.slice(0, -'.json'.length);
      if (parsed.schema !== VERSION_SNAPSHOT_SCHEMA) continue;
      if (parsed.map_id !== mapId) continue;
      if (typeof parsed.hash !== 'string' || parsed.hash.slice('sha256:'.length) !== hex) continue;
      if (typeof parsed.version !== 'number') continue;
      out.push({
        version: parsed.version,
        hash: parsed.hash,
        freeze_hash: typeof parsed.freeze_hash === 'string' ? parsed.freeze_hash : null,
        status: typeof parsed.status === 'string' ? parsed.status : 'draft',
        saved_at: typeof parsed.saved_at === 'string' ? parsed.saved_at : null,
      });
    }
    out.sort((a, b) => (b.version - a.version) || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
    return out.slice(0, 10);
  }

  /**
   * Read a snapshot back, including the layer bytes needed to replay it.
   *
   * Deliberately not validated through `validateSchema`: a snapshot wraps a historical base, and refusing to
   * read one because the current schema moved on would make exactly the old versions it exists to preserve
   * unreadable. Structural checks are local and defensive; anything unexpected yields `undefined`.
   *
   * @param id - map id.
   * @param targetHash - the hash the snapshot must carry.
   * @returns the stored base plus its layers, or `undefined` when no valid snapshot exists.
   */
  async readVersionSnapshot(id: string, targetHash: string): Promise<VersionSnapshot | undefined> {
    const mapId = checkMapId(id);
    let hex: string;
    try {
      hex = this.snapshotHex(targetHash);
    } catch {
      return undefined;
    }
    const dir = this.dirFor(mapId);
    const payload = await this.tryReadFile(join(this.versionsDir(dir), `${hex}.json`));
    if (payload === undefined) return undefined;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    if (parsed.schema !== VERSION_SNAPSHOT_SCHEMA) return undefined;
    if (parsed.map_id !== mapId) return undefined;
    if (parsed.hash !== targetHash) return undefined;
    const base = parsed.base as BaseMap | undefined;
    if (base === undefined || base === null || typeof base !== 'object') return undefined;
    if (base.id !== mapId) return undefined;

    const snapshotDir = join(this.versionsDir(dir), hex);
    const walkable = await this.readWalkable(base, snapshotDir);
    const solid = await this.readSolid(base, snapshotDir);
    const terrain = await this.readTerrain(base, snapshotDir);
    const ladders = await this.readLadders(base, snapshotDir);
    return {
      base,
      ...(walkable === undefined ? {} : { walkable }),
      ...(solid === undefined ? {} : { solid }),
      ...(terrain === undefined ? {} : { terrain }),
      ...(ladders === undefined ? {} : { ladders }),
    };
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
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new MapStoreError('MAP_INVALID', `base.json is not valid JSON: ${error.message}`);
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
      // Layout migration rewrites the hash, so it inherits `save`'s refusal for the same reason.
      if (hashProfileOf(base) === HASH_PROFILE_EXCLUDE_AUDIT) {
        throw new MapStoreError(
          'HASH_PROFILE_UNSUPPORTED',
          `map ${id} declares ${HASH_PROFILE_EXCLUDE_AUDIT}; migrate-layout only produces ${HASH_PROFILE}`,
        );
      }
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
