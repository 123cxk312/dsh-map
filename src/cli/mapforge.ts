#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { dirname, join } from 'node:path';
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
import { loadDynState, verifyDyn } from '../map/dyn-store.ts';
import { sha256 } from '../map/hash.ts';
import { writePreviewArtifacts } from '../map/preview-image.ts';
import { MapStore, MapStoreError } from '../map/store.ts';
import { runValidationReport } from '../map/validation-report.ts';
import { mergeVarSet } from '../map/merge.ts';
import {
  listVarIds,
  loadActiveVarSet,
  loadAllVars,
  loadVar,
  writeVar,
} from '../map/var-store.ts';
import { varSetHash, parseVarContext, parseVarPatch, type VarSet } from '../map/var.ts';
import { writeVarPreview } from '../map/var-preview.ts';
import {
  buildMapSetManifest,
  loadMapSetManifest,
  loadMapSetSpec,
  verifyMapSet,
  writeMapSetManifest,
} from '../map/manifest.ts';
import type { BaseMap } from '../map/types.ts';
import { formatIssues, validateBase } from '../map/validate.ts';
import { buildVisionMapFromVideo } from '../vision/index.ts';
import type { CropSpec, OriginSpec, TileLabel, TileSize, VisionConfig } from '../vision/types.ts';
import { buildImageMap, parseCharacterSeeds } from '../image/build.ts';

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
                       [--max-shift N] [--out DIR]

  mapforge vision <video> --id <id> [--name S] [--game S]
                      [--crop WxH+X+Y] [--tile WxH] [--origin X,Y]
                      [--fps N] [--hud-rows N] [--height N]
                      [--min-confidence N] [--max-shift N]
                      [--jump-height N] [--jump-distance N] [--overrides PATH]
                      [--ffmpeg PATH] [--freeze] [--no-preview] [--out DIR]

  mapforge calibrate <id> [--all] [--dry-run] [--out DIR]
  mapforge migrate-layout <id> [--all] [--game ID] [--game-name S] [--out DIR]
  mapforge derive <id> [--all] [--out DIR]
  mapforge finalize <id> [--all] [--out DIR]
  mapforge verify <id>|--all [--expect HASH] [--field content|visual|files|freeze] [--files] [--json] [--out DIR]
  mapforge verify <id> --dyn [--json] [--out DIR]
  mapforge verify --set ID [--manifest PATH] [--json] [--out DIR]
  mapforge dyn migrate <id> [--json] [--out DIR]
  mapforge dyn verify <id> [--json] [--out DIR]
  mapforge dyn show <id> [--json] [--out DIR]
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
  mapforge freeze <id> [--by S] [--out DIR]
  mapforge preview <id> [--scale N] [--file PATH] [--out DIR]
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
    ...['input', 'stitched', 'overrides', 'spec', 'manifest', 'file', 'context-file'].flatMap((key) => {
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
    audit: { enabled: false },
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
  const validation = await runValidationReport(
    loaded,
    { ...(dyn === undefined ? {} : { dyn }) },
    store.safeFs,
  );
  const boundary = validation.checks.find((item) => item.id === 'B-23');
  const report = await verifyDyn(store, id, loaded);
  if (values.json === true) {
    console.log(
      JSON.stringify(
        {
          map_id: id,
          dyn: report,
          boundary,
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
    if (boundary !== undefined) {
      console.log(
        `B-23 ${boundary.status} ${boundary.metric ?? ''} ${boundary.details ?? ''}`.trim(),
      );
    }
    for (const issue of report.issues) {
      console.error(`E ${issue.code} ${issue.path}: ${issue.message}`);
    }
  }
  if (!report.ok || boundary?.status === 'fail') process.exitCode = 1;
}

async function runDynShow(
  store: MapStore,
  id: string,
  values: Record<string, unknown>,
): Promise<void> {
  const dyn = await loadDynState(store, id);
  if (values.json === true) {
    console.log(JSON.stringify(dyn?.state ?? null, null, 2));
    return;
  }
  if (dyn === undefined) {
    console.log(`DYN ${id} NONE`);
    return;
  }
  console.log(
    `DYN ${id} rev=${dyn.state.rev} actors=${dyn.state.actors.length} base=${dyn.state.base_hash} hash=${dyn.state.dyn_hash ?? 'none'}`,
  );
  for (const actor of dyn.state.actors) {
    console.log(
      `ACTOR ${actor.id} ${actor.kind} ${actor.pos[0]},${actor.pos[1]} sprite=${actor.sprite?.file ?? 'none'}`,
    );
  }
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
  const report = await runValidationReport(loaded, { varSet: set }, store.safeFs);
  const boundary = report.checks.find((item) => item.id === 'B-24');
  if (values.json === true) {
    console.log(
      JSON.stringify(
        {
          map_id: mapId,
          var_set_hash: set.var_set_hash,
          active_vars: set.vars.map((patch) => patch.var_id),
          boundary,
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
  }
  if (boundary?.status === 'fail') process.exitCode = 1;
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
      'source-scale': { type: 'string' },
      freeze: { type: 'boolean' },
      by: { type: 'string' },
      scale: { type: 'string' },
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
      'game-name': { type: 'string' },
      expect: { type: 'string' },
      field: { type: 'string' },
      json: { type: 'boolean' },
      dyn: { type: 'boolean' },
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
  const outDir = str(values.out) ?? 'maps';
  const store = new MapStore(outDir, {
    safeFs: buildCliSafeFs(outDir, values, explicitInputFor(command, positionals)),
  });

  if (command === 'dyn') {
    const sub = positionals[1] ?? 'verify';
    const id = requirePositional(positionals, 2, 'map id');
    if (sub === 'migrate') {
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
    if (sub === 'verify') {
      await runDynVerify(store, id, values);
      return;
    }
    if (sub === 'show') {
      await runDynShow(store, id, values);
      return;
    }
    throw new Error(`unknown dyn subcommand: ${sub}`);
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
      printMap(await store.freeze(id));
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
      printMap(await store.freeze(id));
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
      outDir: str(values.out) ?? 'maps',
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
    if (values.freeze) printMap(await store.freeze(id));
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
        `FINALIZE ${id} pass=${validation.summary.pass} fail=${validation.summary.fail} skip=${validation.summary.skip} preview=${preview.pngPath}`,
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
    const ids = all
      ? await listMapIds(store)
      : [requirePositional(positionals, 1, 'map id')];
    const expected = str(values.expect);
    if (all && expected !== undefined) {
      throw new Error('--expect requires a single map id');
    }
    let failed = false;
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
    }
    if (failed) process.exitCode = 1;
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
      {
        walkable: loaded.walkable,
        solid: loaded.solid,
        terrain: loaded.terrain,
      },
      { visualHash: loaded.visual_hash ?? null },
    );
    console.log(formatIssues(issues));
    if (issues.some((issue) => issue.level === 'error')) process.exitCode = 1;
    return;
  }

  if (command === 'freeze') {
    const id = requirePositional(positionals, 1, 'map id');
    printMap(await store.freeze(id, str(values.by) ?? 'mapforge'));
    return;
  }

  if (command === 'preview') {
    const id = requirePositional(positionals, 1, 'map id');
    const loaded = await store.load(id);
    const result = await writePreviewArtifacts(store, loaded, {
      ...(int(values.scale) === undefined ? {} : { scale: int(values.scale)! }),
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

