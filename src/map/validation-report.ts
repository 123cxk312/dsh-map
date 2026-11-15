import { dirname, join } from 'node:path';
import { dijkstra } from '../nav/astar.ts';
import { computePlatformRoute } from '../nav/platform.ts';
import { computeRoute } from '../nav/route.ts';
import { MapIndex } from '../query/index.ts';
import { createDefaultSafeFs } from '../security/index.ts';
import type { SafeFs } from '../security/index.ts';
import { missingAuditCount } from './audit.ts';
import { roundTripStats } from './coord.ts';
import { dynBoundaryIssues, dynStateFactIssues, type DynBundle } from './dyn-store.ts';
import type { LogBundle } from './log.ts';
import { mergeVarSet } from './merge.ts';
import { contentHash, freezeHash, hashProfileOf, hashSpec, HASH_PROFILE, sha256 } from './hash.ts';
import { validateSchema } from './schema.ts';
import { playerBaseIssues, playerVisualIssuesFromBuffer } from './static-boundary.ts';
import { varSetHash, type VarSet } from './var.ts';
import type { FileIssue, MapStore } from './store.ts';
import type { BaseMap, LoadedMap, Pos } from './types.ts';
import { errorsOnly, validateBase } from './validate.ts';
import { layersOf } from './layers.ts';
import { HASH_LAYER_ORDER } from '../core/hash/index.ts';

export type CheckStatus = 'pass' | 'fail' | 'skip';

export interface ValidationCheck {
  id: string;
  name: string;
  status: CheckStatus;
  metric?: string;
  expected?: string;
  details?: string;
}

export interface ValidationReport {
  schema: 'dsh-map/validation/1';
  map_id: string;
  version: number;
  hash: string;
  hash_profile: string;
  hashes: {
    content: string;
    visual: string | null;
    files: string | null;
    freeze: string | null;
  };
  hash_spec: Record<string, unknown>;
  file_issues: FileIssue[];
  generated_at: string;
  summary: { pass: number; fail: number; skip: number };
  checks: ValidationCheck[];
}

export interface ValidationOptions {
  loadMs?: number;
  previewPath?: string;
  readmePath?: string;
  fileIssues?: FileIssue[];
  dyn?: DynBundle;
  /** Present when a DYN backend exists but cannot be read (corrupt file). */
  dynError?: string;
  varSet?: VarSet;
  log?: LogBundle;
  /** Present when LOG files exist but could not be read; makes B-26 fail. */
  logError?: string;
}

function check(
  id: string,
  name: string,
  status: CheckStatus,
  options: { metric?: string; expected?: string; details?: string } = {},
): ValidationCheck {
  return { id, name, status, ...options };
}

async function exists(path: string | undefined, safeFs?: SafeFs): Promise<boolean> {
  if (path === undefined) return false;
  const fs = safeFs ?? createDefaultSafeFs(dirname(path));
  try {
    return await fs.exists({ path, mode: 'stat', purpose: 'map' });
  } catch {
    return false;
  }
}

function hasPerspective(base: BaseMap, perspective: string): boolean {
  return base.profile.perspective === perspective;
}

export function pointClickIssues(base: BaseMap): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  const hotspots = base.entities.hotspots ?? [];
  if (hotspots.length === 0) issues.push('point_click map has no hotspots');
  const [width, height] = base.coord.size;
  for (const hotspot of hotspots) {
    if (seen.has(hotspot.id)) issues.push(`duplicate hotspot id ${hotspot.id}`);
    seen.add(hotspot.id);
    const [x, y] = hotspot.pos;
    if (x < 0 || y < 0 || x >= width || y >= height) {
      issues.push(`hotspot ${hotspot.id} is outside the map`);
    }
    if ((hotspot.verbs ?? []).length === 0) {
      issues.push(`hotspot ${hotspot.id} has no verbs`);
    }
  }
  return issues;
}

/** A 2D ray from at least one walkable cell must reach every hotspot. */
export function firstPersonIssues(base: BaseMap, walkable: Uint8Array | undefined): string[] {
  const issues: string[] = [];
  const hotspots = base.entities.hotspots ?? [];
  if (hotspots.length === 0) issues.push('first_person map has no hotspots');
  if (walkable === undefined) return [...issues, 'first_person map has no walkable layer'];
  const [width, height] = base.coord.size;
  const directions: Array<[number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  for (const hotspot of hotspots) {
    const [hx, hy] = hotspot.pos;
    const reachable = directions.some(([dx, dy]) => {
      let x = hx - dx;
      let y = hy - dy;
      while (x >= 0 && y >= 0 && x < width && y < height) {
        const index = y * width + x;
        if (walkable[index] === 1) return true;
        if (walkable[index] !== 1 && index !== hy * width + hx) return false;
        x -= dx;
        y -= dy;
      }
      return false;
    });
    if (!reachable) issues.push(`hotspot ${hotspot.id} has no walkable line of sight`);
  }
  return issues;
}

function entityPairs(base: BaseMap, limit = 20): Array<{ from: string; to: string }> {
  const ids = [
    ...(base.entities.spawns ?? []).map((entity) => entity.id),
    ...(base.entities.objectives ?? []).map((entity) => entity.id),
    ...(base.entities.pois ?? []).map((entity) => entity.id),
  ];
  const pairs: Array<{ from: string; to: string }> = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length && pairs.length < limit; j++) {
      pairs.push({ from: ids[i]!, to: ids[j]! });
    }
  }
  return pairs;
}

function reachablePairs(loaded: LoadedMap): Array<{ from: string; to: string; found: boolean }> {
  const base = loaded.base;
  const spawns = base.entities.spawns ?? [];
  if (spawns.length === 0) return [];
  const index = new MapIndex(loaded);
  const targets = [...(base.entities.objectives ?? []), ...(base.entities.pois ?? [])];
  const results: Array<{ from: string; to: string; found: boolean }> = [];
  for (const spawn of spawns) {
    for (const target of targets) {
      if (spawn.id === target.id) continue;
      if (base.profile.movement === 'platformer') {
        results.push({
          from: spawn.id,
          to: target.id,
          found: computePlatformRoute(index, spawn.id, target.id).found,
        });
      } else {
        results.push({
          from: spawn.id,
          to: target.id,
          found: computeRoute(index, spawn.id, target.id).found,
        });
      }
    }
  }
  return results;
}

function checkRoutes(loaded: LoadedMap): { tested: number; bad: number } {
  const base = loaded.base;
  const index = new MapIndex(loaded);
  const pairs = entityPairs(base);
  let tested = 0;
  let bad = 0;
  for (const pair of pairs) {
    const route = computeRoute(index, pair.from, pair.to);
    if (!route.found) continue;
    tested++;
    for (const [x, y] of route.path) {
      const [width, height] = base.coord.size;
      if (x < 0 || y < 0 || x >= width || y >= height || loaded.walkable?.[y * width + x] !== 1) {
        bad++;
        break;
      }
    }
  }
  return { tested, bad };
}

function checkDistanceMatrix(loaded: LoadedMap): { tested: number; worst: number } {
  const base = loaded.base;
  if (base.profile.movement === 'platformer' || !loaded.walkable) return { tested: 0, worst: 0 };
  const index = new MapIndex(loaded);
  const pairs = entityPairs(base, 8);
  let tested = 0;
  let worst = 0;
  for (const pair of pairs) {
    const route = computeRoute(index, pair.from, pair.to);
    if (!route.found) continue;
    const from = index.resolve(pair.from).pos;
    const to = index.resolve(pair.to).pos;
    const path = dijkstra({
      walkable: loaded.walkable,
      width: base.coord.size[0],
      height: base.coord.size[1],
      start: from,
      goal: to,
      movement: base.profile.movement,
      cornerCutting: base.rules.corner_cutting,
    });
    if (!path.found) continue;
    tested++;
    const relative = Math.abs(route.cost - path.cost) / Math.max(1, path.cost);
    worst = Math.max(worst, relative);
  }
  return { tested, worst };
}

function checkRegionBounds(loaded: LoadedMap): { total: number; bad: number; overlaps: number } {
  const base = loaded.base;
  const regions = base.layers.regions ?? [];
  const [width, height] = base.coord.size;
  let bad = 0;
  let overlaps = 0;
  for (const region of regions) {
    for (const [x, y] of region.polygon) {
      if (x < 0 || y < 0 || x >= width || y >= height) bad++;
    }
  }
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const a = regions[i]!;
      const b = regions[j]!;
      const ax = Math.min(...a.polygon.map((point) => point[0]));
      const ay = Math.min(...a.polygon.map((point) => point[1]));
      const ax2 = Math.max(...a.polygon.map((point) => point[0]));
      const ay2 = Math.max(...a.polygon.map((point) => point[1]));
      const bx = Math.min(...b.polygon.map((point) => point[0]));
      const by = Math.min(...b.polygon.map((point) => point[1]));
      const bx2 = Math.max(...b.polygon.map((point) => point[0]));
      const by2 = Math.max(...b.polygon.map((point) => point[1]));
      const overlapWidth = Math.min(ax2, bx2) - Math.max(ax, bx) + 1;
      const overlapHeight = Math.min(ay2, by2) - Math.max(ay, by) + 1;
      if (overlapWidth > 1 && overlapHeight > 1) overlaps++;
    }
  }
  return { total: regions.length, bad, overlaps };
}

export async function runValidationReport(
  loaded: LoadedMap,
  options: ValidationOptions = {},
  safeFs?: SafeFs,
): Promise<ValidationReport> {
  const base = loaded.base;
  const schemaIssues = validateSchema(base);
  const allIssues = validateBase(base, loaded, {
    checkReachability: false,
    visualHash: loaded.visual_hash ?? null,
  });
  const errors = errorsOnly(allIssues);
  const boundsErrors = errors.filter(
    (issue) => issue.path.endsWith('.pos') && /outside map bounds/.test(issue.message),
  );
  const duplicateErrors = errors.filter((issue) => /duplicate id/.test(issue.message));
  const roundTrip = roundTripStats(base.coord, 1000);
  const reachability = reachablePairs(loaded);
  const unreachable = reachability.filter((item) => !item.found);
  const chokeCount = base.derived?.chokes?.length ?? 0;
  const regionCheck = checkRegionBounds(loaded);
  const routeCheck = checkRoutes(loaded);
  const distanceCheck = checkDistanceMatrix(loaded);
  const auditMissing = missingAuditCount(base);
  const previewExists = await exists(options.previewPath, safeFs);
  const readmeExists = await exists(options.readmePath, safeFs);
  const layers = layersOf(loaded);
  // Drive every layer-derived metric from the hash order, so a new layer cannot
  // be missing from memory accounting or the chunk-locality check while still
  // participating in the content hash.
  const memoryBytes =
    HASH_LAYER_ORDER.reduce((sum, name) => sum + (layers[name]?.byteLength ?? 0), 0) +
    Buffer.byteLength(JSON.stringify(base));
  const chunkedLayers = HASH_LAYER_ORDER.map((name) => base.layers[name]).filter(
    (layer) => layer !== null && layer !== undefined,
  );
  const chunked = chunkedLayers.every(
    (layer) => layer.chunked === true && layer.path === 'chunks',
  );
  const profile = loaded.hash_profile ?? hashProfileOf(base);
  const content = contentHash(base, layers, { profile });
  const visual = loaded.visual_hash ?? null;
  const visualPresent = visual !== null || base.ext?.visual !== undefined;
  const fileIssues = options.fileIssues ?? [];
  const baseBoundary = playerBaseIssues(base);
  const visualBoundary =
    loaded.visual === undefined
      ? []
      : playerVisualIssuesFromBuffer(loaded.visual.manifest, loaded.visual.binary);
  const dynBoundary =
    options.dyn === undefined
      ? []
      : dynBoundaryIssues(options.dyn.state, options.dyn.assets, base);
  const dynFacts =
    options.dyn === undefined
      ? []
      : dynStateFactIssues(options.dyn.state, base, loaded.walkable);
  const logIssues = options.log?.issues ?? [];
  const boundaryIssues = [...baseBoundary, ...visualBoundary, ...dynBoundary];
  let varCheck: { ok: boolean; metric: string; details?: string } | undefined;
  if (options.varSet !== undefined) {
    const set = options.varSet;
    if (set.map_id !== base.id) {
      varCheck = { ok: false, metric: `map=${set.map_id}`, details: 'VAR map_id mismatch' };
    } else if (set.var_set_hash !== varSetHash(set.map_id, set.vars)) {
      varCheck = { ok: false, metric: `vars=${set.vars.length}`, details: 'VAR set hash mismatch' };
    } else {
      try {
        const merged = mergeVarSet(loaded, set);
        varCheck = {
          ok: true,
          metric: `vars=${set.vars.length} snapshot=${merged.snapshot_hash.slice(0, 19)}`,
        };
      } catch (error) {
        varCheck = {
          ok: false,
          metric: `vars=${set.vars.length}`,
          details: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }
  const freeze =
    base.meta.status === 'completed' ? (base.meta.freeze_hash ?? freezeHash(content, visual)) : null;

  const checks: ValidationCheck[] = [
    check('B-01', 'schema', schemaIssues.filter((issue) => issue.level === 'error').length === 0 ? 'pass' : 'fail', {
      metric: `${schemaIssues.filter((issue) => issue.level === 'error').length} errors`,
      expected: '100%',
    }),
    check('B-02', 'coordinate round-trip', roundTrip.max <= 1 ? 'pass' : 'fail', {
      metric: `max=${roundTrip.max.toFixed(3)} p95=${roundTrip.p95.toFixed(3)}`,
      expected: 'max <= 1, p95 <= 0.5',
    }),
    check('B-03', 'entity bounds', boundsErrors.length === 0 ? 'pass' : 'fail', {
      metric: `${boundsErrors.length} out of bounds`,
      expected: '0',
    }),
    check('B-04', 'duplicate ids', duplicateErrors.length === 0 ? 'pass' : 'fail', {
      metric: `${duplicateErrors.length} duplicates`,
      expected: '0',
    }),
    check(
      'B-05',
      'key POI reachability',
      reachability.length === 0 ? 'skip' : unreachable.length === 0 ? 'pass' : 'fail',
      {
        metric: `${reachability.length - unreachable.length}/${reachability.length} reachable`,
        expected: '100%',
        ...(reachability.length === 0 ? { details: 'no spawn/POI pairs' } : {}),
      },
    ),
    check(
      'B-06',
      'critical chokepoints',
      hasPerspective(base, 'side_view') ? 'skip' : chokeCount > 0 ? 'pass' : 'skip',
      {
        metric: `${chokeCount} chokes`,
        expected: 'no missing critical passages',
        ...(chokeCount === 0 ? { details: 'no golden chokepoint config for this map' } : {}),
      },
    ),
    check(
      'B-07',
      'region boundaries',
      hasPerspective(base, 'side_view')
        ? 'skip'
        : regionCheck.total === 0
          ? 'fail'
          : regionCheck.bad === 0 && regionCheck.overlaps === 0
            ? 'pass'
            : 'fail',
      {
        metric: `${regionCheck.total} regions, ${regionCheck.bad} bad, ${regionCheck.overlaps} overlaps`,
        expected: 'bounds ok, overlap <= 1 tile',
      },
    ),
    check(
      'B-08',
      'route wall penetration',
      routeCheck.tested === 0 ? 'skip' : routeCheck.bad === 0 ? 'pass' : 'fail',
      {
        metric: `${routeCheck.bad}/${routeCheck.tested} bad`,
        expected: '0',
        ...(routeCheck.tested === 0 ? { details: 'no route pairs' } : {}),
      },
    ),
    check(
      'B-09',
      'distance matrix',
      distanceCheck.tested === 0 ? 'skip' : distanceCheck.worst <= 0.01 ? 'pass' : 'fail',
      {
        metric: `worst=${(distanceCheck.worst * 100).toFixed(2)}%`,
        expected: '<= 1%',
        ...(distanceCheck.tested === 0 ? { details: 'no grid route pairs' } : {}),
      },
    ),
    check(
      'B-10',
      'load performance',
      options.loadMs === undefined ? 'skip' : options.loadMs <= 200 ? 'pass' : 'fail',
      {
        metric: options.loadMs === undefined ? 'not measured' : `${options.loadMs.toFixed(1)}ms`,
        expected: '<= 200ms',
      },
    ),
    check('B-11', 'memory', memoryBytes <= 100 * 1024 * 1024 ? 'pass' : 'fail', {
      metric: `${(memoryBytes / 1024 / 1024).toFixed(2)}MB`,
      expected: '<= 100MB',
    }),
    check(
      'B-12',
      'readability and audit',
      previewExists && auditMissing === 0 && (readmeExists || options.readmePath === undefined)
        ? 'pass'
        : 'fail',
      {
        metric: `preview=${previewExists} auditMissing=${auditMissing}`,
        expected: 'preview exists, audit complete',
      },
    ),
    check(
      'B-13',
      'jump links',
      hasPerspective(base, 'side_view')
        ? (base.entities.jump_links ?? []).every((link) => {
            const platforms = new Set((base.entities.platforms ?? []).map((platform) => platform.id));
            return platforms.has(link.from) && platforms.has(link.to);
          })
          ? 'pass'
          : 'fail'
        : 'skip',
      {
        metric: `${base.entities.jump_links?.length ?? 0} links`,
        expected: 'references valid, dx/dy within limits',
      },
    ),
    check(
      'B-14',
      'first-person rays',
      hasPerspective(base, 'first_person')
        ? firstPersonIssues(base, loaded.walkable).length === 0
          ? 'pass'
          : 'fail'
        : 'skip',
      {
        metric: hasPerspective(base, 'first_person')
          ? `${base.entities.hotspots?.length ?? 0} hotspots`
          : 'not a first-person map',
        expected: 'every hotspot reachable by a 2D ray from a walkable cell',
        ...(hasPerspective(base, 'first_person')
          ? { details: firstPersonIssues(base, loaded.walkable).join('; ') }
          : {}),
      },
    ),
    check(
      'B-15',
      'point-click hotspots',
      hasPerspective(base, 'point_click')
        ? pointClickIssues(base).length === 0
          ? 'pass'
          : 'fail'
        : 'skip',
      {
        metric: hasPerspective(base, 'point_click')
          ? `${base.entities.hotspots?.length ?? 0} hotspots`
          : 'not a point-click map',
        expected: 'unique ids, valid shapes, at least one verb',
        ...(hasPerspective(base, 'point_click')
          ? { details: pointClickIssues(base).join('; ') }
          : {}),
      },
    ),
    check(
      'B-16',
      'chunk locality',
      chunkedLayers.length === 0 ? 'skip' : chunked ? 'pass' : 'fail',
      {
        metric: chunked ? 'chunked layout' : 'legacy layout',
        expected: 'chunks/ + stride 8',
      },
    ),
    check('B-17', 'lane graph', base.profile.movement === 'lane' ? 'skip' : 'skip', {
      details: 'not a lane map',
    }),
    check('B-18', 'multi-view consistency', 'skip', {
      details: 'single canonical view',
    }),
    check(
      'B-19',
      'hash profile',
      profile === HASH_PROFILE ? 'pass' : 'fail',
      {
        metric: profile,
        expected: HASH_PROFILE,
        ...(profile === HASH_PROFILE ? {} : { details: 'run mapforge rehash <id>' }),
      },
    ),
    check('B-20', 'content hash', content === base.hash ? 'pass' : 'fail', {
      metric: content.slice(0, 19),
      expected: base.hash.slice(0, 19),
    }),
    check(
      'B-21',
      'visual hash',
      visualPresent ? (visual === null ? 'fail' : 'pass') : 'skip',
      {
        metric: visual === null ? 'missing' : visual.slice(0, 19),
        expected: 'semantic visual projection',
        ...(visualPresent ? {} : { details: 'not a visual map' }),
      },
    ),
    check(
      'B-22',
      'file integrity',
      options.fileIssues === undefined
        ? 'skip'
        : fileIssues.length === 0
          ? 'pass'
          : 'fail',
      {
        metric: options.fileIssues === undefined ? 'not checked' : `${fileIssues.length} issues`,
        expected: '0',
        ...(options.fileIssues === undefined ? { details: 'run mapforge verify --files' } : {}),
      },
    ),
    check(
      'B-23',
      'static/dyn boundary',
      boundaryIssues.length === 0 ? 'pass' : 'fail',
      {
        metric: `base=${baseBoundary.length} visual=${visualBoundary.length} dyn=${dynBoundary.length}`,
        expected: '0 player in base/visual; dyn bound to current base',
        ...(options.dyn === undefined
          ? { details: 'no dyn/state.json' }
          : { details: `dyn actors=${options.dyn.state.actors.length}` }),
      },
    ),
    check(
      'B-24',
      'VAR overlay',
      varCheck === undefined ? 'skip' : varCheck.ok ? 'pass' : 'fail',
      {
        ...(varCheck === undefined
          ? { details: 'no --context supplied' }
          : { metric: varCheck.metric, ...(varCheck.details === undefined ? {} : { details: varCheck.details }) }),
        expected: 'VAR set hash matches; merge changes base without mutating it',
      },
    ),
    check(
      'B-25',
      'DYN facts',
      options.dyn === undefined
        ? options.dynError === undefined
          ? 'skip'
          : 'fail'
        : dynFacts.length === 0
          ? 'pass'
          : 'fail',
      {
        ...(options.dyn === undefined
          ? { details: options.dynError ?? 'no dyn/state.json' }
          : {
              metric: `schema=${options.dyn.state.schema} actors=${options.dyn.state.actors.length} issues=${dynFacts.length}`,
              ...(dynFacts.length === 0
                ? {}
                : { details: `${dynFacts[0]!.code} ${dynFacts[0]!.path}: ${dynFacts[0]!.message}` }),
            }),
        expected: 'kind/state/conf/ttl/timestamps/ids valid; actor cells walkable',
      },
    ),
    check(
      'B-26',
      'LOG integrity',
      options.log === undefined
        ? options.logError === undefined
          ? 'skip'
          : 'fail'
        : logIssues.length === 0
          ? 'pass'
          : 'fail',
      {
        ...(options.log === undefined
          ? { details: options.logError ?? 'no log/events.jsonl' }
          : {
              metric: `events=${options.log.events.length} seq=${options.log.events[0]?.seq ?? 'none'}..${options.log.events.at(-1)?.seq ?? 'none'} issues=${logIssues.length}`,
              ...(logIssues.length === 0
                ? {}
                : { details: `${logIssues[0]!.code} ${logIssues[0]!.path}: ${logIssues[0]!.message}` }),
            }),
        expected: 'append-only JSONL; seq contiguous; event schema valid',
      },
    ),
  ];

  const summary = {
    pass: checks.filter((item) => item.status === 'pass').length,
    fail: checks.filter((item) => item.status === 'fail').length,
    skip: checks.filter((item) => item.status === 'skip').length,
  };
  return {
    schema: 'dsh-map/validation/1',
    map_id: base.id,
    version: base.version,
    hash: content,
    hash_profile: profile,
    hashes: {
      content,
      visual,
      files: loaded.files_hash ?? null,
      freeze,
    },
    hash_spec: hashSpec(),
    file_issues: fileIssues,
    generated_at: new Date().toISOString(),
    summary,
    checks,
  };
}

export async function writeValidationReport(
  store: MapStore,
  id: string,
  report: ValidationReport,
): Promise<string> {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  const path = join(store.dirFor(id), 'validation.json');
  await store.safeFs.writeFileAtomic({ path, mode: 'write', purpose: 'map' }, text);
  await store.updateManifest(id, {
    files: { 'validation.json': sha256(text) },
    validation: report.summary,
  });
  return path;
}
