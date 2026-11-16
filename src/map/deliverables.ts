import { join } from 'node:path';
import { sha256 } from './hash.ts';
import { actorOrigin } from './dyn-facts.ts';
import { loadDynState } from './dyn-store.ts';
import { loadLogEvents } from './log-store.ts';
import type { MapStore } from './store.ts';
import type { LoadedMap } from './types.ts';
import { writePreviewArtifacts } from './preview-image.ts';
import { runValidationReport, writeValidationReport } from './validation-report.ts';
import type { ValidationReport } from './validation-report.ts';

function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''").replace(/[\r\n]/g, ' ')}'`;
}

interface VisualReadmeInfo {
  tileSize?: number;
  source?: { stitched?: string; images?: string[] };
  characters?: Array<{
    id: string;
    kind: string;
    pos: [number, number];
    source?: { pixel?: [number, number] };
  }>;
}

async function generationCommand(store: MapStore, loaded: LoadedMap): Promise<string> {
  const base = loaded.base;
  const visual = base.ext?.visual as Record<string, unknown> | undefined;
  const vision = base.ext?.vision as { video?: string } | undefined;
  if (visual) {
    let manifest: VisualReadmeInfo = {};
    try {
      const raw = await store.safeFs.tryReadFile({
        path: join(store.dirFor(base.id), 'visual.json'),
        mode: 'read',
        purpose: 'visual',
      });
      if (raw !== undefined) manifest = JSON.parse(raw.toString('utf8')) as VisualReadmeInfo;
    } catch {
      manifest = {};
    }
    const stitched = manifest.source?.stitched ?? 'samples/rpg-dungeon-2/stitched.png';
    const staticCharacters = (manifest.characters ?? [])
      .filter((record) => record.source?.pixel !== undefined)
      .map(
        (record) =>
          `${record.id}:${record.kind}:screen:${record.source!.pixel![0]},${record.source!.pixel![1]}`,
      );
    const dyn = await loadDynState(store, base.id);
    const dynCharacters = (dyn?.state.actors ?? [])
      .filter((actor) => actor.kind === 'player')
      .map((actor) => {
        const origin = actorOrigin(actor);
        if (origin?.pixel !== undefined) {
          return `${actor.id}:${actor.kind}:screen:${origin.pixel[0]},${origin.pixel[1]}`;
        }
        return `${actor.id}:${actor.kind}:tile:${actor.pos[0]},${actor.pos[1]}`;
      });
    const characters = [...staticCharacters, ...dynCharacters].join(';');
    return [
      `node lib/mapforge.js build-image --id ${base.id} \\`,
      `  --stitched ${quotePowerShell(stitched)} \\`,
      `  --characters "${characters}" --source-scale 2 --dedup 95 --out maps`,
    ].join('\n');
  }
  if (vision?.video) {
    return `node lib/mapforge.js vision <path-to-${vision.video}> --id ${base.id} --out maps`;
  }
  return `node lib/mapforge.js import <source-file> --id ${base.id} --out maps`;
}

export async function writeMapReadme(
  store: MapStore,
  loaded: LoadedMap,
  report: ValidationReport,
): Promise<string> {
  const base = loaded.base;
  let visualInfo: VisualReadmeInfo = {};
  try {
    const raw = await store.safeFs.tryReadFile({
      path: join(store.dirFor(base.id), 'visual.json'),
      mode: 'read',
      purpose: 'visual',
    });
    if (raw !== undefined) visualInfo = JSON.parse(raw.toString('utf8')) as VisualReadmeInfo;
  } catch {
    visualInfo = {};
  }
  const visionInfo = base.ext?.vision as
    | { tile?: { width?: number; height?: number } }
    | undefined;
  const tileSize =
    visualInfo.tileSize ?? visionInfo?.tile?.width ?? (base.ext?.visual ? 64 : 1);
  const rows = report.checks
    .map((item) => `| ${item.id} | ${item.name} | ${item.status} | ${item.metric ?? ''} |`)
    .join('\n');
  const lines = [
    `# ${base.id} v${base.version}`,
    '',
    `- game: \`${base.game}\``,
    `- name: ${base.name}`,
    `- status: ${base.meta.status}`,
    `- size: ${base.coord.size[0]}x${base.coord.size[1]}`,
    `- tile: ${tileSize}px`,
    `- screen: ${base.coord.screen?.join('x') ?? 'n/a'}`,
    `- calibration: ${base.coord.calibration?.type ?? 'none'} rmse=${base.coord.calibration?.rmse ?? 0}`,
    `- chunk: ${base.chunk.size.join('x')} x ${base.chunk.count.join('x')}`,
    `- hash profile: \`${base.meta.hash_profile ?? 'dsh-map/hash/1 (legacy)'}\``,
    `- content hash: \`${base.hash}\``,
    `- visual hash: \`${loaded.visual_hash ?? 'none'}\``,
    `- files hash: \`${loaded.files_hash ?? 'none'}\``,
    '',
    '## Files',
    '',
    '- `base.json` — BASE metadata, entities, derived data',
    '- `chunks/<cx>_<cy>/walkable.bin` — 64x64 walkable bitboards, stride 8',
    '- `chunks/<cx>_<cy>/terrain.rle` — semantic terrain (void/floor/wall)',
    '- `chunks/<cx>_<cy>/solid.bin` — side-view solid layer, when present',
    '- `visual.json` / `visual.bin` / `visual.png` / `map.characters.png` — static visual map (NPCs only), when present',
    '- `dyn/state.json` / `dyn/player.png` — runtime facts (dyn/2; dyn/1 readable) and sprites, when present; never packaged or hashed into static files',
    '- `var/<var_id>.json` — conditional state overlay (quest/save), not packaged or hashed into static files',
    '- `var/<var_id>.preview.png` / `.svg` — VAR preview, when generated',
    '- `log/events.jsonl` — append-only runtime event log, never packaged or hashed into static files',
    '- `vision.json` — vision source summary, when present',
    '- `preview.png` — overlay preview (walls, roads, regions, routes, entities)',
    '- `preview.svg` — vector/debug preview',
    '- `validation.json` — B-01..B-26 results',
    '- `meta.json` — manifest, hashes, tool version, timestamps',
    '',
    '## Hash recipe',
    '',
    '`content_hash` (profile `dsh-map/hash/2`):',
    '',
    '1. Parse `base.json`. Physically delete top-level `hash`, `meta`, `version`, `name`, `ext` (delete the keys; do not set them to `null`).',
    '2. Inside `meta`, physically delete the 5 volatile keys `status`, `verified_at`, `completed_at`, `completed_by`, `freeze_hash`; additionally exclude `confidence`, `source`, `author`. `meta` then does not participate in the content hash.',
    '3. Canonical JSON: recursively sort object keys by UTF-16 code unit, emit no whitespace, preserve array order, drop `undefined` object keys, serialize numbers with ECMAScript `JSON.stringify` (reject NaN/Infinity), encode as UTF-8.',
    '4. Preimage: UTF-8 `"dsh-map/hash/2\\n"` + canonical JSON + UTF-8 `"\\n"`, then for each present layer in fixed order `walkable`, `solid`, `terrain`, `ladders`: UTF-8 `"<name>\\0<byteLength>\\0"` + decoded layer bytes.',
    '5. Layers are `width*height`, row-major: walkable `0=blocked,1=walkable`; solid `0=empty,1=solid`; terrain `0=void,1=floor,2=wall`; ladders `0=not a ladder,1=ladder`, and every ladder tile is also `walkable=1`. The hash consumes decoded per-tile bytes; raw bitboard LSB-first packing (`bit = x & 7`), chunk padding and raw chunk bytes are storage-only and excluded.',
    '6. SHA-256, lowercase hex, prefix `sha256:`.',
    '',
    '`visual_hash` (profile `dsh-map/visual-hash/2`): canonical JSON over `tileSize`, `origin`, `grid`, `screen`, `calibration`, the per-cell terrain texture hash (not atlas index), and **static NPC** characters sorted by id (`id/kind/pos/confidence/sprite hash`). The player is not part of visual.json/visual.bin; it lives in `dyn/`. Timings, warnings, PNG bytes and atlas layout are excluded.',
    '',
    '`dyn_hash`: `sha256("<dyn_schema>\\n" + base_hash + "\\n" + canonicalJson({schema,map_id,base_hash,rev,tick,actors,changes}) + sorted sprite frames)`. New writes use `dsh-map/dyn/2`; `dyn/1` remains readable. It binds actor facts to the current base but is excluded from `set_hash`, `manifest_hash` and `files_hash`.',
    '',
    '`var_set_hash`: `sha256("dsh-map/var-set/1\\n" + canonicalJson({schema,map_id,vars:[...]}))` over active VAR patches sorted by priority/id; nested JSON keys are sorted, arrays are normalized before hashing. It is a query/route cache key only and never enters `set_hash` or `files_hash`.',
    '',
    '`snapshot_hash`: `sha256("dsh-map/snapshot/1\\n" + canonicalJson({base_hash,var_set_hash}))`; the merged BASE+VAR snapshot is read-only.',
    '',
    '`world snapshot`: `sha256("dsh-map/world/1\\n" + canonicalJson({base_hash,var_set_hash,dyn_hash}))`; DYN facts are projected by TTL at read time and never written back.',
    '',
    '`freeze_hash`: `visual_hash == null ? content_hash : sha256("dsh-map/freeze/2\\n" + content_hash + "\\n" + visual_hash)`.',
    '',
    '`meta.files` records SHA-256 for every delivered static file (including `visual.*`, excluding `dyn/**`, `var/**` and `log/**`). Verify with `node lib/mapforge.js verify <id> --files` or `node tools/verify-map.mjs maps/<id>`.',
    '',
    '`log/events.jsonl` is append-only JSONL: one event per line, required `seq/t/type/map_id/source/v`, optional `session/actor/payload`. It is runtime/audit data and never enters `files_hash`, `set_hash` or `manifest_hash`.',
    '',
    '## Rebuild',
    '',
    '```powershell',
    await generationCommand(store, loaded),
    '```',
    '',
    '## Validation',
    '',
    `pass: ${report.summary.pass} | fail: ${report.summary.fail} | skip: ${report.summary.skip} | unmeasured: ${report.summary.unmeasured}`,
    '',
    'A `skip` means this map has no such feature. `unmeasured` means the check applies but the report',
    'cannot decide it — the evidence is absent, or the check only verifies a precondition. Neither is a',
    'pass.',
    '',
    '| check | name | status | metric |',
    '|---|---|---|---|',
    rows,
    '',
    '## Query',
    '',
    '```text',
    `map({op:"status", map_id:"${base.id}"})`,
    `map({op:"card", map_id:"${base.id}", scope:"brief"})`,
    `nav({op:"route", map_id:"${base.id}", from:"${base.entities.spawns?.[0]?.id ?? 'S1'}", to:"${
      (base.entities.objectives ?? []).find(
        (item) =>
          item.pos[0] !== (base.entities.spawns?.[0]?.pos[0] ?? -1) ||
          item.pos[1] !== (base.entities.spawns?.[0]?.pos[1] ?? -1),
      )?.id ??
      (base.entities.pois ?? []).find(
        (item) =>
          item.pos[0] !== (base.entities.spawns?.[0]?.pos[0] ?? -1) ||
          item.pos[1] !== (base.entities.spawns?.[0]?.pos[1] ?? -1),
      )?.id ??
      'P1'
    }"})`,
    '```',
    '',
    '## Known limitations',
    '',
    '- Screenshot reconstruction is a draft; verify doors/portals manually before freeze.',
    '- Auto regions use erosion + connected components; override in `config/<map_id>.regions.json` if needed.',
    '- Preview overlays are generated from BASE + visual artifacts; rerun `mapforge finalize <id>` after edits.',
    '',
  ];
  const text = lines.join('\n');
  const path = join(store.dirFor(base.id), 'README.md');
  await store.safeFs.writeFileAtomic({ path, mode: 'write', purpose: 'map' }, text);
  await store.updateManifest(base.id, {
    files: { 'README.md': sha256(text) },
  });
  return path;
}

/**
 * Best-of-five load measurement.
 *
 * A single cold load includes OS cache misses and unrelated I/O stalls; under a
 * parallel full-suite run all three samples of the previous best-of-three could
 * land in a stall window, which made B-10 report ~265ms for a map that loads in
 * ~40ms on its own. More samples make at least one of them representative
 * without weakening what the check is about: can this store load a map inside
 * the budget.
 */
async function measureLoadMs(store: MapStore, id: string): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 5; attempt++) {
    const started = performance.now();
    await store.load(id);
    const elapsed = performance.now() - started;
    if (elapsed < best) best = elapsed;
  }
  return best;
}

export async function finalizeMap(
  store: MapStore,
  id: string,
): Promise<{ validation: ValidationReport; preview: { pngPath: string; svgPath: string } }> {
  const loaded = await store.load(id);
  const loadMs = await measureLoadMs(store, id);
  const preview = await writePreviewArtifacts(store, loaded);
  const verification = await store.verify(id);
  const fileIssues = verification.issues.filter(
    (issue) => issue.path !== 'README.md' && issue.path !== 'validation.json',
  );
  const dyn = await loadDynState(store, id);
  const log = await loadLogEvents(store, id);
  const report = await runValidationReport(
    loaded,
    {
      loadMs,
      previewPath: preview.pngPath,
      fileIssues,
      ...(dyn === undefined ? {} : { dyn }),
      ...(log.present ? { log } : {}),
    },
    store.safeFs,
  );
  await writeValidationReport(store, id, report);
  await writeMapReadme(store, loaded, report);
  return { validation: report, preview };
}
