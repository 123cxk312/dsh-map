#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import type { DynActor, DynState } from '../core/hash/types.ts';
import { createSafeFs, resolveSecurityConfig } from '../security/index.ts';
import type { RootGrant, SafeFs } from '../security/index.ts';
import { generateFixture } from '../fixtures/generate.ts';
import type { FixtureKind } from '../fixtures/generate.ts';
import { importFile } from '../import/index.ts';
import type { ImportFormat } from '../import/index.ts';
import { deriveCalibration, describeCalibration } from '../map/calibrate.ts';
import { finalizeMap } from '../map/deliverables.ts';
import { applyDerived, deriveMap, loadRegionOverrides } from '../map/derive.ts';
import { migratePlayerToDyn } from '../map/dyn-migrate.ts';
import {
  actorFactSource,
  actorOrigin,
  applyDynUpdates,
  evaluateDynActors,
  type DynFactView,
  type DynUpdate,
} from '../map/dyn-facts.ts';
import { loadDynState, updateDynState, verifyDyn, writeDynState } from '../map/dyn-store.ts';
import {
  archiveSqliteDynState,
  exportDynToJson,
  listSqliteDynConflicts,
  migrateDynToSqlite,
} from '../map/dyn-sqlite.ts';
import { sweepDynState } from '../map/dyn-sweep.ts';
import { demoteDynActor, promoteDynActor } from '../map/dyn-promote.ts';
import { candidateFromActor, evaluateDynCandidate } from '../map/dyn-gates.ts';
import { sha256 } from '../map/hash.ts';
import {
  appendLog,
  compressLog,
  listLogEvents,
  listLogSegments,
  loadLogEvents,
  rotateLog,
  tailLogEvents,
  verifyLog,
} from '../map/log-store.ts';
import { computeLogMetrics } from '../map/log-metrics.ts';
import { layersOf } from '../map/layers.ts';
import { replayLog } from '../map/log-replay.ts';
import {
  applyLogRetention,
  dailyLogBuckets,
  scanLogPrivacy,
} from '../map/log-retention.ts';
import {
  archiveLogDays,
  listDaySummaries,
  summariseMetrics,
} from '../map/log-archive.ts';
import { repairLog } from '../map/log-repair.ts';
import { LOG_EVENT_TYPES, type LogEventType, type LogSource } from '../map/log.ts';
import { writePreviewArtifacts } from '../map/preview-image.ts';
import { MapStore, MapStoreError } from '../map/store.ts';
import { computePlatformRoute } from '../nav/platform.ts';
import { computeRoute } from '../nav/route.ts';
import { experienceSummary, learnFromTraversal } from '../nav/experience.ts';
import {
  loadExperienceFor,
  maintainExperience,
  writeExperience,
} from '../map/experience-store.ts';
import { MapIndex } from '../query/index.ts';
import { buildRenderFrame } from '../view/frame.ts';
import { renderViewerHtml } from '../view/html.ts';
import { resolveViewId } from '../view/project.ts';
import { frameToSvg } from '../view/svg.ts';
import type { RenderViewId } from '../view/types.ts';
import { runValidationReport } from '../map/validation-report.ts';
import { mergeVarSet } from '../map/merge.ts';
import {
  listVarIds,
  loadActiveVarSet,
  loadAllVars,
  loadVar,
  writeVar,
} from '../map/var-store.ts';
import {
  varSetHash,
  parseVarContext,
  parseVarPatch,
  type VarEntityGroup,
  type VarScope,
  type VarSet,
  type VarWhen,
} from '../map/var.ts';
import { writeVarPreview } from '../map/var-preview.ts';
import {
  buildMapSetManifest,
  loadMapSetManifest,
  loadMapSetSpec,
  verifyMapSet,
  writeMapSetManifest,
} from '../map/manifest.ts';
import type { BaseMap, FreezeAuthorization, LoadedMap, Pos } from '../map/types.ts';
import { refreshMapSetAfterFreeze } from '../map/mapset-refresh.ts';
import { mapSetPath } from '../map/manifest-store.ts';
import { formatIssues, validateBase } from '../map/validate.ts';
import { buildVisionMapFromVideo } from '../vision/index.ts';
import type { CropSpec, OriginSpec, TileLabel, TileSize, VisionConfig } from '../vision/types.ts';
import { buildImageMap, parseCharacterSeeds } from '../image/build.ts';
import { interpretFrames } from '../image/interpret/pipeline.ts';
import { writeInterpretReport } from '../image/interpret/report.ts';
import { emitBase } from '../image/interpret/emit-base.ts';
import { checkWriteTargets } from './write-base-guard.ts';

const HELP = `mapforge - dsh-map BASE tool

Usage:
  mapforge init <id> [--preset empty|maze|rooms|choke] [--width N] [--height N]
                     [--seed N] [--name S] [--game S] [--freeze] [--out DIR]

  mapforge import <file> --id <id> [--name S] [--game S] [--format csv|json|tmx|ldtk]
                        [--walkable-mode solid|open] [--level ID] [--freeze] [--out DIR]

  mapforge build-image --id <id> [--input DIR] [--pattern GLOB] [--stitched FILE]
                       [--name S] [--game S] [--tile auto|N]
                       [--characters "C1:player:7,6;C2:npc:screen:510,447"]
                       [--no-characters] [--no-crop] [--dedup 0|50-100] [--source-scale N]
                       [--max-shift N] [--freeze] [--out DIR]

  mapforge vision <video> --id <id> [--name S] [--game S]
                      [--crop WxH+X+Y] [--tile WxH] [--origin X,Y]
                      [--fps N] [--hud-rows N] [--height N]
                      [--min-confidence N] [--max-shift N]
                      [--jump-height N] [--jump-distance N] [--overrides PATH]
                      [--ffmpeg PATH] [--freeze] [--no-preview] [--out DIR]

  mapforge calibrate <id> [--all] [--dry-run] [--out DIR]
  mapforge interpret <dir> [--id S] [--tile N] [--dedupe] [--out DIR] [--json] [--report-on-refused]
                        [--write-base --maps-root DIR [--replace] [--name S] [--game S]]
                        (report goes to --out; --write-base stores a BASE under --maps-root, which is
                         required and must be outside this repository — including its maps/ subdirs)
  mapforge migrate-layout <id> [--all] [--game ID] [--game-name S] [--out DIR]
  mapforge derive <id> [--all] [--out DIR]
  mapforge finalize <id> [--all] [--out DIR]
  mapforge verify <id>|--all [--expect HASH] [--field content|visual|files|freeze] [--files] [--json] [--strict-validation] [--out DIR]
  mapforge verify <id> --dyn [--json] [--out DIR]
  mapforge verify --set ID [--manifest PATH] [--json] [--out DIR]
  mapforge dyn migrate <id> [--to sqlite] [--json] [--out DIR]   (omit --to: player → DYN)
  mapforge dyn export <id> --to json [--json] [--out DIR]
  mapforge dyn archive <id> [--clear] [--reason S] [--json] [--out DIR]
  mapforge dyn conflicts <id> [--limit N] [--json] [--out DIR]
  mapforge dyn verify <id> [--json] [--out DIR]
  mapforge dyn show <id> [--at T] [--json] [--out DIR]
  mapforge dyn list <id> [--at T] [--json] [--out DIR]
  mapforge dyn set <id> <actor> --file PATH [--add] [--backend json|sqlite] [--expected-rev N] [--expected-version N] [--out DIR]
  mapforge dyn move <id> <actor> <x,y> [--expected-rev N] [--expected-version N] [--out DIR]
  mapforge dyn remove <id> <actor> [--expected-rev N] [--expected-version N] [--out DIR]
  mapforge dyn apply <id> --file PATH [--expected-rev N] [--out DIR]
  mapforge dyn expire <id> [--at T] [--out DIR]
  mapforge dyn sweep <id> [--at T] [--json] [--out DIR]
  mapforge dyn candidates <id> [--at T] [--json] [--out DIR]
  mapforge dyn promote <id> <actor> --var ID --when JSON|--when-file PATH [--scope quest|save] [--group GROUP] [--priority N] [--name NAME] [--out DIR]
  mapforge dyn demote <id> <actor> [--expected-rev N] [--at T] [--json] [--out DIR]
  mapforge dyn upgrade <id> [--out DIR]
  mapforge nav learn <id> --file PATH [--time N] [--risk N] [--ok|--fail] [--source S] [--out DIR]
  mapforge nav experience <id> [--prune] [--json] [--out DIR]
  mapforge log append <map_id> --type TYPE [--source S] [--actor A] [--session S] [--t T] [--payload JSON|--payload-file PATH] [--out DIR]
  mapforge log list <map_id> [--type TYPE] [--since T] [--until T] [--after-seq N] [--limit N] [--json] [--out DIR]
  mapforge log tail <map_id> [--limit N] [--json] [--out DIR]
  mapforge log replay <map_id> [--at T] [--context JSON|--context-file PATH] [--from REF --to REF] [--json] [--out DIR]
  mapforge log metrics <map_id> [--json] [--out DIR]
  mapforge log rotate <map_id> [--json] [--out DIR]
  mapforge log compress <map_id> [--keep N] [--json] [--out DIR]
  mapforge log segments <map_id> [--json] [--out DIR]
  mapforge log verify <map_id> [--json] [--out DIR]
  mapforge log privacy <map_id> [--json] [--out DIR]
  mapforge log retention <map_id> [--keep-days N] [--max-mb N] [--min-segments N] [--json] [--out DIR]
mapforge log repair <map_id> [--apply] [--json] [--out DIR]
  mapforge log days <map_id> [--json] [--out DIR]
  mapforge log archive <map_id> [--keep-days N] [--keep-parts N] [--json] [--out DIR]
  mapforge log summaries <map_id> [--json] [--out DIR]
  mapforge var list <map_id> [--json] [--out DIR]
  mapforge var show <map_id> <var_id> [--out DIR]
  mapforge var write <map_id> <var_id> --file PATH [--out DIR]
  mapforge var validate <map_id> [--var ID] [--context JSON|--context-file PATH] [--json] [--out DIR]
  mapforge var hash <map_id> [--context JSON|--context-file PATH] [--json] [--out DIR]
  mapforge var preview <map_id> <var_id> [--context JSON|--context-file PATH] [--scale N] [--json] [--out DIR]
  mapforge manifest build [--set ID] [--spec PATH] [--json] [--no-write] [--out DIR]
  mapforge manifest verify [--set ID] [--manifest PATH] [--json] [--out DIR]
  mapforge rehash <id> [--all] [--dry-run] [--out DIR]
  mapforge validate <id> [--out DIR]
  mapforge freeze <id> [--by S] [--allow-low-confidence] [--allow-unresolved]
                     [--allow-limited-coverage] [--out DIR]
                     (freezing rebuilds <out>/mapset.json so manifest verify stays valid)
  mapforge view <id> [--view top_down|isometric|hex|side_view|grid_fp|point_click] [--scale N] [--padding N]
                       [--from REF --to REF] [--at T] [--svg|--json] [--out DIR]
  mapforge viewer <id> [--view ID] [--scale N] [--padding N] [--from REF --to REF] [--at T] [--out DIR]
  mapforge preview <id> [--view ID] [--scale N] [--at T] [--context JSON|--context-file PATH] [--file PATH] [--out DIR]
  mapforge status <id> [--out DIR]
  mapforge list [--out DIR]

Defaults:
  --out maps    --scale 8    --preset empty
  vision: --crop 1200x970+360+38 --tile 75x70 --origin 38,7
          --fps 10 --hud-rows 2 --height 15 --min-confidence 0.55
          --max-shift 6 --jump-height 4 --jump-distance 5

Security:
  --allow-read DIR    extra read root (repeatable or comma-separated)
  --allow-write DIR   extra write root (repeatable or comma-separated)
`;

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const GAME_ID_PATTERN = /^[a-z0-9][a-z0-9_.-]*$/;

function gameId(value: unknown): string | undefined {
  const text = str(value);
  if (text === undefined) return undefined;
  if (!GAME_ID_PATTERN.test(text)) {
    throw new Error('--game must be a stable id matching ^[a-z0-9][a-z0-9_.-]*$');
  }
  return text;
}

function int(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function float(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseCrop(value: string | undefined): CropSpec {
  const text = value ?? '1200x970+360+38';
  const match = /^(\d+)x(\d+)\+(-?\d+)\+(-?\d+)$/.exec(text);
  if (!match) throw new Error('--crop must be WxH+X+Y');
  return {
    width: Number(match[1]),
    height: Number(match[2]),
    x: Number(match[3]),
    y: Number(match[4]),
  };
}

function parseTile(value: string | undefined): TileSize {
  const text = value ?? '75x70';
  const match = /^(\d+)x(\d+)$/.exec(text);
  if (!match) throw new Error('--tile must be WxH');
  return { width: Number(match[1]), height: Number(match[2]) };
}

function parseOrigin(value: string | undefined): OriginSpec {
  const text = value ?? '38,7';
  const match = /^(-?\d+),(-?\d+)$/.exec(text);
  if (!match) throw new Error('--origin must be X,Y');
  return { x: Number(match[1]), y: Number(match[2]) };
}

function requirePositional(positionals: string[], index: number, label: string): string {
  const value = positionals[index];
  if (!value) throw new Error(`missing ${label}`);
  return value;
}

const GAME_DEFAULTS: Record<string, string> = {
  rpg_dungeon_2: 'rpg_maker_vxace_dungeon',
  rpg_demo_01: 'rpg_maker_vxace_demo',
  smb1_1_1: 'super_mario_bros',
};

function defaultGameId(id: string): string {
  return GAME_DEFAULTS[id] ?? 'dsh_demo';
}

function listValues(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(',')) {
      const text = part.trim();
      if (text.length > 0) out.push(text);
    }
  }
  return out;
}

/** Positional file inputs for commands that take one. */
function explicitInputFor(command: string | undefined, positionals: string[]): string | undefined {
  if (command === 'import' || command === 'vision') return positionals[1];
  return undefined;
}

/** CLI inputs are explicit and trusted; the store root and extra flags stay the only grants. */
function buildCliSafeFs(
  outDir: string,
  values: Record<string, unknown>,
  explicitInput?: string,
): SafeFs {
  const readRoots = [
    ...(explicitInput === undefined ? [] : [explicitInput]),
    ...['input', 'stitched', 'overrides', 'spec', 'manifest', 'file', 'context-file', 'payload-file', 'when-file'].flatMap((key) => {
      const value = values[key];
      return typeof value === 'string' ? [value] : [];
    }),
    ...listValues(values['allow-read']),
  ];
  const writeRoots = [
    ...(typeof values.file === 'string' ? [dirname(values.file)] : []),
    ...listValues(values['allow-write']),
  ];
  const base = resolveSecurityConfig({
    storeRoot: outDir,
    mode: 'strict',
    inputRoots: readRoots,
    // The audit sink is on for `freeze`, because a `--allow-*` bypass there is a security decision
    // someone has to be able to find later. Other commands keep it off so a routine build does not
    // grow a log. The sink appends through Node directly, which is why the `.audit/**` deny rule —
    // which exists to stop the *store* from reading or writing that directory — does not block it.
    audit: values.audit === true ? { enabled: true } : { enabled: false },
  });
  return createSafeFs({
    ...base,
    roots: [
      ...base.roots,
      ...writeRoots.map(
        (path): RootGrant => ({ path, read: true, write: true, label: 'cli-write' }),
      ),
    ],
  });
}

function printMap(base: BaseMap): void {
  console.log(
    `MAP ${base.id} v${base.version} ${base.meta.status} ${base.coord.size[0]}x${base.coord.size[1]} hash=${base.hash}`,
  );
}

/**
 * Freeze a map and, right after it, rebuild the mapset index.
 *
 * The two steps are one user-visible operation: a freeze changes the map's `status`, `hashes.freeze` and
 * `hashes.files`, so an index built before it fails `manifest verify` from then on. The rebuild is here,
 * in the caller, because doing it inside `store.freeze()` deadlocks on the store's per-id lock.
 *
 * @param store - the store holding the map.
 * @param id - map id.
 * @param values - parsed CLI flags, for the `--allow-*` options and `--by`.
 * @param authorization - which channel authorised this freeze; a literal at each call site, never a flag.
 */
async function printFrozen(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
  authorization: FreezeAuthorization,
): Promise<void> {
  printMap(
    await store.freeze(id, str(values.by) ?? 'mapforge', {
      allowLowConfidence: values['allow-low-confidence'] === true,
      allowUnresolved: values['allow-unresolved'] === true,
      allowLimitedCoverage: values['allow-limited-coverage'] === true,
      authorization,
    }),
  );
  await reportMapSetRefresh(store, id);
}

/**
 * Rebuild the mapset index and print what happened.
 *
 * A failure is a warning, never an error: the map is already `completed` and retrying the freeze can only
 * fail with `ALREADY_FROZEN`. The stale index is recoverable and visible through `manifest verify`.
 */
async function reportMapSetRefresh(store: MapStore, id: string): Promise<void> {
  const result = await refreshMapSetAfterFreeze(store, id);
  if (result.status === 'rebuilt') {
    console.log(`MAPSET ${result.set_id ?? 'default'} maps=${String(result.maps ?? 0)} set=${result.set_hash ?? 'none'}`);
    console.log(`WROTE ${mapSetPath(store, result.set_id ?? 'default')}`);
    return;
  }
  if (result.status === 'skipped') {
    console.log(`W MAPSET_MAP_NOT_IN_SET: ${result.message ?? ''}`);
    return;
  }
  console.error(`W ${result.code ?? 'MAPSET_REFRESH_FAILED'}: ${result.message ?? ''}`);
}

async function listMapIds(store: MapStore): Promise<string[]> {
  const listed = await store.listWithStatus();
  if (listed.degraded) {
    throw new MapStoreError(
      listed.error?.code ?? 'MAP_STORE_DEGRADED',
      listed.error?.message ?? 'map store is degraded',
    );
  }
  return listed.maps.map((map) => map.id);
}

async function runManifestVerify(
  store: MapStore,
  values: Record<string, unknown>,
): Promise<void> {
  const setId = str(values.set) ?? 'default';
  const manifest = await loadMapSetManifest(store, setId, str(values.manifest));
  const report = await verifyMapSet(store, manifest);
  if (values.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `MAPSET ${report.set_id} ${report.ok ? 'OK' : 'FAIL'} maps=${report.maps_checked} edges=${report.edges_checked} assets=${report.assets_checked} set=${report.set_hash}`,
    );
    for (const issue of report.issues) {
      console.error(`E ${issue.code}: ${issue.message}`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}

async function runDynVerify(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
): Promise<void> {
  const loaded = await store.load(id);
  const dyn = await loadDynState(store, id);
  const log = await loadLogEvents(store, id);
  const validation = await runValidationReport(
    loaded,
    {
      ...(dyn === undefined ? {} : { dyn }),
      ...(log.present ? { log } : {}),
    },
    store.safeFs,
  );
  const boundary = validation.checks.find((item) => item.id === 'B-23');
  const facts = validation.checks.find((item) => item.id === 'B-25');
  const logCheck = validation.checks.find((item) => item.id === 'B-26');
  const report = await verifyDyn(store, id, loaded);
  if (values.json === true) {
    console.log(
      JSON.stringify(
        {
          map_id: id,
          dyn: report,
          boundary,
          facts,
          log: logCheck,
          validation: { pass: validation.summary.pass, fail: validation.summary.fail },
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `DYN ${id} ${report.present ? (report.ok ? 'OK' : 'FAIL') : 'NONE'} present=${report.present} actors=${report.actors_checked} base_hash_match=${report.base_hash_match ?? 'n/a'} dyn_hash=${report.dyn_hash ?? 'none'}`,
    );
    for (const check of [boundary, facts, logCheck]) {
      if (check !== undefined) {
        console.log(
          `${check.id} ${check.status} ${check.metric ?? ''} ${check.details ?? ''}`.trim(),
        );
      }
    }
    for (const issue of report.issues) {
      console.error(`E ${issue.code} ${issue.path}: ${issue.message}`);
    }
  }
  if (
    !report.ok ||
    boundary?.status === 'fail' ||
    facts?.status === 'fail' ||
    logCheck?.status === 'fail'
  ) {
    process.exitCode = 1;
  }
}

function nowFrom(values: Record<string, unknown>): number {
  if (values.at === undefined) return Date.now() / 1000;
  const at = float(values.at);
  if (at === undefined) throw new Error('--at must be a number of seconds');
  return at;
}

function viewRoute(
  loaded: LoadedMap,
  from: string,
  to: string,
  facts: readonly DynFactView[],
): Pos[] | undefined {
  const index = new MapIndex(loaded, { dyn: facts });
  try {
    if (loaded.base.profile.movement === 'platformer') {
      const result = computePlatformRoute(index, from, to);
      if (!result.found) return undefined;
      return result.platforms
        .map((id) => loaded.base.entities.platforms?.find((platform) => platform.id === id))
        .filter((platform): platform is NonNullable<typeof platform> => platform !== undefined)
        .map((platform) => [platform.pos[0] + platform.size[0] / 2, platform.pos[1]] as Pos);
    }
    const result = computeRoute(index, from, to);
    return result.found ? result.path : undefined;
  } catch {
    return undefined;
  }
}

function pointText(value: string): [number, number] {
  const match = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(value);
  if (!match) throw new Error(`invalid tile coordinate: ${value} (expected x,y)`);
  return [Number(match[1]), Number(match[2])];
}

async function readJsonInput(store: MapStore, file: string): Promise<unknown> {
  const raw = await store.safeFs.readFile({
    path: file,
    mode: 'read',
    purpose: 'input',
  });
  try {
    return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
}

function dynActorPayload(actor: DynActor): Record<string, unknown> {
  const origin = actorOrigin(actor);
  const factSource = actorFactSource(actor);
  return {
    id: actor.id,
    kind: actor.kind,
    pos: actor.pos,
    state: actor.state ?? 'current',
    conf: actor.conf ?? 1,
    version: actor.version ?? 1,
    ...(actor.ttl === undefined ? {} : { ttl: actor.ttl }),
    ...(actor.blocking === undefined ? {} : { blocking: actor.blocking }),
    ...(factSource === undefined ? {} : { source: factSource }),
    ...(origin === undefined ? {} : { origin }),
    ...(actor.zone === undefined ? {} : { zone: actor.zone }),
    ...(actor.owner === undefined ? {} : { owner: actor.owner }),
    ...(actor.scope === undefined ? {} : { scope: actor.scope }),
    ...(actor.observed_at === undefined ? {} : { observed_at: actor.observed_at }),
    ...(actor.last_seen === undefined ? {} : { last_seen: actor.last_seen }),
    ...(actor.updated_at === undefined ? {} : { updated_at: actor.updated_at }),
    ...(actor.sprite === undefined ? {} : { sprite: actor.sprite }),
  };
}

async function logOrWarn(
  store: MapStore,
  mapId: string,
  event: {
    type: 'dyn_write' | 'dyn_expire' | 'entity_despawn' | 'action_result';
    payload: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await appendLog(store, mapId, {
      type: event.type,
      source: 'cli',
      actor: 'mapforge',
      payload: event.payload,
    });
  } catch (error) {
    console.error(
      `E LOG ${error instanceof Error ? error.message : String(error)} (dyn state was already written)`,
    );
    process.exitCode = 1;
  }
}

function asDynActor(value: unknown, id: string): DynActor {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('DYN actor must be a JSON object');
  }
  const actor = value as Partial<DynActor>;
  if (actor.id !== undefined && actor.id !== id) {
    throw new Error(`DYN actor id ${actor.id} does not match ${id}`);
  }
  if (typeof actor.kind !== 'string') throw new Error('DYN actor kind is required');
  if (!Array.isArray(actor.pos) || actor.pos.length !== 2) {
    throw new Error('DYN actor pos must be [x,y]');
  }
  return { ...actor, id } as DynActor;
}

function parseTraversalPoints(value: unknown): Array<[number, number]> {
  const raw = Array.isArray(value)
    ? value
    : value !== null && typeof value === 'object' && Array.isArray((value as { path?: unknown }).path)
      ? (value as { path: unknown[] }).path
      : undefined;
  if (raw === undefined) throw new Error('nav learn file must be [[x,y],...] or {path:[[x,y],...]}');
  return raw.map((item, index) => {
    if (!Array.isArray(item) || item.length !== 2) {
      throw new Error(`path[${index}] must be [x,y]`);
    }
    const [x, y] = item;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`path[${index}] must contain finite numbers`);
    }
    return [x, y] as [number, number];
  });
}

function asDynUpdates(value: unknown): DynUpdate[] {  const raw = Array.isArray(value)
    ? value
    : value !== null && typeof value === 'object' && Array.isArray((value as { updates?: unknown }).updates)
      ? (value as { updates: unknown[] }).updates
      : undefined;
  if (raw === undefined) throw new Error('DYN apply file must be an array or {updates:[...]}');
  return raw.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`DYN updates[${index}] must be an object`);
    }
    const update = item as Partial<DynUpdate>;
    if (update.op !== 'add' && update.op !== 'update' && update.op !== 'remove') {
      throw new Error(`DYN updates[${index}].op must be add/update/remove`);
    }
    if (typeof update.id !== 'string' || update.id.length === 0) {
      throw new Error(`DYN updates[${index}].id is required`);
    }
    return update as DynUpdate;
  });
}

async function runDynShow(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
): Promise<void> {
  const dyn = await loadDynState(store, id);
  if (dyn === undefined) {
    if (values.json === true) console.log('null');
    else console.log(`DYN ${id} NONE`);
    return;
  }
  const now = nowFrom(values);
  const facts = evaluateDynActors(dyn.state.actors, now, { includeExpired: true });
  if (values.json === true) {
    console.log(JSON.stringify({ state: dyn.state, facts }, null, 2));
    return;
  }
  console.log(
    `DYN ${id} schema=${dyn.state.schema} rev=${dyn.state.rev} actors=${dyn.state.actors.length} base=${dyn.state.base_hash} hash=${dyn.state.dyn_hash ?? 'none'} at=${now.toFixed(3)}`,
  );
  for (const fact of facts) {
    const marker = fact.expired ? ' expired' : '';
    console.log(
      `ACTOR ${fact.actor.id} ${fact.actor.kind} ${fact.actor.pos[0]},${fact.actor.pos[1]} ${fact.state}${marker} conf=${fact.conf.toFixed(2)} ttl=${fact.actor.ttl ?? 'none'} version=${fact.actor.version ?? 1}`,
    );
  }
}

async function runDynList(store: MapStore, id: string, values: Record<string, unknown>): Promise<void> {
  const dyn = await loadDynState(store, id);
  if (dyn === undefined) {
    if (values.json === true) console.log(JSON.stringify({ map_id: id, actors: [] }, null, 2));
    else console.log(`DYN ${id} NONE`);
    return;
  }
  const facts = evaluateDynActors(dyn.state.actors, nowFrom(values), { includeExpired: true });
  if (values.json === true) {
    console.log(
      JSON.stringify(
        {
          map_id: id,
          actors: facts.map((fact) => ({
            id: fact.actor.id,
            kind: fact.actor.kind,
            pos: fact.actor.pos,
            state: fact.state,
            conf: fact.conf,
            expired: fact.expired,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(`DYN ${id} count=${facts.length}`);
  for (const fact of facts) {
    console.log(
      `${fact.actor.id} ${fact.actor.kind} ${fact.actor.pos[0]},${fact.actor.pos[1]} ${fact.state}${fact.expired ? ' expired' : ''}`,
    );
  }
}

async function runDynSet(
  store: MapStore,
  id: string,
  actorId: string,
  values: Record<string, unknown>,
): Promise<void> {
  const file = str(values.file);
  if (file === undefined) throw new Error('--file is required for dyn set');
  const backend = str(values.backend);
  if (backend !== undefined && backend !== 'json' && backend !== 'sqlite') {
    throw new Error('--backend must be json|sqlite');
  }
  const actor = asDynActor(await readJsonInput(store, file), actorId);
  const bundle = await loadDynState(store, id);
  if (bundle === undefined) {
    if (values.add !== true) {
      throw new Error(`no dyn state for ${id}; pass --add to create it`);
    }
    const loaded = await store.load(id);
    const initial: DynState = {
      schema: 'dsh-map/dyn/2',
      map_id: id,
      base_hash: loaded.base.hash as `sha256:${string}`,
      rev: 1,
      actors: [],
      changes: [],
    };
    const next = applyDynUpdates(
      initial,
      [{ op: 'add', id: actorId, actor }],
      { now: nowFrom(values), source: 'manual' },
    );
    const written = await writeDynState(store, id, next, {}, {
      ...(backend === undefined ? {} : { backend }),
    });
    console.log(
      `DYN SET ${id}/${actorId} rev=${written.rev} state=${written.actors.find((item) => item.id === actorId)?.state ?? 'none'} hash=${written.dyn_hash ?? 'none'}`,
    );
    const writtenActor = written.actors.find((item) => item.id === actorId);
    if (writtenActor !== undefined) {
      await logOrWarn(store, id, { type: 'dyn_write', payload: dynActorPayload(writtenActor) });
    }
    return;
  }
  const exists = bundle.state.actors.some((item) => item.id === actorId);
  if (!exists && values.add !== true) {
    throw new Error(`actor ${actorId} does not exist; pass --add to create it`);
  }
  const expectedVersion = int(values['expected-version']);
  const update: DynUpdate = {
    op: exists ? 'update' : 'add',
    id: actorId,
    actor,
    ...(expectedVersion === undefined ? {} : { expected_version: expectedVersion }),
  };
  const next = await updateDynState(store, id, [update], {
    ...(int(values['expected-rev']) === undefined
      ? {}
      : { expected_rev: int(values['expected-rev'])! }),
    now: nowFrom(values),
    source: 'manual',
  });
  console.log(
    `DYN SET ${id}/${actorId} rev=${next.rev} state=${next.actors.find((item) => item.id === actorId)?.state ?? 'none'} hash=${next.dyn_hash ?? 'none'}`,
  );
  const nextActor = next.actors.find((item) => item.id === actorId);
  if (nextActor !== undefined) {
    await logOrWarn(store, id, { type: 'dyn_write', payload: dynActorPayload(nextActor) });
  }
}

async function runDynMove(
  store: MapStore,
  id: string,
  actorId: string,
  point: string,
  values: Record<string, unknown>,
): Promise<void> {
  const bundle = await loadDynState(store, id);
  if (bundle === undefined) throw new Error(`no dyn/state.json for ${id}`);
  const current = bundle.state.actors.find((item) => item.id === actorId);
  if (current === undefined) throw new Error(`actor ${actorId} does not exist`);
  const pos = pointText(point);
  const expectedVersion = int(values['expected-version']);
  const next = await updateDynState(
    store,
    id,
    [
      {
        op: 'update',
        id: actorId,
        actor: {
          ...current,
          pos,
          state: 'current',
          last_seen: nowFrom(values),
          updated_at: nowFrom(values),
          source: 'manual',
        },
        ...(expectedVersion === undefined ? {} : { expected_version: expectedVersion }),
      },
    ],
    {
      ...(int(values['expected-rev']) === undefined
        ? {}
        : { expected_rev: int(values['expected-rev'])! }),
      now: nowFrom(values),
      source: 'manual',
    },
  );
  console.log(
    `DYN MOVE ${id}/${actorId} pos=${pos.join(',')} rev=${next.rev} hash=${next.dyn_hash ?? 'none'}`,
  );
  const moved = next.actors.find((item) => item.id === actorId);
  if (moved !== undefined) {
    await logOrWarn(store, id, { type: 'dyn_write', payload: dynActorPayload(moved) });
  }
}

async function runDynRemove(
  store: MapStore,
  id: string,
  actorId: string,
  values: Record<string, unknown>,
): Promise<void> {
  const bundle = await loadDynState(store, id);
  if (bundle === undefined) throw new Error(`no dyn/state.json for ${id}`);
  if (!bundle.state.actors.some((item) => item.id === actorId)) {
    throw new Error(`actor ${actorId} does not exist`);
  }
  const expectedVersion = int(values['expected-version']);
  const next = await updateDynState(
    store,
    id,
    [
      {
        op: 'remove',
        id: actorId,
        ...(expectedVersion === undefined ? {} : { expected_version: expectedVersion }),
      },
    ],
    {
      ...(int(values['expected-rev']) === undefined
        ? {}
        : { expected_rev: int(values['expected-rev'])! }),
      now: nowFrom(values),
      source: 'manual',
    },
  );
  console.log(`DYN REMOVE ${id}/${actorId} rev=${next.rev} hash=${next.dyn_hash ?? 'none'}`);
  await logOrWarn(store, id, {
    type: 'entity_despawn',
    payload: { id: actorId, reason: 'dyn_remove' },
  });
}

async function runDynApply(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
): Promise<void> {
  const file = str(values.file);
  if (file === undefined) throw new Error('--file is required for dyn apply');
  const parsed = await readJsonInput(store, file);
  const updates = asDynUpdates(parsed);
  const fileRev =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { expected_rev?: unknown }).expected_rev
      : undefined;
  const expectedRev =
    int(values['expected-rev']) ??
    (typeof fileRev === 'number' && Number.isInteger(fileRev) ? fileRev : undefined);
  const next = await updateDynState(store, id, updates, {
    ...(expectedRev === undefined ? {} : { expected_rev: expectedRev }),
    now: nowFrom(values),
    source: 'manual',
  });
  console.log(
    `DYN APPLY ${id} updates=${updates.length} rev=${next.rev} actors=${next.actors.length} hash=${next.dyn_hash ?? 'none'}`,
  );
  for (const update of updates) {
    if (update.op === 'remove') {
      await logOrWarn(store, id, {
        type: 'entity_despawn',
        payload: { id: update.id, reason: 'dyn_apply' },
      });
      continue;
    }
    const actor = next.actors.find((item) => item.id === update.id);
    if (actor !== undefined) {
      await logOrWarn(store, id, { type: 'dyn_write', payload: dynActorPayload(actor) });
    }
  }
}

async function runDynExpire(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
): Promise<void> {
  const bundle = await loadDynState(store, id);
  if (bundle === undefined) throw new Error(`no dyn/state.json for ${id}`);
  const now = nowFrom(values);
  const views = evaluateDynActors(bundle.state.actors, now, { includeExpired: true });
  const actors: DynActor[] = [];
  const removed: string[] = [];
  const changedActors: DynActor[] = [];
  let changed = false;
  for (const view of views) {
    if (view.expired) {
      changed = true;
      removed.push(view.actor.id);
      continue;
    }
    const declared = view.actor.state ?? 'current';
    if (view.state !== declared) {
      changed = true;
      // Persist the state transition only; confidence decay stays a read-time projection.
      const nextActor = { ...view.actor, state: view.state };
      actors.push(nextActor);
      changedActors.push(nextActor);
    } else {
      actors.push(view.actor);
    }
  }
  if (!changed) {
    console.log(`DYN EXPIRE ${id} NONE at=${now.toFixed(3)}`);
    return;
  }
  const next: DynState = {
    ...bundle.state,
    schema: 'dsh-map/dyn/2',
    rev: bundle.state.rev + 1,
    actors,
    dyn_hash: undefined,
  };
  const written = await writeDynState(store, id, next, bundle.assets, {
    expectedRev: bundle.state.rev,
  });
  console.log(
    `DYN EXPIRE ${id} actors=${written.actors.length} rev=${written.rev} hash=${written.dyn_hash ?? 'none'} at=${now.toFixed(3)}`,
  );
  for (const actorId of removed) {
    await logOrWarn(store, id, {
      type: 'dyn_expire',
      payload: { id: actorId, at: now },
    });
  }
  for (const actor of changedActors) {
    await logOrWarn(store, id, { type: 'dyn_write', payload: dynActorPayload(actor) });
  }
}

async function runDynCandidates(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
): Promise<void> {
  const dyn = await loadDynState(store, id);
  if (dyn === undefined) {
    if (values.json === true) console.log(JSON.stringify({ map_id: id, candidates: [] }, null, 2));
    else console.log(`DYN CANDIDATES ${id} NONE`);
    return;
  }
  const at = nowFrom(values);
  const candidates = dyn.state.actors.map((actor) => {
    const candidate = candidateFromActor(actor, at);
    return { actor, candidate, decision: evaluateDynCandidate(candidate) };
  });
  if (values.json === true) {
    console.log(
      JSON.stringify(
        {
          map_id: id,
          at,
          candidates: candidates.map(({ actor, decision }) => ({
            id: actor.id,
            kind: actor.kind,
            keep: decision.keep,
            gate: decision.gate,
            reason: decision.reason,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(`DYN CANDIDATES ${id} count=${candidates.length} at=${at.toFixed(3)}`);
  for (const { actor, decision } of candidates) {
    console.log(`${actor.id} ${actor.kind} ${decision.keep ? 'keep' : 'drop'} gate=${decision.gate} reason=${decision.reason}`);
  }
}

async function runDynPromote(
  store: MapStore,
  id: string,
  actorId: string,
  values: Record<string, unknown>,
): Promise<void> {
  const varId = str(values.var);
  if (varId === undefined) throw new Error('--var is required for dyn promote');
  const whenValue = str(values.when);
  const whenFile = str(values['when-file']);
  if (whenValue !== undefined && whenFile !== undefined) {
    throw new Error('use either --when or --when-file, not both');
  }
  let whenRaw: unknown;
  if (whenFile !== undefined) {
    whenRaw = await readJsonInput(store, whenFile);
  } else if (whenValue !== undefined) {
    try {
      whenRaw = JSON.parse(whenValue);
    } catch {
      throw new Error('--when must be valid JSON');
    }
  } else {
    throw new Error('--when or --when-file is required for dyn promote');
  }
  if (whenRaw === null || typeof whenRaw !== 'object' || Array.isArray(whenRaw)) {
    throw new Error('--when must be a JSON object');
  }
  const scope = str(values.scope);
  if (scope !== undefined && scope !== 'quest' && scope !== 'save') {
    throw new Error('--scope must be quest or save');
  }
  const group = str(values.group) as VarEntityGroup | undefined;
  const result = await promoteDynActor(store, id, actorId, {
    varId,
    when: whenRaw as VarWhen,
    ...(scope === undefined ? {} : { scope: scope as VarScope }),
    ...(int(values.priority) === undefined ? {} : { priority: int(values.priority)! }),
    ...(group === undefined ? {} : { group }),
    ...(str(values.name) === undefined ? {} : { name: str(values.name)! }),
  });
  if (values.json === true) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `DYN PROMOTE ${id}/${actorId} var=${result.var_id} group=${result.group} path=${result.path}`,
    );
  }
  await logOrWarn(store, id, {
    type: 'action_result',
    payload: {
      action: 'dyn_promote',
      ok: true,
      var_id: result.var_id,
      actor_id: actorId,
      group: result.group,
    },
  });
}

async function runDynDemote(
  store: MapStore,
  id: string,
  actorId: string,
  values: Record<string, unknown>,
): Promise<void> {
  const result = await demoteDynActor(store, id, actorId, {
    ...(int(values['expected-rev']) === undefined
      ? {}
      : { expectedRev: int(values['expected-rev'])! }),
    now: nowFrom(values),
  });
  if (values.json === true) {
    console.log(
      JSON.stringify(
        {
          map_id: id,
          actor_id: actorId,
          changed: result.changed,
          state: result.actor.state ?? 'current',
          rev: result.state.rev,
          dyn_hash: result.state.dyn_hash ?? null,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `DYN DEMOTE ${id}/${actorId} changed=${result.changed} state=${result.actor.state ?? 'current'} rev=${result.state.rev} hash=${result.state.dyn_hash ?? 'none'}`,
    );
  }
  if (result.changed) {
    await logOrWarn(store, id, {
      type: 'action_result',
      payload: { action: 'dyn_demote', ok: true, actor_id: actorId },
    });
  }
}

async function runDynSweep(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
): Promise<void> {
  const result = await sweepDynState(store, id, { at: nowFrom(values) });
  if (result === undefined) {
    if (values.json === true) console.log('null');
    else console.log(`DYN SWEEP ${id} NONE`);
    return;
  }
  if (values.json === true) {
    console.log(
      JSON.stringify(
        {
          map_id: id,
          at: result.at,
          changed: result.changed,
          removed: result.removed,
          updated: result.updated.map((actor) => actor.id),
          rev: result.state.rev,
          dyn_hash: result.state.dyn_hash ?? null,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `DYN SWEEP ${id} changed=${result.changed} at=${result.at.toFixed(3)} removed=${result.removed.length} updated=${result.updated.length} rev=${result.state.rev} hash=${result.state.dyn_hash ?? 'none'}`,
    );
  }
  for (const actorId of result.removed) {
    await logOrWarn(store, id, {
      type: 'dyn_expire',
      payload: { id: actorId, at: result.at },
    });
  }
  for (const actor of result.updated) {
    await logOrWarn(store, id, { type: 'dyn_write', payload: dynActorPayload(actor) });
  }
}

async function runDynUpgrade(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
): Promise<void> {
  const bundle = await loadDynState(store, id);
  if (bundle === undefined) throw new Error(`no dyn/state.json for ${id}`);
  if (bundle.state.schema === 'dsh-map/dyn/2') {
    console.log(`DYN UPGRADE ${id} ALREADY schema=dsh-map/dyn/2`);
    return;
  }
  const actors = bundle.state.actors.map((actor) => {
    const origin = actorOrigin(actor);
    const { source, ...rest } = actor;
    return {
      ...rest,
      state: actor.state ?? 'current',
      conf: actor.conf ?? 1,
      version: actor.version ?? 1,
      ...(origin === undefined ? {} : { origin }),
      ...(typeof source === 'string' ? { source } : {}),
    };
  });
  const written = await writeDynState(
    store,
    id,
    {
      ...bundle.state,
      schema: 'dsh-map/dyn/2',
      rev: bundle.state.rev + 1,
      actors,
      dyn_hash: undefined,
    },
    bundle.assets,
    { expectedRev: bundle.state.rev },
  );
  console.log(
    `DYN UPGRADE ${id} rev=${written.rev} actors=${written.actors.length} hash=${written.dyn_hash ?? 'none'}`,
  );
}

function logType(value: string | undefined): LogEventType | undefined {
  if (value === undefined) return undefined;
  if (!LOG_EVENT_TYPES.includes(value as LogEventType)) {
    throw new Error(`--type must be one of ${LOG_EVENT_TYPES.join('|')}`);
  }
  return value as LogEventType;
}

const RENDER_VIEWS: readonly RenderViewId[] = [
  'top_down',
  'isometric',
  'hex',
  'side_view',
  'grid_fp',
  'point_click',
];

function renderView(value: unknown): RenderViewId | undefined {
  const id = str(value);
  if (id === undefined) return undefined;
  if (!RENDER_VIEWS.includes(id as RenderViewId)) {
    throw new Error(`--view must be one of ${RENDER_VIEWS.join('|')}`);
  }
  return id as RenderViewId;
}

function logTime(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = float(value);
  if (parsed === undefined || parsed < 0) throw new Error(`${label} must be a non-negative number`);
  return parsed;
}

function logPayload(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

async function runLogCommand(
  store: MapStore,
  sub: string,
  positionals: string[],
  values: Record<string, unknown>,
): Promise<void> {
  if (sub === 'append') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const type = logType(str(values.type));
    if (type === undefined) throw new Error('--type is required for log append');
    const payloadValue = str(values.payload);
    const payloadFile = str(values['payload-file']);
    if (payloadValue !== undefined && payloadFile !== undefined) {
      throw new Error('use either --payload or --payload-file, not both');
    }
    let payload: Record<string, unknown> | undefined;
    if (payloadFile !== undefined) {
      payload = logPayload(await readJsonInput(store, payloadFile), '--payload-file');
    } else if (payloadValue !== undefined) {
      try {
        payload = logPayload(JSON.parse(payloadValue), '--payload');
      } catch (error) {
        if (error instanceof Error && error.message.includes('must be a JSON object')) throw error;
        throw new Error('--payload must be valid JSON');
      }
    }
    const event = await appendLog(store, mapId, {
      type,
      source: (str(values.source) ?? 'cli') as LogSource,
      ...(logTime(values.t, '--t') === undefined ? {} : { t: logTime(values.t, '--t')! }),
      ...(str(values.session) === undefined ? {} : { session: str(values.session)! }),
      ...(str(values.actor) === undefined ? {} : { actor: str(values.actor)! }),
      ...(payload === undefined ? {} : { payload }),
    });
    console.log(
      `LOG ${mapId} seq=${event.seq} type=${event.type} t=${event.t.toFixed(3)} source=${event.source}`,
    );
    return;
  }

  if (sub === 'list' || sub === 'tail') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const limit = int(values.limit);
    if (limit !== undefined && limit < 0) throw new Error('--limit must be non-negative');
    const type = logType(str(values.type));
    const bundle =
      sub === 'tail'
        ? await tailLogEvents(store, mapId, limit ?? 20)
        : await listLogEvents(store, mapId, {
            ...(type === undefined ? {} : { type }),
            ...(logTime(values.since, '--since') === undefined
              ? {}
              : { since: logTime(values.since, '--since')! }),
            ...(logTime(values.until, '--until') === undefined
              ? {}
              : { until: logTime(values.until, '--until')! }),
            ...(int(values['after-seq']) === undefined
              ? {}
              : { afterSeq: int(values['after-seq'])! }),
            ...(limit === undefined ? {} : { limit }),
          });
    if (values.json === true) {
      console.log(
        JSON.stringify(
          {
            map_id: mapId,
            count: bundle.events.length,
            issues: bundle.issues,
            events: bundle.events,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`LOG ${mapId} count=${bundle.events.length}${bundle.issues.length > 0 ? ` issues=${bundle.issues.length}` : ''}`);
      for (const event of bundle.events) {
        const actor = event.actor === undefined ? '' : ` actor=${event.actor}`;
        console.log(`${event.seq} ${event.t.toFixed(3)} ${event.type} ${event.source}${actor}`);
      }
    }
    return;
  }

  if (sub === 'replay') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const loaded = await store.load(mapId);
    const log = await loadLogEvents(store, mapId);
    const from = str(values.from);
    const to = str(values.to);
    if ((from === undefined) !== (to === undefined)) {
      throw new Error('--from and --to must be used together');
    }
    const context =
      values.context === undefined && values['context-file'] === undefined
        ? undefined
        : await varContextFrom(store, values);
    const varSet =
      context === undefined ? undefined : await loadActiveVarSet(store, mapId, context);
    const result = replayLog(loaded, log, logTime(values.at, '--at'), {
      ...(varSet === undefined ? {} : { varSet }),
      ...(to === undefined
        ? {}
        : { route: { ...(from === undefined ? {} : { from }), to } }),
    });
    if (values.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `LOG REPLAY ${mapId} at=${result.at.toFixed(3)} applied=${result.applied} ignored=${result.ignored} actors=${result.actors.length} vars=${result.active_vars.length} last_seq=${result.last_seq ?? 'none'}${result.var_set_hash === undefined ? '' : ` var_set=${result.var_set_hash}`}`,
      );
      for (const fact of result.facts) {
        console.log(
          `${fact.actor.id} ${fact.actor.kind} ${fact.actor.pos[0]},${fact.actor.pos[1]} ${fact.state}${fact.expired ? ' expired' : ''} conf=${fact.conf.toFixed(2)}`,
        );
      }
      if (result.route !== undefined) {
        console.log(
          `ROUTE ${result.route.from.label} -> ${result.route.to.label} found=${result.route.found}${result.route.found ? ` cost=${result.route.cost.toFixed(1)} steps=${result.route.steps}` : ` reason=${result.route.reason ?? 'NO_PATH'}`}`,
        );
      } else if (result.route_error !== undefined) {
        console.log(`ROUTE ${result.route_error}`);
      }
    }
    return;
  }

  if (sub === 'metrics') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const log = await loadLogEvents(store, mapId);
    const metrics = computeLogMetrics(log);
    if (values.json === true) {
      console.log(JSON.stringify(metrics, null, 2));
    } else {
      console.log(
        `LOG METRICS ${mapId} events=${metrics.events} issues=${metrics.issues} seq=${metrics.first_seq ?? 'none'}..${metrics.last_seq ?? 'none'} dyn_write=${metrics.dyn_write} dyn_expire=${metrics.dyn_expire} conflicts=${metrics.conflicts}`,
      );
    }
    if (metrics.issues > 0) process.exitCode = 1;
    return;
  }

  if (sub === 'rotate') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const report = await rotateLog(store, mapId);
    if (values.json === true) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `LOG ROTATE ${mapId} rotated=${report.rotated} part=${report.part ?? 'none'} events=${report.events} bytes=${report.bytes}`,
      );
    }
    return;
  }

  if (sub === 'compress') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const keep = int(values.keep);
    if (keep !== undefined && keep < 0) throw new Error('--keep must be non-negative');
    const report = await compressLog(store, mapId, {
      ...(keep === undefined ? {} : { keep }),
    });
    if (values.json === true) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `LOG COMPRESS ${mapId} codec=${report.codec} compressed=${report.compressed.length} skipped=${report.skipped.length}`,
      );
      for (const file of report.compressed) console.log(`C ${file}`);
      for (const file of report.skipped) console.log(`S ${file}`);
    }
    return;
  }

  if (sub === 'segments') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const segments = await listLogSegments(store, mapId);
    const rows: Array<Record<string, unknown>> = [];
    for (const segment of segments) {
      const info = await store.safeFs.stat({
        path: segment.path,
        mode: 'stat',
        purpose: 'map',
      });
      rows.push({
        rel: segment.rel,
        kind: segment.kind,
        codec: segment.codec,
        index: segment.index,
        bytes: info.size,
      });
    }
    if (values.json === true) {
      console.log(JSON.stringify({ map_id: mapId, segments: rows }, null, 2));
    } else {
      console.log(`LOG SEGMENTS ${mapId} count=${rows.length}`);
      for (const row of rows) {
        console.log(
          `${String(row.rel)} kind=${String(row.kind)} codec=${String(row.codec)} bytes=${String(row.bytes)}`,
        );
      }
    }
    return;
  }

  if (sub === 'verify') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const report = await verifyLog(store, mapId);
    if (values.json === true) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `LOG ${mapId} ${report.ok ? 'OK' : 'FAIL'} present=${report.present} events=${report.events} seq=${report.first_seq ?? 'none'}..${report.last_seq ?? 'none'} segments=${report.segments ?? 0} compressed=${report.compressed ?? 0}`,
      );
      for (const issue of report.issues) {
        console.error(`E ${issue.code} ${issue.path}: ${issue.message}`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'privacy') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const bundle = await loadLogEvents(store, mapId);
    const issues = scanLogPrivacy(bundle.events);
    if (values.json === true) {
      console.log(JSON.stringify({ map_id: mapId, events: bundle.events.length, issues }, null, 2));
    } else {
      console.log(`LOG PRIVACY ${mapId} events=${bundle.events.length} issues=${issues.length}`);
      for (const issue of issues) {
        console.log(`E ${issue.kind} ${issue.path}: ${issue.detail}`);
      }
    }
    if (issues.length > 0) process.exitCode = 1;
    return;
  }

  if (sub === 'retention') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const keepDays = int(values['keep-days']);
    const maxMb = int(values['max-mb']);
    const minSegments = int(values['min-segments']);
    if (keepDays !== undefined && keepDays < 1) throw new Error('--keep-days must be >= 1');
    if (maxMb !== undefined && maxMb < 1) throw new Error('--max-mb must be >= 1');
    if (minSegments !== undefined && minSegments < 0) throw new Error('--min-segments must be >= 0');
    const report = await applyLogRetention(store, mapId, {
      ...(keepDays === undefined ? {} : { keepDays }),
      ...(maxMb === undefined ? {} : { maxBytes: maxMb * 1024 * 1024 }),
      ...(minSegments === undefined ? {} : { minSegments }),
    });
    if (values.json === true) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `LOG RETENTION ${mapId} removed=${report.removed.length} kept=${report.kept} bytes=${report.before_bytes}->${report.after_bytes} days=${report.days} max=${report.max_bytes}`,
      );
      for (const rel of report.removed) console.log(`- log/${rel}`);
    }
    return;
  }

  if (sub === 'repair') {
    const mapId = requirePositional(positionals, 2, 'map id');
    // Dry run by default: repair rewrites the log, and the safe default for a command
    // that destroys information is to show what it would do.
    const apply = values.apply === true;
    const report = await repairLog(store, mapId, { dryRun: !apply });
    if (values.json === true) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `LOG REPAIR ${mapId} ${report.dry_run ? 'DRY' : 'APPLIED'} issues=${report.issues.length} events=${report.events_before}->${report.events_after}`,
      );
      for (const issue of report.issues) {
        console.log(`- ${issue.kind} ${issue.seq}: ${issue.detail}`);
      }
      if (report.dry_run && report.issues.length > 0) {
        console.log('Next: re-run with --apply to rewrite the log');
      }
      for (const rel of report.removed) console.log(`- removed log/${rel}`);
    }
    if (!report.dry_run && report.issues.length > 0) {
      const remaining = await loadLogEvents(store, mapId);
      if (remaining.issues.length > 0) {
        console.log(`E LOG STILL INVALID ${remaining.issues[0]!.message}`);
        process.exitCode = 1;
      }
    }
    return;
  }

  if (sub === 'days') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const bundle = await loadLogEvents(store, mapId);
    const buckets = dailyLogBuckets(bundle.events);
    const rows = [...buckets.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([day, events]) => ({ day, events: events.length }));
    if (values.json === true) {
      console.log(JSON.stringify({ map_id: mapId, days: rows }, null, 2));
    } else {
      console.log(`LOG DAYS ${mapId} days=${rows.length}`);
      for (const row of rows) console.log(`${row.day} events=${row.events}`);
    }
    return;
  }

  if (sub === 'archive') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const keepDays = int(values['keep-days']);
    const keepParts = int(values['keep-parts']);
    if (keepDays !== undefined && keepDays < 0) throw new Error('--keep-days must be >= 0');
    if (keepParts !== undefined && keepParts < 0) throw new Error('--keep-parts must be >= 0');
    const result = await archiveLogDays(store, mapId, {
      ...(keepDays === undefined ? {} : { keepDays }),
      ...(keepParts === undefined ? {} : { keepParts }),
    });
    if (values.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `LOG ARCHIVE ${mapId} days=${result.days.length} removed=${result.removed_segments.length} kept=${result.kept_segments.length}`,
      );
      for (const report of result.days) {
        console.log(`+ ${report.day} events=${report.events} segments=${report.segments.length}`);
      }
    }
    return;
  }

  if (sub === 'summaries') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const summaries = await listDaySummaries(store, mapId);
    const rollup = summariseMetrics(summaries);
    if (values.json === true) {
      console.log(JSON.stringify({ map_id: mapId, rollup, summaries }, null, 2));
    } else {
      console.log(
        `LOG SUMMARIES ${mapId} days=${rollup.days} events=${rollup.events} success=${rollup.route_success_rate.toFixed(2)} conflicts=${rollup.conflicts} errors=${rollup.errors}`,
      );
      for (const summary of summaries) {
        console.log(
          `${summary.day} events=${summary.events} routes=${summary.metrics.route_requests}/${summary.metrics.route_results} conflicts=${summary.metrics.conflicts}`,
        );
      }
    }
    return;
  }

  throw new Error(`unknown log subcommand: ${sub}`);
}

async function varContextFrom(store: MapStore, values: Record<string, unknown>) {
  let raw = str(values.context);
  const contextFile = str(values['context-file']);
  if (contextFile !== undefined) {
    const bytes = await store.safeFs.readFile({
      path: contextFile,
      mode: 'read',
      purpose: 'input',
    });
    raw = bytes.toString('utf8');
  }
  if (raw === undefined) return parseVarContext({});
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('--context must be valid JSON');
  }
  return parseVarContext(parsed);
}

function forcedVarSet(
  mapId: string,
  context: Awaited<ReturnType<typeof varContextFrom>>,
  varPatches: Awaited<ReturnType<typeof loadVar>>[],
): VarSet {
  return {
    map_id: mapId,
    context,
    vars: varPatches,
    var_set_hash: varSetHash(mapId, varPatches),
  };
}

async function runVarValidate(
  store: MapStore,
  mapId: string,
  values: Record<string, unknown>,
): Promise<void> {
  const loaded = await store.load(mapId);
  const context = await varContextFrom(store, values);
  const target = str(values.var);
  const set =
    target === undefined
      ? await loadActiveVarSet(store, mapId, context)
      : forcedVarSet(mapId, context, [await loadVar(store, mapId, target)]);
  const log = await loadLogEvents(store, mapId);
  const report = await runValidationReport(
    loaded,
    { varSet: set, ...(log.present ? { log } : {}) },
    store.safeFs,
  );
  const boundary = report.checks.find((item) => item.id === 'B-24');
  const logCheck = report.checks.find((item) => item.id === 'B-26');
  if (values.json === true) {
    console.log(
      JSON.stringify(
        {
          map_id: mapId,
          var_set_hash: set.var_set_hash,
          active_vars: set.vars.map((patch) => patch.var_id),
          boundary,
          log: logCheck,
          validation: { pass: report.summary.pass, fail: report.summary.fail },
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `VAR ${mapId} ${boundary?.status === 'pass' ? 'OK' : boundary?.status === 'skip' ? 'SKIP' : 'FAIL'} vars=${set.vars.length} hash=${set.var_set_hash}`,
    );
    if (boundary !== undefined) {
      console.log(`B-24 ${boundary.status} ${boundary.metric ?? ''} ${boundary.details ?? ''}`.trim());
    }
    if (logCheck !== undefined) {
      console.log(`B-26 ${logCheck.status} ${logCheck.metric ?? ''} ${logCheck.details ?? ''}`.trim());
    }
  }
  if (boundary?.status === 'fail' || logCheck?.status === 'fail') process.exitCode = 1;
}

async function runVarPreview(
  store: MapStore,
  mapId: string,
  varId: string,
  values: Record<string, unknown>,
): Promise<void> {
  const loaded = await store.load(mapId);
  const context = await varContextFrom(store, values);
  const set = forcedVarSet(mapId, context, [await loadVar(store, mapId, varId)]);
  const preview = await writeVarPreview(store, loaded, set, varId, {
    ...(int(values.scale) === undefined ? {} : { scale: int(values.scale)! }),
  });
  if (values.json === true) {
    console.log(JSON.stringify({ map_id: mapId, var_id: varId, ...preview }, null, 2));
  } else {
    console.log(
      `VAR PREVIEW ${mapId}/${varId} png=${preview.pngPath} svg=${preview.svgPath} hash=${preview.var_set_hash} snapshot=${preview.snapshot_hash}`,
    );
  }
}

async function runVarCommand(
  store: MapStore,
  sub: string,
  positionals: string[],
  values: Record<string, unknown>,
): Promise<void> {
  if (sub === 'list') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const ids = await listVarIds(store, mapId);
    if (values.json === true) {
      console.log(JSON.stringify({ map_id: mapId, var_ids: ids }, null, 2));
    } else {
      console.log(`VAR ${mapId} count=${ids.length}`);
      for (const id of ids) console.log(id);
    }
    return;
  }
  if (sub === 'show') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const varId = requirePositional(positionals, 3, 'var id');
    const patch = await loadVar(store, mapId, varId);
    console.log(JSON.stringify(patch, null, 2));
    return;
  }
  if (sub === 'write') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const varId = requirePositional(positionals, 3, 'var id');
    const file = str(values.file);
    if (file === undefined) throw new Error('--file is required for var write');
    const raw = await store.safeFs.readFile({
      path: file,
      mode: 'read',
      purpose: 'input',
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('VAR file is not valid JSON');
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      (parsed as { var_id?: unknown }).var_id !== varId
    ) {
      throw new Error(`VAR file var_id must be ${varId}`);
    }
    const patch = parseVarPatch(parsed, mapId);
    const path = await writeVar(store, patch);
    console.log(`VAR WRITE ${mapId}/${varId} path=${path} hash=${varSetHash(mapId, [patch])}`);
    return;
  }
  if (sub === 'validate' || sub === 'verify') {
    const mapId = requirePositional(positionals, 2, 'map id');
    await runVarValidate(store, mapId, values);
    return;
  }
  if (sub === 'hash') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const context = await varContextFrom(store, values);
    const set = await loadActiveVarSet(store, mapId, context);
    if (values.json === true) {
      console.log(JSON.stringify({ map_id: mapId, var_set_hash: set.var_set_hash, vars: set.vars.map((p) => p.var_id) }, null, 2));
    } else {
      console.log(`VAR ${mapId} hash=${set.var_set_hash} vars=${set.vars.length}`);
    }
    return;
  }
  if (sub === 'preview') {
    const mapId = requirePositional(positionals, 2, 'map id');
    const varId = requirePositional(positionals, 3, 'var id');
    await runVarPreview(store, mapId, varId, values);
    return;
  }
  throw new Error(`unknown var subcommand: ${sub}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      name: { type: 'string' },
      game: { type: 'string' },
      preset: { type: 'string' },
      width: { type: 'string' },
      height: { type: 'string' },
      seed: { type: 'string' },
      id: { type: 'string' },
      format: { type: 'string' },
      'walkable-mode': { type: 'string' },
      level: { type: 'string' },
      input: { type: 'string' },
      pattern: { type: 'string' },
      stitched: { type: 'string' },
      characters: { type: 'string' },
      'no-characters': { type: 'boolean' },
      'no-crop': { type: 'boolean' },
      dedup: { type: 'string' },
      dedupe: { type: 'boolean' },
      'report-on-refused': { type: 'boolean' },
      'write-base': { type: 'boolean' },
      'maps-root': { type: 'string' },
      replace: { type: 'boolean' },
      'allow-low-confidence': { type: 'boolean' },
      'allow-unresolved': { type: 'boolean' },
      'allow-limited-coverage': { type: 'boolean' },
      'source-scale': { type: 'string' },
      freeze: { type: 'boolean' },
      by: { type: 'string' },
      scale: { type: 'string' },
      view: { type: 'string' },
      padding: { type: 'string' },
      svg: { type: 'boolean' },
      file: { type: 'string' },
      crop: { type: 'string' },
      tile: { type: 'string' },
      origin: { type: 'string' },
      fps: { type: 'string' },
      'hud-rows': { type: 'string' },
      'min-confidence': { type: 'string' },
      'max-shift': { type: 'string' },
      'jump-height': { type: 'string' },
      'jump-distance': { type: 'string' },
      overrides: { type: 'string' },
      ffmpeg: { type: 'string' },
      'no-preview': { type: 'boolean' },
      all: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'strict-validation': { type: 'boolean' },
      apply: { type: 'boolean' },
      'game-name': { type: 'string' },
      expect: { type: 'string' },
      field: { type: 'string' },
      json: { type: 'boolean' },
      dyn: { type: 'boolean' },
      at: { type: 'string' },
      'expected-rev': { type: 'string' },
      'expected-version': { type: 'string' },
      add: { type: 'boolean' },
      backend: { type: 'string' },
      clear: { type: 'boolean' },
      reason: { type: 'string' },
      prune: { type: 'boolean' },
      fail: { type: 'boolean' },
      profile: { type: 'string' },
      experience: { type: 'boolean' },
      time: { type: 'string' },
      risk: { type: 'string' },
      type: { type: 'string' },
      source: { type: 'string' },
      actor: { type: 'string' },
      session: { type: 'string' },
      t: { type: 'string' },
      payload: { type: 'string' },
      'payload-file': { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      'after-seq': { type: 'string' },
      limit: { type: 'string' },
      keep: { type: 'string' },
      'keep-days': { type: 'string' },
      'keep-parts': { type: 'string' },
      'max-mb': { type: 'string' },
      'min-segments': { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      when: { type: 'string' },
      'when-file': { type: 'string' },
      scope: { type: 'string' },
      priority: { type: 'string' },
      group: { type: 'string' },
      var: { type: 'string' },
      context: { type: 'string' },
      'context-file': { type: 'string' },
      files: { type: 'boolean' },
      force: { type: 'boolean' },
      'allow-read': { type: 'string', multiple: true },
      'allow-write': { type: 'string', multiple: true },
      set: { type: 'string' },
      spec: { type: 'string' },
      manifest: { type: 'string' },
      strict: { type: 'boolean' },
      'no-write': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  const command = positionals[0];
  if (!command || values.help) {
    console.log(HELP);
    return;
  }
  // `DSH_MAP_ROOT` is what the plugin already honours, so the CLI defaults to the same
  // store instead of a second, silent `./maps` when the two disagree.
  const envRoot = process.env.DSH_MAP_ROOT?.trim();
  const outDir = str(values.out) ?? (envRoot !== undefined && envRoot.length > 0 ? envRoot : 'maps');
  const store = new MapStore(outDir, {
    // `freeze` always records its decisions: a bypass there is a security event, not a routine write.
    safeFs: buildCliSafeFs(
      outDir,
      command === 'freeze' ? { ...values, audit: true } : values,
      explicitInputFor(command, positionals),
    ),
  });

  if (command === 'dyn') {
    const sub = positionals[1] ?? 'verify';
    const id = requirePositional(positionals, 2, 'map id');
    if (sub === 'migrate') {
      const target = str(values.to);
      if (target !== undefined) {
        if (target !== 'sqlite') {
          throw new Error('--to must be sqlite for dyn migrate');
        }
        const report = await migrateDynToSqlite(store, id);
        if (values.json === true) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(
            `DYN MIGRATE ${id} ${report.from}->${report.to} rev=${report.rev} actors=${report.actors} hash=${report.dyn_hash ?? 'none'} marker=${report.backend_file}`,
          );
        }
        return;
      }
      const result = await migratePlayerToDyn(store, id);
      if (values.json === true) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.migrated) {
        console.log(
          `DYN MIGRATE ${id} player=${result.player_id} pos=${result.player_pos?.join(',')} base=${result.base?.hash ?? 'none'} dyn=${result.dyn?.dyn_hash ?? 'none'}`,
        );
      } else {
        console.log(`DYN MIGRATE ${id} NONE no player in static package`);
      }
      return;
    }
    if (sub === 'export') {
      const target = str(values.to);
      if (target !== 'json') {
        throw new Error('--to json is required for dyn export');
      }
      const report = await exportDynToJson(store, id);
      if (values.json === true) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `DYN EXPORT ${id} ${report.from}->${report.to} rev=${report.rev} actors=${report.actors} hash=${report.dyn_hash ?? 'none'} marker=${report.backend_file}`,
        );
      }
      return;
    }
    if (sub === 'archive') {
      const reason = str(values.reason);
      const report = await archiveSqliteDynState(store, id, {
        ...(values.clear === true ? { clear: true } : {}),
        ...(reason === undefined ? {} : { reason }),
      });
      if (values.json === true) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `DYN ARCHIVE ${id} archive=${report.archive_id} rev=${report.rev} actors=${report.actors} hash=${report.dyn_hash ?? 'none'} cleared=${report.cleared}`,
        );
      }
      return;
    }
    if (sub === 'conflicts') {
      const limit = int(values.limit) ?? 50;
      const rows = await listSqliteDynConflicts(store, id, limit);
      if (values.json === true) {
        console.log(JSON.stringify({ map_id: id, conflicts: rows }, null, 2));
      } else {
        console.log(`DYN CONFLICTS ${id} count=${rows.length}`);
        for (const row of rows) {
          console.log(
            `${row.id} actor=${row.actor_id ?? '*'} op=${row.operation ?? '-'} rev=${row.expected_rev ?? '-'} version=${row.expected_version ?? '-'} at=${row.created_at.toFixed(3)} ${row.message}`,
          );
        }
      }
      return;
    }
    if (sub === 'verify') {
      await runDynVerify(store, id, values);
      return;
    }
    if (sub === 'show') {
      await runDynShow(store, id, values);
      return;
    }
    if (sub === 'list') {
      await runDynList(store, id, values);
      return;
    }
    if (sub === 'set') {
      await runDynSet(store, id, requirePositional(positionals, 3, 'actor id'), values);
      return;
    }
    if (sub === 'move') {
      await runDynMove(
        store,
        id,
        requirePositional(positionals, 3, 'actor id'),
        requirePositional(positionals, 4, 'tile x,y'),
        values,
      );
      return;
    }
    if (sub === 'remove') {
      await runDynRemove(store, id, requirePositional(positionals, 3, 'actor id'), values);
      return;
    }
    if (sub === 'apply') {
      await runDynApply(store, id, values);
      return;
    }
    if (sub === 'expire') {
      await runDynExpire(store, id, values);
      return;
    }
    if (sub === 'sweep') {
      await runDynSweep(store, id, values);
      return;
    }
    if (sub === 'candidates') {
      await runDynCandidates(store, id, values);
      return;
    }
    if (sub === 'promote') {
      await runDynPromote(store, id, requirePositional(positionals, 3, 'actor id'), values);
      return;
    }
    if (sub === 'demote') {
      await runDynDemote(store, id, requirePositional(positionals, 3, 'actor id'), values);
      return;
    }
    if (sub === 'upgrade') {
      await runDynUpgrade(store, id, values);
      return;
    }
    throw new Error(`unknown dyn subcommand: ${sub}`);
  }

  if (command === 'log') {
    await runLogCommand(store, positionals[1] ?? 'list', positionals, values);
    return;
  }

  if (command === 'nav') {
    const sub = positionals[1] ?? 'experience';
    const id = requirePositional(positionals, 2, 'map id');
    const loaded = await store.load(id);
    if (sub === 'learn') {
      const file = str(values.file);
      if (file === undefined) throw new Error('--file is required for nav learn');
      const raw = await readJsonInput(store, file);
      const points = parseTraversalPoints(raw);
      const before = await loadExperienceFor(store, id, loaded.base.hash, loaded.base.version);
      const time = float(values.time);
      const risk = float(values.risk);
      const learned = learnFromTraversal(
        before,
        points,
        {
          ...(time === undefined ? {} : { time }),
          ...(risk === undefined ? {} : { risk }),
          ...(values.fail === true ? { ok: false } : { ok: true }),
        },
        { source: str(values.source) ?? 'player' },
      );
      await writeExperience(store, learned.graph);
      console.log(
        `NAV LEARN ${id} nodes=+${learned.nodes} edges=+${learned.edges} total_nodes=${learned.graph.nodes.length} total_edges=${learned.graph.edges.length}`,
      );
      return;
    }
    if (sub === 'experience') {
      const graph = await loadExperienceFor(store, id, loaded.base.hash, loaded.base.version);
      const [width, height] = loaded.base.coord.size;
      const maintained =
        values.prune === true
          ? await maintainExperience(
              store,
              graph,
              loaded.walkable,
              width,
              height,
            )
          : { graph, removed: 0 };
      const summary = experienceSummary(maintained.graph);
      if (values.json === true) {
        console.log(
          JSON.stringify(
            { ...summary, base_hash: loaded.base.hash, version: loaded.base.version, pruned: maintained.removed },
            null,
            2,
          ),
        );
      } else {
        console.log(
          `NAV EXPERIENCE ${id} nodes=${summary.nodes} edges=${summary.edges} success=${summary.average_success.toFixed(2)} pruned=${maintained.removed}`,
        );
      }
      return;
    }
    throw new Error('nav action must be learn|experience');
  }

  if (command === 'var') {
    await runVarCommand(store, positionals[1] ?? 'list', positionals, values);
    return;
  }

  if (command === 'verify' && values.dyn === true) {
    const all = values.all === true;
    const ids = all
      ? await listMapIds(store)
      : [requirePositional(positionals, 1, 'map id')];
    for (const id of ids) {
      await runDynVerify(store, id, values);
    }
    return;
  }

  if (command === 'manifest') {
    const sub = positionals[1] ?? 'build';
    const setId = str(values.set) ?? 'default';
    if (sub === 'build') {
      const spec = await loadMapSetSpec(store, setId, str(values.spec));
      const manifest = await buildMapSetManifest(store, spec);
      const path =
        values['no-write'] === true
          ? undefined
          : await writeMapSetManifest(store, manifest);
      if (values.json === true) {
        console.log(
          JSON.stringify(
            {
              set_id: manifest.set_id,
              maps: Object.keys(manifest.maps).length,
              edges: Object.keys(manifest.edges).length,
              assets: Object.keys(manifest.assets).length,
              set_hash: manifest.set_hash,
              manifest_hash: manifest.manifest_hash,
              path: path ?? null,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          `MAPSET ${manifest.set_id} maps=${Object.keys(manifest.maps).length} edges=${Object.keys(manifest.edges).length} assets=${Object.keys(manifest.assets).length}`,
        );
        console.log(`SET set_hash=${manifest.set_hash}`);
        console.log(`MANIFEST manifest_hash=${manifest.manifest_hash}`);
        console.log(path === undefined ? 'DRY no manifest written' : `WROTE ${path}`);
      }
      return;
    }
    if (sub === 'verify') {
      await runManifestVerify(store, values);
      return;
    }
    throw new Error(`unknown manifest subcommand: ${sub}`);
  }

  if (command === 'verify' && (values.set !== undefined || values.manifest !== undefined)) {
    await runManifestVerify(store, values);
    return;
  }

  if (command === 'init') {
    const id = requirePositional(positionals, 1, 'map id');
    const preset = (str(values.preset) ?? 'empty') as FixtureKind;
    if (!['empty', 'maze', 'rooms', 'choke'].includes(preset)) {
      throw new Error(`unknown preset ${preset}`);
    }
    const result = generateFixture(preset, {
      id,
      name: str(values.name) ?? id,
      game: gameId(values.game),
      width: int(values.width),
      height: int(values.height),
      seed: int(values.seed),
    });
    const derived = deriveMap(result, {});
    applyDerived(result.base, derived);
    const saved = await store.save(result.base, result);
    await finalizeMap(store, id);
    printMap(saved);
    for (const warning of result.warnings) console.log(`W ${warning}`);
    if (values.freeze) {
      await printFrozen(store, id, values as Record<string, unknown>, 'cli-pipeline');
    }
    return;
  }

  if (command === 'import') {
    const file = requirePositional(positionals, 1, 'input file');
    const id = str(values.id);
    if (!id) throw new Error('--id is required');
    const walkableMode = str(values['walkable-mode']);
    if (walkableMode !== undefined && walkableMode !== 'solid' && walkableMode !== 'open') {
      throw new Error('--walkable-mode must be solid or open');
    }
    const result = await importFile(
      file,
      {
        id,
        name: str(values.name) ?? id,
        game: gameId(values.game),
        walkableMode,
        levelId: str(values.level),
      },
      str(values.format) as ImportFormat | undefined,
      store.safeFs,
    );
    const regionOverrides = await loadRegionOverrides(id, store.root, store.safeFs);
    const derived = deriveMap(result, {
      ...(regionOverrides === undefined ? {} : { regionOverrides }),
    });
    applyDerived(result.base, derived);
    const saved = await store.save(result.base, result);
    await finalizeMap(store, id);
    printMap(saved);
    for (const warning of result.warnings) console.log(`W ${warning}`);
    if (values.freeze) {
      await printFrozen(store, id, values as Record<string, unknown>, 'cli-pipeline');
    }
    return;
  }

  if (command === 'build-image') {
    const id = str(values.id);
    if (!id) throw new Error('--id is required');
    const inputDir = str(values.input);
    const stitched = str(values.stitched);
    if (inputDir === undefined && stitched === undefined) {
      throw new Error('--input or --stitched is required');
    }
    const tileRaw = str(values.tile);
    const tileSize =
      tileRaw === undefined || tileRaw === 'auto' ? 'auto' : int(tileRaw);
    if (tileSize === undefined) throw new Error('--tile must be auto or a positive integer');
    const dedupPercent = float(values.dedup) ?? 95;
    if (dedupPercent < 0 || dedupPercent > 100 || (dedupPercent > 0 && dedupPercent < 50)) {
      throw new Error('--dedup must be 0 or between 50 and 100');
    }
    const startedAt = performance.now();
    const result = await buildImageMap({
      id,
      name: str(values.name) ?? id,
      game: gameId(values.game),
      gameName: str(values['game-name']),
      inputDir,
      pattern: str(values.pattern) ?? '*.png',
      stitchedPath: stitched,
      tileSize,
      characters: !values['no-characters'],
      characterSeeds: parseCharacterSeeds(str(values.characters)),
      maxShift: int(values['max-shift']),
      cropToContent: !values['no-crop'],
      dedupPercent,
      sourceScale: int(values['source-scale']),
      outDir: str(values.out) ?? (process.env.DSH_MAP_ROOT?.trim() || 'maps'),
      safeFs: store.safeFs,
    });
    const elapsedMs = performance.now() - startedAt;
    printMap(result.base);
    console.log(
      `IMAGE ${result.manifest.renders.withCharacters} tile=${result.manifest.tileSize} origin=${result.manifest.origin[0]},${result.manifest.origin[1]} filled=${result.manifest.coverage.canvas.toFixed(3)} content=${result.manifest.coverage.content.toFixed(3)} walkable=${result.manifest.coverage.walkable.toFixed(3)} textures=${result.manifest.uniqueTextures ?? '?'}/${result.manifest.rawTextures ?? '?'} merged=${result.manifest.mergedTextures ?? 0} audit=${result.manifest.dedupAuditPairs ?? 0} characters=${result.manifest.characters.map((record) => record.id).join(',') || 'none'} time=${Math.round(result.timings.total ?? elapsedMs)}ms`,
    );
    const player = result.dyn?.actors.find((actor) => actor.kind === 'player');
    console.log(
      player === undefined
        ? 'DYN none'
        : `DYN ${player.id} pos=${player.pos[0]},${player.pos[1]} hash=${result.dyn?.dyn_hash ?? 'none'}`,
    );
    for (const warning of result.warnings) console.log(`W ${warning}`);
    // `build-image` was the one `--freeze` path that never read its own flag: the command returned here and
    // the map stayed a draft, so a pipeline that asked for a frozen map silently got an editable one.
    if (values.freeze === true) {
      await printFrozen(store, id, values as Record<string, unknown>, 'cli-pipeline');
    }
    return;
  }

  if (command === 'vision') {
    const file = requirePositional(positionals, 1, 'video file');
    const id = str(values.id);
    if (!id) throw new Error('--id is required');
    const config: VisionConfig = {
      crop: parseCrop(str(values.crop)),
      tile: parseTile(str(values.tile)),
      origin: parseOrigin(str(values.origin)),
      fps: int(values.fps) ?? 10,
      hudRows: int(values['hud-rows']) ?? 2,
      height: int(values.height) ?? 15,
      minConfidence: float(values['min-confidence']) ?? 0.55,
      maxShiftTiles: int(values['max-shift']) ?? 6,
      jumpHeight: int(values['jump-height']) ?? 4,
      jumpDistance: int(values['jump-distance']) ?? 5,
    };
    if (
      config.crop.width <= 0 ||
      config.crop.height <= 0 ||
      config.tile.width <= 0 ||
      config.tile.height <= 0 ||
      config.fps <= 0 ||
      config.hudRows < 0 ||
      config.height <= 0 ||
      config.minConfidence < 0 ||
      config.minConfidence > 1 ||
      config.maxShiftTiles < 0 ||
      config.jumpHeight <= 0 ||
      config.jumpDistance <= 0
    ) {
      throw new Error('invalid vision frame configuration');
    }
    const overridesPath = str(values.overrides);
    let overrides: Record<string, TileLabel> | undefined;
    if (overridesPath !== undefined) {
      const parsed = JSON.parse(
        await store.safeFs.readText({ path: overridesPath, mode: 'read', purpose: 'input' }),
      ) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('--overrides must contain a JSON object of "x,y": label');
      }
      overrides = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          overrides[key] = value as TileLabel;
        }
      }
    }
    const startedAt = performance.now();
    const result = await buildVisionMapFromVideo(file, config, {
      id,
      name: str(values.name) ?? id,
      game: gameId(values.game),
      ffmpeg: str(values.ffmpeg),
      safeFs: store.safeFs,
      ...(overrides === undefined ? {} : { overrides }),
      onProgress: (frames) => {
        if (frames % 50 === 0) console.error(`vision: ${frames} frames`);
      },
    });
    const elapsedMs = performance.now() - startedAt;
    const saved = await store.save(result.base, { solid: result.solid });
    const tiles = [...result.stats.entries()].map(([key, stat]) => {
      const [x = 0, y = 0] = key.split(',').map(Number);
      return { x, y, label: stat.label, confidence: stat.confidence, total: stat.total };
    });
    const visionText = `${JSON.stringify({ summary: result.summary, tiles }, null, 2)}\n`;
    await store.safeFs.writeFileAtomic(
      { path: join(store.dirFor(id), 'vision.json'), mode: 'write', purpose: 'map' },
      visionText,
    );
    await store.updateManifest(id, { files: { 'vision.json': sha256(visionText) } });
    if (!values['no-preview']) {
      await finalizeMap(store, id);
    }
    printMap(saved);
    console.log(
      `VISION ${saved.coord.size[0]}x${saved.coord.size[1]} solid=${result.summary.solidTiles} unknown=${result.summary.unknownTiles} platforms=${result.summary.platforms} pipes=${result.summary.pipes} jumps=${result.summary.jumpLinks} flagpole=${result.summary.flagpole?.detected ? 'yes' : 'no'} time=${Math.round(elapsedMs)}ms`,
    );
    if (values.freeze) await printFrozen(store, id, values as Record<string, unknown>, 'cli-pipeline');
    return;
  }

  if (command === 'calibrate') {
    const all = values.all === true;
    const dryRun = values['dry-run'] === true;
    const ids = all
      ? await listMapIds(store)
      : [requirePositional(positionals, 1, 'map id')];
    for (const id of ids) {
      const loaded = await store.load(id, { allowLegacySchema: true });
      if (loaded.base.meta.status === 'completed') {
        console.log(`SKIP ${id} completed`);
        continue;
      }
      let visual: unknown;
      try {
        visual = JSON.parse(
          await store.safeFs.readText({
            path: join(store.dirFor(id), 'visual.json'),
            mode: 'read',
            purpose: 'map',
          }),
        );
      } catch {
        visual = undefined;
      }
      const patch = deriveCalibration(loaded.base, visual);
      const current = loaded.base.coord.calibration;
      if (all && current !== undefined) {
        const currentMetric = current.type === 'affine2d' || current.type === 'homography3x3';
        const nextMetric =
          patch.calibration.type === 'affine2d' || patch.calibration.type === 'homography3x3';
        if (currentMetric || !nextMetric) {
          console.log(`SKIP ${id} calibration present`);
          continue;
        }
      }
      const line = `CALIBRATE ${id} ${describeCalibration(patch)}`;
      if (dryRun) {
        console.log(`DRY ${line}`);
        continue;
      }
      loaded.base.coord.calibration = patch.calibration;
      if (patch.screen === undefined) delete loaded.base.coord.screen;
      else loaded.base.coord.screen = patch.screen;
      const before = loaded.base.version;
      const saved = await store.save(
        loaded.base,
        { walkable: loaded.walkable, solid: loaded.solid, terrain: loaded.terrain },
        { allowLegacySchema: true },
      );
      console.log(`${line} v${before}->v${saved.version}`);
    }
    return;
  }

  if (command === 'migrate-layout') {
    const all = values.all === true;
    const ids = all
      ? await listMapIds(store)
      : [requirePositional(positionals, 1, 'map id')];
    for (const id of ids) {
      const raw = JSON.parse(
        await store.safeFs.readText({
          path: join(store.dirFor(id), 'base.json'),
          mode: 'read',
          purpose: 'map',
        }),
      ) as BaseMap;
      const chunked =
        raw.layers.walkable?.chunked === true || raw.layers.solid?.chunked === true;
      if (chunked && /^[a-z0-9][a-z0-9_.-]*$/.test(raw.game)) {
        console.log(`SKIP ${id} already migrated`);
        continue;
      }
      const game = str(values.game) ?? defaultGameId(id);
      const saved = await store.migrateLayout(id, {
        game,
        ...(str(values['game-name']) === undefined ? {} : { gameName: str(values['game-name'])! }),
        evidence: 'migrate-layout',
      });
      printMap(saved);
      console.log(`CHUNKS ${id} game=${saved.game} stride=${saved.layers.walkable?.stride ?? 8}`);
    }
    return;
  }

  if (command === 'finalize') {
    const all = values.all === true;
    const ids = all
      ? await listMapIds(store)
      : [requirePositional(positionals, 1, 'map id')];
    for (const id of ids) {
      const { validation, preview } = await finalizeMap(store, id);
      console.log(
        `FINALIZE ${id} pass=${validation.summary.pass} fail=${validation.summary.fail} skip=${validation.summary.skip} unmeasured=${validation.summary.unmeasured} preview=${preview.pngPath}`,
      );
    }
    return;
  }

  if (command === 'derive') {
    const all = values.all === true;
    const ids = all
      ? await listMapIds(store)
      : [requirePositional(positionals, 1, 'map id')];
    for (const id of ids) {
      const loaded = await store.load(id);
      if (loaded.base.meta.status === 'completed') {
        console.log(`SKIP ${id} completed`);
        continue;
      }
      const regionOverrides = await loadRegionOverrides(id, store.root, store.safeFs);
      const derived = deriveMap(loaded, {
        ...(regionOverrides === undefined ? {} : { regionOverrides }),
      });
      applyDerived(loaded.base, derived);
      const saved = await store.save(loaded.base, {
        walkable: loaded.walkable,
        solid: loaded.solid,
        terrain: loaded.terrain,
      });
      console.log(
        `DERIVE ${id} regions=${derived.regions.length} chokes=${derived.chokes.length} routes=${derived.routes.length} v${saved.version}`,
      );
    }
    return;
  }

  if (command === 'verify') {
    const all = values.all === true;
    // `--all` needs the full list so directories without base.json can be named
    // without turning them into failures; `listMapIds` only returns ids.
    const listedForAll = all ? await store.listWithStatus() : undefined;
    if (listedForAll?.degraded === true) {
      throw new MapStoreError(
        listedForAll.error?.code ?? 'MAP_STORE_DEGRADED',
        listedForAll.error?.message ?? 'map store is degraded',
      );
    }
    const ids =
      listedForAll !== undefined
        ? listedForAll.maps.map((map) => map.id)
        : [requirePositional(positionals, 1, 'map id')];
    if (all && values.json !== true && listedForAll?.ignored !== undefined) {
      for (const id of listedForAll.ignored) console.log(`IGNORED ${id} (no base.json)`);
    }
    const expected = str(values.expect);
    if (all && expected !== undefined) {
      throw new Error('--expect requires a single map id');
    }
    let failed = false;
    const strictValidation = values['strict-validation'] === true;
    for (const id of ids) {
      const report = await store.verify(id);
      if (values.json === true) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const hashes = report.hashes;
        console.log(
          `VERIFY ${id} ${report.ok ? 'OK' : 'FAIL'} profile=${report.hash_profile} content=${hashes.content} visual=${hashes.visual ?? 'none'} files=${hashes.files ?? 'none'} freeze=${hashes.freeze ?? 'none'} checked=${report.files_checked}`,
        );
        for (const issue of report.issues) {
          console.log(
            `E ${issue.code} ${issue.path} expected=${issue.expected ?? '?'} actual=${issue.actual ?? 'missing'}`,
          );
        }
        // The report state is printed on its own line and does not affect `ok`:
        // integris files with an outdated quality report is a normal state after a
        // checker change, not a corrupt map.
        if (report.validation.status !== 'ok') {
          const reason =
            report.validation.detail === undefined ? '' : ` ${report.validation.detail}`;
          console.log(`VALIDATION ${report.validation.status.toUpperCase()} ${id}${reason}`);
        }
      }
      if (expected !== undefined) {
        const field = str(values.field) ?? 'content';
        if (field !== 'content' && field !== 'visual' && field !== 'files' && field !== 'freeze') {
          throw new Error('--field must be content|visual|files|freeze');
        }
        const actual = report.hashes[field];
        if (actual !== expected) {
          console.log(`EXPECT ${field} ${actual ?? 'null'} != ${expected}`);
          failed = true;
        }
      }
      if (!report.ok) failed = true;
      if (strictValidation && report.validation.status !== 'ok') failed = true;
    }
    if (failed) process.exitCode = 1;
    // Say what this command does and does not check. `verify` was repeatedly read
    // as a quality gate, which made a passing `--all` look stronger than it is.
    if (all && values.json !== true) {
      console.log(
        'NOTE verify --all checks hashes and file integrity only; it does not judge map quality. ' +
          'Quality is `mapforge validate` (B-01..B-26) and the freeze gate.',
      );
    }
    return;
  }

  if (command === 'rehash') {
    const all = values.all === true;
    const ids = all
      ? await listMapIds(store)
      : [requirePositional(positionals, 1, 'map id')];
    const dryRun = values['dry-run'] === true;
    for (const id of ids) {
      const loaded = await store.load(id);
      if (loaded.base.meta.status === 'completed') {
        console.log(`SKIP ${id} completed`);
        continue;
      }
      const beforeProfile = loaded.hash_profile ?? 'dsh-map/hash/1';
      const beforeHash = loaded.base.hash;
      if (dryRun) {
        console.log(`DRY REHASH ${id} ${beforeProfile} ${beforeHash} -> dsh-map/hash/2`);
        continue;
      }
      const saved = await store.rehash(id);
      await finalizeMap(store, id);
      console.log(`REHASH ${id} ${beforeProfile} ${beforeHash} -> dsh-map/hash/2 ${saved.hash}`);
    }
    return;
  }

  if (command === 'validate') {
    const id = requirePositional(positionals, 1, 'map id');
    const loaded = await store.load(id);
    const issues = validateBase(
      loaded.base,
      layersOf(loaded),
      { visualHash: loaded.visual_hash ?? null },
    );
    console.log(formatIssues(issues));
    if (issues.some((issue) => issue.level === 'error')) process.exitCode = 1;
    return;
  }

  if (command === 'freeze') {
    const id = requirePositional(positionals, 1, 'map id');
    await printFrozen(store, id, values as Record<string, unknown>, 'cli-explicit');
    return;
  }

  if (command === 'viewer') {
    const id = requirePositional(positionals, 1, 'map id');
    const loaded = await store.load(id);
    const dyn = await loadDynState(store, id);
    const facts =
      dyn === undefined ? [] : evaluateDynActors(dyn.state.actors, nowFrom(values));
    const requested = renderView(values.view);
    const views: RenderViewId[] =
      requested === undefined
        ? ['top_down', 'isometric', 'hex', 'side_view', 'grid_fp', 'point_click']
        : [requested];
    const scale = int(values.scale);
    if (scale !== undefined && scale <= 0) throw new Error('--scale must be positive');
    const padding = float(values.padding);
    if (padding !== undefined && padding < 0) throw new Error('--padding must be non-negative');
    const from = str(values.from);
    const to = str(values.to);
    if ((from === undefined) !== (to === undefined)) {
      throw new Error('use --from and --to together');
    }
    const route =
      from !== undefined && to !== undefined
        ? viewRoute(loaded, from, to, facts)
        : undefined;
    const frames = views.map((view) =>
      buildRenderFrame(loaded, {
        view,
        ...(scale === undefined ? {} : { scale }),
        ...(padding === undefined ? {} : { padding }),
        ...(route === undefined ? {} : { route }),
        dyn: facts,
      }),
    );
    const html = renderViewerHtml(frames, {
      title: `${loaded.base.id} · ${loaded.base.name}`,
    });
    const path = join(store.dirFor(id), 'viewer.html');
    await store.safeFs.writeFileAtomic({ path, mode: 'write', purpose: 'map' }, html);
    console.log(`VIEWER ${path} views=${views.join(',')} bytes=${Buffer.byteLength(html)}`);
    return;
  }

  if (command === 'view') {
    const id = requirePositional(positionals, 1, 'map id');
    if (values.svg === true && values.json === true) {
      throw new Error('use either --svg or --json, not both');
    }
    const loaded = await store.load(id);
    const dyn = await loadDynState(store, id);
    const facts =
      dyn === undefined ? [] : evaluateDynActors(dyn.state.actors, nowFrom(values));
    const view = renderView(values.view) ?? resolveViewId(loaded.base);
    const scale = int(values.scale);
    if (scale !== undefined && scale <= 0) throw new Error('--scale must be positive');
    const padding = float(values.padding);
    if (padding !== undefined && padding < 0) throw new Error('--padding must be non-negative');
    const from = str(values.from);
    const to = str(values.to);
    if ((from === undefined) !== (to === undefined)) {
      throw new Error('use --from and --to together');
    }
    const route =
      from !== undefined && to !== undefined
        ? viewRoute(loaded, from, to, facts)
        : undefined;
    const frame = buildRenderFrame(loaded, {
      view,
      ...(scale === undefined ? {} : { scale }),
      ...(padding === undefined ? {} : { padding }),
      ...(route === undefined ? {} : { route }),
      dyn: facts,
    });
    if (values.svg === true) {
      console.log(frameToSvg(frame));
    } else if (values.json === true) {
      console.log(JSON.stringify(frame, null, 2));
    } else {
      console.log(
        `VIEW ${id} view=${view} size=${frame.width}x${frame.height} primitives=${frame.primitives.length} terrain=${frame.stats.terrain} entities=${frame.stats.entities} dyn=${frame.stats.dyn} route=${frame.stats.route}`,
      );
    }
    return;
  }

  if (command === 'preview') {
    const id = requirePositional(positionals, 1, 'map id');
    const loaded = await store.load(id);
    let previewMap = loaded;
    if (values.context !== undefined || values['context-file'] !== undefined) {
      const context = await varContextFrom(store, values);
      previewMap = mergeVarSet(loaded, await loadActiveVarSet(store, id, context));
    }
    const view = renderView(values.view);
    const result = await writePreviewArtifacts(store, previewMap, {
      ...(int(values.scale) === undefined ? {} : { scale: int(values.scale)! }),
      ...(values.at === undefined ? {} : { now: nowFrom(values) }),
      ...(view === undefined ? {} : { view }),
    });
    const target = str(values.file);
    if (target !== undefined) {
      await store.safeFs.writeFileAtomic(
        { path: target, mode: 'write', purpose: 'input' },
        await store.safeFs.readFile({
          path: result.svgPath,
          mode: 'read',
          purpose: 'map',
        }),
      );
    }
    console.log(`PREVIEW ${result.pngPath}`);
    console.log(`PREVIEW ${result.svgPath}`);
    return;
  }

  if (command === 'status') {
    const id = requirePositional(positionals, 1, 'map id');
    const loaded = await store.load(id);
    const base = loaded.base;
    console.log(`MAP ${base.id}`);
    console.log(`name ${base.name}`);
    console.log(`game ${base.game}`);
    console.log(`version ${base.version}`);
    console.log(`status ${base.meta.status}`);
    console.log(`size ${base.coord.size[0]}x${base.coord.size[1]}`);
    console.log(`walkable ${loaded.walkable ? 'yes' : 'no'}`);
    console.log(`solid ${loaded.solid ? 'yes' : 'no'}`);
    console.log(`terrain ${loaded.terrain ? 'yes' : 'no'}`);
    if (base.coord.screen) {
      console.log(`screen ${base.coord.screen[0]}x${base.coord.screen[1]}`);
    }
    if (base.coord.calibration) {
      console.log(
        `calibration ${base.coord.calibration.type} rmse=${base.coord.calibration.rmse} matrix=[${base.coord.calibration.matrix.join(',')}]`,
      );
    }
    console.log(`hash ${base.hash}`);
    console.log(`hash_profile ${loaded.hash_profile ?? 'dsh-map/hash/1'}`);
    if (loaded.visual_hash) console.log(`visual_hash ${loaded.visual_hash}`);
    if (loaded.files_hash) console.log(`files_hash ${loaded.files_hash}`);
    if (base.meta.freeze_hash) console.log(`freeze ${base.meta.freeze_hash}`);
    return;
  }

  if (command === 'list') {
    const listed = await store.listWithStatus();
    if (listed.degraded) {
      console.error(
        `DEGRADED ${listed.error?.code ?? 'MAP_STORE_DEGRADED'}: ${
          listed.error?.message ?? 'map store is degraded'
        }`,
      );
      process.exitCode = 1;
    }
    const maps = listed.maps;
    if (maps.length === 0) {
      console.log(listed.degraded ? 'NO MAPS (DEGRADED)' : 'NO MAPS');
      return;
    }
    for (const map of maps) {
      console.log(
        `${map.id} v${map.version} ${map.status} ${map.size[0]}x${map.size[1]} ${map.name}`,
      );
    }
    return;
  }

  if (command === 'interpret') {
    // P2/P2.5 write artifacts to a scratch directory and never touch `maps/`. P4 adds `--write-base`,
    // which is the one path that stores a map — and it only accepts an `_interpret_` id, so a script
    // cannot overwrite `maps/rpg_dungeon_2` by accident while this pipeline is under verification.
    const inputDir = positionals[1];
    if (inputDir === undefined) {
      console.error('E INTERPRET_NO_INPUT: mapforge interpret <dir> [--id S] [--tile N] [--dedupe] [--out DIR] [--json] [--report-on-refused] [--write-base] [--name S] [--game S]');
      process.exitCode = 1;
      return;
    }
    const reportOnRefused = values['report-on-refused'] === true;
    const tileArg = str(values.tile);
    const tile = tileArg === undefined ? 32 : Number.parseInt(tileArg, 10);
    if (!Number.isFinite(tile) || tile <= 0) {
      console.error(`E INTERPRET_BAD_TILE: --tile must be a positive integer, got ${JSON.stringify(tileArg)}`);
      process.exitCode = 1;
      return;
    }

    const writeBase = values['write-base'] === true;
    const baseId = str(values.id);
    if (writeBase && baseId === undefined) {
      console.error('E INTERPRET_NO_ID: --write-base requires --id');
      process.exitCode = 1;
      return;
    }
    if (writeBase && baseId !== undefined && !baseId.startsWith('_interpret_')) {
      console.error(
        `E INTERPRET_ID_PREFIX: --write-base only writes ids beginning with "_interpret_" while the ` +
          `pipeline is under verification (got ${JSON.stringify(baseId)}). ` +
          `Next: pass --id _interpret_<something>`,
      );
      process.exitCode = 1;
      return;
    }

    // Both write roots are decided before any frame is read. Runs after the id checks so an id typo
    // reports INTERPRET_ID_PREFIX rather than a path error.
    const targets = checkWriteTargets({
      writeBase,
      mapsRoot: str(values['maps-root']),
      out: str(values.out),
      cwd: process.cwd(),
    });
    if (!targets.ok) {
      console.error(`E ${targets.code}: ${targets.message}`);
      process.exitCode = 1;
      return;
    }
    const target = targets.out;

    const safeFs = createSafeFs({
      ...resolveSecurityConfig({
        storeRoot: target,
        mode: 'strict',
        inputRoots: [inputDir],
        audit: { enabled: false },
      }),
    });

    const started = Date.now();
    try {
      const run = await interpretFrames({
        inputDir,
        tile,
        dedupe: values.dedupe === true,
        safeFs,
        onRefused: reportOnRefused ? 'report' : 'throw',
        // The only path that needs a texture layer pays for it here, while the frame buffers are alive.
        textures: writeBase,
      });
      const written = await writeInterpretReport(target, run.artifacts, { safeFs });
      console.log(
        `INTERPRET ${run.grid.width}x${run.grid.height} cells=${run.grid.width * run.grid.height} frames=${run.report.extent.frames_placed}/${run.report.extent.frames_total} covered=${(run.report.extent.covered_ratio * 100).toFixed(1)}% ${((Date.now() - started) / 1000).toFixed(1)}s`,
      );
      if (run.refused !== undefined) {
        console.log(`REFUSED ${run.refused.reason}: ${run.refused.measured.w.toFixed(1)}x${run.refused.measured.h.toFixed(1)} tiles, density ${run.refused.density.toFixed(2)}`);
      }
      console.log(`WROTE ${written.gridPath}`);
      console.log(`WROTE ${written.reportPath}`);
      console.log(`WROTE ${written.provenancePath}`);

      if (writeBase && baseId !== undefined) {
        // A refused layout must never become a stored map, whatever the flags say.
        if (run.refused !== undefined) {
          console.error(
            `E INTERPRET_REFUSED: refusing to write BASE ${baseId} from a refused layout (${run.refused.reason})`,
          );
          process.exitCode = 2;
          return;
        }
        if (run.textures === undefined) {
          throw Object.assign(
            new Error('internal: interpretFrames({ textures: true }) returned no textures for --write-base'),
            { code: 'INTERPRET_TEXTURES_MISSING' },
          );
        }
        // No `?? 'maps'`. `checkWriteTargets` already refused a missing or in-repository root.
        const storeRoot = targets.root;
        const store = new MapStore(storeRoot, {
          safeFs: buildCliSafeFs(storeRoot, values as Record<string, unknown>),
        });
        const emitted = await emitBase(store, run, {
          id: baseId,
          tile,
          textures: run.textures,
          allowReplace: values.replace === true,
          ...(str(values.name) === undefined ? {} : { name: str(values.name)! }),
          ...(str(values.game) === undefined ? {} : { game: str(values.game)! }),
        });
        console.log(
          `BASE ${emitted.base.id} cells=${String(emitted.summary.cells)} observed=${String(emitted.summary.observed)} ` +
            `low_conf=${String(emitted.summary.lowConfidence)} unresolved=${String(emitted.summary.unresolvedComponents)} ` +
            `coverage=${(emitted.summary.coverageRatio * 100).toFixed(1)}% frames_covered=${(emitted.summary.framesCovered * 100).toFixed(1)}%`,
        );
        console.log(`STORE ${storeRoot}`);
        console.log(`WROTE ${resolve(storeRoot, baseId, 'base.json')}`);
        console.log(`WROTE ${resolve(storeRoot, baseId, emitted.provenancePath)}`);
        console.log(`WROTE ${resolve(storeRoot, baseId, emitted.reportPath)}`);
      }

      if (values.json === true) console.log(run.artifacts.json);
      // A refusal reported through `--report-on-refused` is still a refusal: the artifacts are
      // written for diagnosis, but the exit code says the map is not usable.
      if (run.refused !== undefined) process.exitCode = 2;
    } catch (error) {
      const typed = error as { code?: string; message?: string };
      console.error(`E ${typed.code ?? 'INTERPRET_FAILED'}: ${typed.message ?? String(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`unknown command ${command}`);
}

main().catch((error: unknown) => {
  if (error instanceof MapStoreError) {
    console.error(`E ${error.code}: ${error.message}`);
  } else if (error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string') {
    console.error(`E ${(error as Error & { code: string }).code}: ${error.message}`);
  } else if (error instanceof Error) {
    console.error(`E ERROR: ${error.message}`);
  } else {
    console.error(`E ERROR: ${String(error)}`);
  }
  process.exitCode = 1;
});

