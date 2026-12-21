import type { MapStore } from '../map/store.ts';
import type { Pos } from '../map/types.ts';
import { parseVarContext, type VarContext } from '../map/var.ts';
import { loadWorldSnapshot, worldPlayerRef, type WorldSnapshot } from '../map/world.ts';
import { computePlatformRoute } from '../nav/platform.ts';
import { computeRoute, routeText, type RouteResult } from '../nav/route.ts';
import {
  defaultRouteCache,
  type RouteCacheEntry,
  type RouteCacheKey,
} from '../nav/cache.ts';
import { routeWithExperience } from '../nav/experience.ts';
import { buildFlowField, walkFlow, type FlowField } from '../nav/flow.ts';
import { computeLaneRoute } from '../nav/lane.ts';
import { crossMapRoute } from '../nav/cross-map.ts';
import { loadExperienceFor, segmentClear } from '../map/experience-store.ts';
import { MapIndex, type IndexedEntity, type ResolvedPoint } from '../query/index.ts';
import { resolveInteraction, type InteractionMode } from '../map/interact.ts';
import type { ToolConfig, ToolDefinition, ToolExec, ToolResult } from './definitions.ts';
import { OUTPUT_SCHEMA, renderResult } from './definitions.ts';
import {
  booleanArg,
  checkAborted,
  errorResult,
  integerArg,
  isToolResult,
  numberArg,
  pointArg,
  resolveMapId,
  stringArg,
  stringArrayArg,
  toErrorResult,
} from './helpers.ts';

const NAV_OPS = ['route', 'reach', 'nearest', 'why', 'interact', 'field', 'lane', 'cross'] as const;

const INTERACT_MODES: readonly InteractionMode[] = ['proximity', 'raycast', 'mouse', 'graph'];

async function loadIndex(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<{ index: MapIndex; snapshot: WorldSnapshot } | ToolResult> {
  const mapId = await resolveMapId(store, stringArg(input.map_id), config);
  if (isToolResult(mapId)) return mapId;
  const snapshot = await loadWorldSnapshot(store, mapId, {
    ...(context === undefined ? {} : { context }),
  });
  return { index: new MapIndex(snapshot.map, { dyn: snapshot.facts }), snapshot };
}

/**
 * Rebuild the full answer from a cache entry.
 *
 * Only primitives are stored; landmark entities are resolved against the current
 * index. The key already binds the hashes those entities came from, so a missing
 * id means the entry no longer describes this map — return undefined and let the
 * caller recompute instead of serving a partial answer.
 */
function routeFromCache(
  entry: RouteCacheEntry,
  index: MapIndex,
  from: ResolvedPoint,
  to: ResolvedPoint,
): RouteResult | undefined {
  const landmarks: IndexedEntity[] = [];
  for (const id of entry.landmarkIds) {
    const entity = index.entity(id);
    if (entity === undefined) return undefined;
    landmarks.push(entity);
  }
  const result: RouteResult = {
    found: entry.found,
    from,
    to,
    path: entry.path.map((point) => [point[0], point[1]] as Pos),
    cost: entry.cost,
    steps: entry.steps,
    landmarks,
    text: '',
    algorithm: entry.algorithm,
    ...(entry.theta === undefined ? {} : { theta: entry.theta }),
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
  };
  if (result.found) result.text = routeText(result);
  return result;
}

function routeMeta(
  mapId: string,
  version: number,
  hash: string,
  from: [number, number],
  to: [number, number],
  cost: number,
  steps: number,
  landmarks: string[],
  path: Array<[number, number]>,
  snapshot: WorldSnapshot,
): Record<string, unknown> {
  return {
    map_id: mapId,
    version,
    hash,
    from,
    to,
    cost,
    steps,
    landmarks,
    path,
    var_set_hash: snapshot.var_set_hash ?? null,
    dyn_hash: snapshot.dyn_hash,
    snapshot_hash: snapshot.snapshot_hash,
  };
}

async function platformRoute(
  loaded: { index: MapIndex; snapshot: WorldSnapshot },
  from: NonNullable<ReturnType<typeof pointArg>>,
  to: NonNullable<ReturnType<typeof pointArg>>,
  explain: boolean,
  input: Record<string, unknown> = {},
): Promise<ToolResult> {
  const base = loaded.index.map.base;
  const requested = stringArrayArg(input.abilities);
  const result = computePlatformRoute(loaded.index, from, to, {
    ...(requested === undefined ? {} : { abilities: requested }),
  });
  const meta = {
    map_id: base.id,
    version: base.version,
    hash: base.hash,
    found: result.found,
    reason: result.reason ?? null,
    from: result.from.pos,
    to: result.to.pos,
    cost: result.found ? result.cost : null,
    jumps: result.jumps,
    platforms: result.platforms,
    links: result.links,
    ...(result.rejected === undefined ? {} : { rejected: result.rejected }),
    ...(result.rejectedSummary === undefined ? {} : { rejected_summary: result.rejectedSummary }),
    var_set_hash: loaded.snapshot.var_set_hash ?? null,
    dyn_hash: loaded.snapshot.dyn_hash,
    snapshot_hash: loaded.snapshot.snapshot_hash,
  };
  if (!result.found) {
    const code = result.reason ?? 'NO_PATH';
    return {
      text: `E ${code}: ${result.from.label} -> ${result.to.label}. Next: nav({op:"reach", from:"${result.from.label}", to:"${result.to.label}"})`,
      meta: { ...meta, code },
    };
  }
  if (explain) {
    return {
      text: `WHY ${result.from.label} -> ${result.to.label} | cost=${result.cost.toFixed(1)} | jumps=${result.jumps} | platforms=${result.platforms.join(',')}`,
      meta,
    };
  }
  return { text: result.text, meta };
}

async function route(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  explain: boolean,
  context?: VarContext,
): Promise<ToolResult> {
  const loaded = await loadIndex(store, config, input, context);
  if (isToolResult(loaded)) return loaded;
  const from = pointArg(input.from) ?? worldPlayerRef(loaded.snapshot);
  const to = pointArg(input.to);
  if (from === undefined || to === undefined) {
    const message =
      from === undefined && to === undefined
        ? 'from and to are required (no player/spawn to default from)'
        : from === undefined
          ? 'from is required (no player/spawn to default from)'
          : 'to is required';
    return errorResult(
      'BAD_REQUEST',
      message,
      'nav({op:"route", from:"S1", to:"P1"})',
    );
  }
  if (loaded.index.map.base.profile.movement === 'platformer') {
    return platformRoute(loaded, from, to, explain, input);
  }
  const base = loaded.index.map.base;
  const explicitCorner = booleanArg(input.corner_cutting);
  // The key must describe the request the planner will actually receive. Using
  // `booleanArg(...) === true` here said "false" while `computeRoute` fell back
  // to the map's own rule, so the key and the computation disagreed.
  const cornerCutting = explicitCorner ?? base.rules.corner_cutting;
  const theta = booleanArg(input.theta) === true;
  const hpa = booleanArg(input.hpa) ?? true;
  const jps = booleanArg(input.jps) ?? true;
  // Two different facts: whether the caller asked for a specific landmark count
  // (which makes the answer a different one) and the count the planner uses.
  // Collapsing them into `?? 4` left the experience branch's "no explicit
  // landmarks" test permanently false, so the experience graph was never tried.
  const explicitLandmarks = integerArg(input.landmarks);
  const landmarkLimit = explicitLandmarks ?? 4;
  const fromPoint = loaded.index.resolve(from);
  const toPoint = loaded.index.resolve(to);
  const cacheKey: RouteCacheKey = {
    mapId: base.id,
    baseHash: base.hash,
    varSetHash: loaded.snapshot.var_set_hash ?? null,
    dynHash: loaded.snapshot.dyn_hash,
    movement: base.profile.movement,
    cornerCutting,
    theta,
    hpa,
    jps,
    landmarkLimit,
    from: fromPoint.pos,
    to: toPoint.pos,
  };
  const cached = defaultRouteCache.get(cacheKey);
  const fromCache =
    cached === undefined
      ? undefined
      : routeFromCache(cached, loaded.index, fromPoint, toPoint);
  const result =
    fromCache ??
    computeRoute(loaded.index, from, to, {
      cornerCutting,
      landmarks: landmarkLimit,
      theta,
      hpa,
      jps,
    });

  // The experience branch may run, so the initial verdict must not claim a cause
  // yet. `NO_GRAPH` is only set after actually loading the graph and finding it
  // empty; before that the honest value is "not attempted".
  const experienceMeta: null | {
    used: boolean;
    reason: string | null;
    nodes: number;
    edges: number;
    cost: number | null;
  } =
    base.profile.movement === 'platformer' || input.experience === false
      ? null
      : {
          used: false,
          // Distinguish "the caller asked for a different answer" from "nothing
          // was tried". Reporting NO_GRAPH before the graph is read told the
          // reader there was no graph when the truth was that nothing looked.
          reason: explicitLandmarks === undefined ? null : 'LANDMARKS_REQUESTED',
          nodes: 0,
          edges: 0,
          cost: null,
        };

  const meta = {
    ...routeMeta(
      base.id,
      base.version,
      base.hash,
      result.from.pos,
      result.to.pos,
      result.cost,
      result.steps,
      result.landmarks.map((entity) => entity.id),
      result.path,
      loaded.snapshot,
    ),
    found: result.found,
    reason: result.reason ?? null,
    algorithm: result.algorithm ?? 'astar',
    ...(result.theta === undefined ? {} : { theta: result.theta }),
    cache: fromCache === undefined ? 'miss' : 'hit',
    experience: experienceMeta,
  };

  // Experience graph is an optional fast path; base A*/HPA remains authority.
  //
  // A hit here is *not* cached: the cache key describes a request, and this
  // answer depends on the experience graph, which lives outside the key. Caching
  // it would serve an experience route for a request that has since lost its
  // graph, and would make the first (A*) answer unreachable.
  if (
    result.found &&
    explicitLandmarks === undefined &&
    input.experience !== false &&
    base.profile.movement !== 'platformer'
  ) {
    try {
      const graph = await loadExperienceFor(store, base.id, base.hash, base.version);
      if (graph.nodes.length >= 2 && graph.edges.length > 0) {
        const walkable = loaded.index.map.walkable;
        const [width, height] = base.coord.size;
        const experience = routeWithExperience(graph, {
          start: result.from.pos,
          goal: result.to.pos,
          baseCost: result.cost,
          mapVersion: base.version,
          baseHash: base.hash,
          ...(stringArg(input.profile) === undefined
            ? {}
            : { profile: stringArg(input.profile)! }),
          isClear: (from, to) => segmentClear(walkable, width, height, from, to),
        });
        meta.experience = {
          used: experience.used,
          reason: experience.reason ?? null,
          nodes: experience.nodes,
          edges: experience.edges,
          cost: Number.isFinite(experience.cost) ? experience.cost : null,
        };
        if (experience.used && experience.path.length >= 2) {
          const routePoints = experience.path;
          const steps = Math.max(0, routePoints.length - 1);
          return {
            text: explain
              ? `WHY ${result.from.label} -> ${result.to.label} | cost=${experience.cost.toFixed(1)} | steps=${steps} | experience`
              : `R ${result.from.label} -> ${result.to.label} | ${experience.cost.toFixed(1)}t | ${steps} steps | exp`,
            meta: {
              ...meta,
              experience_used: true,
              path: routePoints,
              steps,
              cost: experience.cost,
              risk: experience.risk,
              landmarks: [],
            },
          };
        }
      } else {
        // The graph was loaded and is unusable: now `NO_GRAPH` is a fact rather
        // than a guess made before anything was read.
        meta.experience = {
          used: false,
          reason: 'NO_GRAPH',
          nodes: graph.nodes.length,
          edges: graph.edges.length,
          cost: null,
        };
      }
    } catch {
      // Learning data is optional; a broken graph must never break routing, but
      // the reason must not read as "never tried".
      meta.experience = {
        used: false,
        reason: 'GRAPH_UNREADABLE',
        nodes: 0,
        edges: 0,
        cost: null,
      };
    }
  }

  // Only a plain planner answer is cacheable: no explicit landmark count (the
  // key would differ) and no experience route (the graph is not in the key).
  if (cached === undefined || fromCache === undefined) {
    defaultRouteCache.set(cacheKey, {
      found: result.found,
      path: result.path,
      cost: result.cost,
      steps: result.steps,
      landmarkIds: result.landmarks.map((entity) => entity.id),
      algorithm: result.algorithm,
      ...(result.theta === undefined ? {} : { theta: result.theta }),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    });
  }
  if (!result.found) {
    const code = result.reason ?? 'NO_PATH';
    return {
      text: `E ${code}: ${result.from.label} -> ${result.to.label}. Next: nav({op:"reach", from:"${result.from.label}", to:"${result.to.label}"})`,
      meta: { ...meta, code },
    };
  }
  if (explain) {
    const via = result.landmarks.length > 0 ? ` | landmarks=${result.landmarks.map((entity) => entity.id).join(',')}` : '';
    return {
      text: `WHY ${result.from.label} -> ${result.to.label} | cost=${result.cost.toFixed(1)} | steps=${result.steps}${via}`,
      meta,
    };
  }
  const text = result.text;
  return { text, meta };
}

async function reach(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const loaded = await loadIndex(store, config, input, context);
  if (isToolResult(loaded)) return loaded;
  const from = pointArg(input.from) ?? worldPlayerRef(loaded.snapshot);
  const to = pointArg(input.to);
  if (from === undefined || to === undefined) {
    const message =
      from === undefined && to === undefined
        ? 'from and to are required (no player/spawn to default from)'
        : from === undefined
          ? 'from is required (no player/spawn to default from)'
          : 'to is required';
    return errorResult(
      'BAD_REQUEST',
      message,
      'nav({op:"reach", from:"S1", to:"P1"})',
    );
  }
  if (loaded.index.map.base.profile.movement === 'platformer') {
    const requested = stringArrayArg(input.abilities);
    const result = computePlatformRoute(loaded.index, from, to, {
      ...(requested === undefined ? {} : { abilities: requested }),
    });
    return {
      text: result.found
        ? `YES ${result.from.label} -> ${result.to.label} | ${result.cost.toFixed(1)}t | ${result.jumps} jumps`
        : `NO ${result.from.label} -> ${result.to.label} | ${result.reason ?? 'NO_PATH'}`,
      meta: {
        map_id: loaded.index.map.base.id,
        found: result.found,
        from: result.from.pos,
        to: result.to.pos,
        cost: result.found ? result.cost : null,
        jumps: result.jumps,
        reason: result.reason ?? null,
        ...(result.rejected === undefined ? {} : { rejected: result.rejected }),
        ...(result.rejectedSummary === undefined ? {} : { rejected_summary: result.rejectedSummary }),
        ...(result.found ? {} : { code: result.reason ?? 'NO_PATH' }),
      },
    };
  }
  const result = computeRoute(loaded.index, from, to, {
    ...(booleanArg(input.corner_cutting) === undefined
      ? {}
      : { cornerCutting: booleanArg(input.corner_cutting) }),
  });
  return {
    text: result.found
      ? `YES ${result.from.label} -> ${result.to.label} | ${result.cost.toFixed(1)}t | ${result.steps} steps`
      : `NO ${result.from.label} -> ${result.to.label} | ${result.reason ?? 'NO_PATH'}`,
    meta: {
      map_id: loaded.index.map.base.id,
      found: result.found,
      from: result.from.pos,
      to: result.to.pos,
      cost: result.found ? result.cost : null,
      steps: result.steps,
      reason: result.reason ?? null,
      ...(result.found ? {} : { code: result.reason ?? 'NO_PATH' }),
    },
  };
}

async function nearest(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const loaded = await loadIndex(store, config, input, context);
  if (isToolResult(loaded)) return loaded;
  const at = pointArg(input.at);
  if (at === undefined) return errorResult('BAD_REQUEST', 'at is required', 'nav({op:"nearest", at:"S1"})');
  const k = integerArg(input.k) ?? 1;
  if (k < 1) return errorResult('BAD_REQUEST', 'k must be a positive integer');
  const index = loaded.index;
  const resolved = index.resolve(at);
  const results = index.nearest(at, stringArrayArg(input.kinds), k);
  const lines = results.map((entity) => {
    const name = entity.name === undefined ? '' : ` "${entity.name}"`;
    return `${entity.id} ${entity.kind}${name} (${entity.pos[0]},${entity.pos[1]}) d=${entity.distance.toFixed(1)}`;
  });
  return {
    text: `NEAREST ${index.map.base.id} ${resolved.label}\n${lines.join('\n')}`,
    meta: {
      map_id: index.map.base.id,
      at: resolved.pos,
      results: results.map((entity) => ({
        id: entity.id,
        group: entity.group,
        kind: entity.kind,
        ...(entity.name === undefined ? {} : { name: entity.name }),
        pos: entity.pos,
        distance: entity.distance,
      })),
    },
  };
}

async function fieldQuery(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const loaded = await loadIndex(store, config, input, context);
  if (isToolResult(loaded)) return loaded;
  const base = loaded.index.map.base;
  const [width, height] = base.coord.size;
  const goalRef = pointArg(input.to) ?? pointArg(input.at);
  if (goalRef === undefined) {
    return errorResult('BAD_REQUEST', 'to is required for field', 'nav({op:"field", to:"P1"})');
  }
  const goal = loaded.index.resolve(goalRef);
  const field = buildFlowField(
    {
      width,
      height,
      walkable: loaded.index.map.walkable ?? new Uint8Array(width * height),
      movement: base.profile.movement === 'grid4' ? 'grid4' : 'grid8',
    },
    [goal.pos],
  );
  const fromRef = pointArg(input.from) ?? worldPlayerRef(loaded.snapshot);
  if (fromRef === undefined) {
    const reachable = field.distances.filter((value) => Number.isFinite(value)).length;
    return {
      text: `FLOW ${base.id} goal=${goal.label} reachable=${reachable}`,
      meta: {
        map_id: base.id,
        goal: goal.pos,
        reachable,
        mode: field.movement,
        ...(input.follow === true ? { field: summarizeField(field) } : {}),
      },
    };
  }
  const from = loaded.index.resolve(fromRef);
  const walked = walkFlow(field, { at: from.pos });
  const meta = {
    map_id: base.id,
    from: from.pos,
    goal: goal.pos,
    reached: walked.reached,
    steps: walked.steps,
    path: walked.path,
    mode: field.movement,
    dyn_hash: loaded.snapshot.dyn_hash,
    snapshot_hash: loaded.snapshot.snapshot_hash,
  };
  if (!walked.reached) {
    return {
      text: `E NO_FLOW: ${from.label} -> ${goal.label}`,
      meta: { ...meta, code: 'NO_FLOW' },
    };
  }
  return {
    text: `FLOW ${from.label} -> ${goal.label} | ${walked.steps} steps`,
    meta,
  };
}

function summarizeField(field: FlowField): {
  width: number;
  height: number;
  directions: string[];
} {
  return {
    width: field.width,
    height: field.height,
    directions: field.directions,
  };
}

async function laneRoute(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const loaded = await loadIndex(store, config, input, context);
  if (isToolResult(loaded)) return loaded;
  const base = loaded.index.map.base;
  const from = pointArg(input.from);
  const to = pointArg(input.to);
  const fromLane = stringArg(input.from_lane);
  const toLane = stringArg(input.to_lane);
  if (fromLane === undefined && toLane === undefined && from === undefined && to === undefined) {
    return errorResult(
      'BAD_REQUEST',
      'lane requires from/to or from_lane/to_lane',
      'nav({op:"lane", from:"S1", to:"L1"})',
    );
  }
  const result = computeLaneRoute(loaded.index.map, {
    ...(fromLane === undefined ? {} : { fromLane }),
    ...(toLane === undefined ? {} : { toLane }),
    ...(from === undefined ? {} : { from: loaded.index.resolve(from).pos }),
    ...(to === undefined ? {} : { to: loaded.index.resolve(to).pos }),
  });
  const meta = {
    map_id: base.id,
    found: result.found,
    lanes: result.lanes,
    cost: Number.isFinite(result.cost) ? result.cost : null,
    path: result.path,
    reason: result.reason ?? null,
    ...(result.found ? {} : { code: result.reason ?? 'NO_PATH' }),
    dyn_hash: loaded.snapshot.dyn_hash,
    snapshot_hash: loaded.snapshot.snapshot_hash,
  };
  if (!result.found) {
    return {
      text: `E ${result.reason ?? 'NO_PATH'}: lane route on ${base.id}`,
      meta,
    };
  }
  const last = result.path[result.path.length - 1]!;
  return {
    text: `LANE ${base.id} ${result.lanes.join('>')} | ${result.cost.toFixed(1)}t | (${last[0]},${last[1]})`,
    meta,
  };
}

async function crossMap(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const fromMap = stringArg(input.from_map);
  const toMap = stringArg(input.to_map) ?? stringArg(input.map_id);
  if (fromMap === undefined || toMap === undefined) {
    return errorResult(
      'BAD_REQUEST',
      'cross requires from_map and to_map',
      'nav({op:"cross", from_map:"a", from:"S1", to_map:"b", to:"P1"})',
    );
  }
  const fromRef = pointArg(input.from) ?? 'S1';
  const toRef = pointArg(input.to);
  if (toRef === undefined) {
    return errorResult('BAD_REQUEST', 'cross requires to (target on to_map)');
  }
  const route = await crossMapRoute({
    store,
    fromMap,
    toMap,
    from: fromRef,
    to: toRef,
    ...(context === undefined ? {} : { context }),
  });
  const meta = {
    map_id: fromMap,
    to_map: toMap,
    found: route.found,
    maps: route.maps,
    legs: route.legs,
    cost: Number.isFinite(route.cost) ? route.cost : null,
    reason: route.reason ?? null,
    missing: route.missing ?? null,
    ...(route.found ? {} : { code: route.reason ?? 'NO_PATH' }),
  };
  if (!route.found) {
    const missing =
      route.missing === undefined || route.missing.length === 0
        ? ''
        : ` missing=${route.missing.map((item) => item.quest ?? item.flag ?? item.save ?? '?').join(',')}`;
    return {
      text: `E ${route.reason ?? 'NO_PATH'}: ${fromMap} -> ${toMap}${missing}`,
      meta,
    };
  }
  return {
    text: `CROSS ${fromMap} -> ${toMap} via ${route.maps.join('>')} | ${route.cost.toFixed(1)}t | legs=${route.legs.length}`,
    meta,
  };
}

async function interact(
  store: MapStore,
  config: ToolConfig,
  input: Record<string, unknown>,
  context?: VarContext,
): Promise<ToolResult> {
  const loaded = await loadIndex(store, config, input, context);
  if (isToolResult(loaded)) return loaded;
  const at = pointArg(input.at) ?? worldPlayerRef(loaded.snapshot);
  if (at === undefined) {
    return errorResult(
      'BAD_REQUEST',
      'at is required (no player/spawn to default from)',
      'nav({op:"interact", at:"C1", facing:"1,0"})',
    );
  }
  const requested = stringArg(input.mode) ?? 'mouse';
  if (!INTERACT_MODES.includes(requested as InteractionMode)) {
    return errorResult('BAD_REQUEST', `mode must be ${INTERACT_MODES.join('|')}`);
  }
  const facingRef = pointArg(input.facing);
  const facing =
    Array.isArray(facingRef)
      ? (facingRef as [number, number])
      : typeof facingRef === 'string' && /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/.test(facingRef)
        ? (facingRef.split(',').map(Number) as [number, number])
        : undefined;
  if (input.facing !== undefined && facing === undefined) {
    return errorResult('BAD_REQUEST', 'facing must be "dx,dy"', 'nav({op:"interact", facing:"1,0"})');
  }
  const target = pointArg(input.target);
  const verb = stringArg(input.verb);
  const range = numberArg(input.range);
  const result = resolveInteraction(
    loaded.index.map,
    requested as InteractionMode,
    {
      at,
      ...(facing === undefined ? {} : { facing }),
      ...(target === undefined ? {} : { target }),
      ...(verb === undefined ? {} : { verb }),
      ...(range === undefined ? {} : { range }),
    },
    { index: loaded.index },
  );
  const base = loaded.index.map.base;
  const meta = {
    map_id: base.id,
    mode: result.mode,
    from: result.from,
    facing: result.facing,
    hit: result.hit,
    targets: result.targets,
    reason: result.reason ?? null,
    ...(result.reason === undefined ? {} : { code: result.reason }),
    dyn_hash: loaded.snapshot.dyn_hash,
    snapshot_hash: loaded.snapshot.snapshot_hash,
  };
  if (result.hit === null) {
    const unsupported =
      result.reason === 'VERB_UNSUPPORTED' && result.targets[0] !== undefined
        ? ` target=${result.targets[0].id} supported=${result.targets[0].verbs.join(',') || 'none'}`
        : '';
    return {
      text: `E ${result.reason ?? 'NO_TARGET'}: ${result.mode} from (${result.from[0]},${result.from[1]})${unsupported}`,
      meta,
    };
  }
  const hit = result.hit;
  return {
    text: `INTERACT ${hit.id} ${hit.kind} (${hit.pos[0]},${hit.pos[1]}) verbs=${hit.verbs.join(',')} range=${hit.range}${hit.requires.length > 0 ? ` req=${hit.requires.length}` : ''}`,
    meta,
  };
}

export async function handleNav(
  args: unknown,
  store: MapStore,
  config: ToolConfig = {},
  exec: ToolExec = {},
): Promise<ToolResult> {
  checkAborted(exec);
  const input = (args !== null && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const scopedStore = store.withContext(exec);
  const op = stringArg(input.op) ?? 'route';
  try {
    store = scopedStore;
    const context =
      input.context === undefined ? undefined : parseVarContext(input.context);
    if (op === 'route') return await route(store, config, input, false, context);
    if (op === 'why') return await route(store, config, input, true, context);
    if (op === 'reach') return await reach(store, config, input, context);
    if (op === 'nearest') return await nearest(store, config, input, context);
    if (op === 'interact') return await interact(store, config, input, context);
    if (op === 'field') return await fieldQuery(store, config, input, context);
    if (op === 'lane') return await laneRoute(store, config, input, context);
    if (op === 'cross') return await crossMap(store, config, input, context);
    return errorResult('BAD_REQUEST', `unknown nav op: ${op}`, `nav({op:"${NAV_OPS[0]}"})`);
  } catch (error) {
    return toErrorResult(error);
  }
}

export function createNavDefinition(store: MapStore, config: ToolConfig = {}): ToolDefinition {
  return {
    name: 'nav',
    description:
      'Compute a 2D route or spatial answer on a BASE+VAR+DYN WorldSnapshot. Ops: route|reach|nearest|why|interact|field|lane|cross. Omit from to start at the DYN player. Returns landmarks, cost and ETA; the full path stays in meta. Never ask the model to calculate coordinates.',
    parameters: {
      op: {
        type: 'string',
        required: true,
        enum: [...NAV_OPS],
        description: 'route, reach, nearest, why, interact, field, lane, cross.',
      },
      map_id: { type: 'string', description: 'Map id. Omitted when the store has exactly one map.' },
      from: { type: 'string', description: 'Start entity id or "x,y".' },
      to: { type: 'string', description: 'Goal entity id or "x,y".' },
      at: { type: 'string', description: 'Origin entity id or "x,y" for nearest/interact.' },
      facing: { type: 'string', description: 'interact raycast: facing vector "dx,dy".' },
      target: { type: 'string', description: 'interact mouse/graph: clicked hotspot id or "x,y".' },
      verb: { type: 'string', description: 'interact: required verb, e.g. look/talk/use/take/open.' },
      range: { type: 'number', description: 'interact proximity: maximum distance in tiles. Default 1.' },
      mode: {
        type: 'string',
        enum: [...INTERACT_MODES],
        description: 'interact mode: proximity|raycast|mouse|graph. Default mouse.',
      },
      kinds: { type: 'array', items: { type: 'string' }, description: 'Filter by kind/group.' },
      k: { type: 'integer', description: 'Maximum nearest results. Default 1.' },
      landmarks: { type: 'integer', description: 'Maximum landmarks in route text. Default 4.' },
      corner_cutting: { type: 'boolean', description: 'Allow diagonal corner cutting.' },
      theta: { type: 'boolean', description: 'Route: use Theta* any-angle smoothing when possible.' },
      from_lane: { type: 'string', description: 'Lane op: start lane id.' },
      to_lane: { type: 'string', description: 'Lane op: destination lane id.' },
      from_map: { type: 'string', description: 'Cross op: source map id.' },
      to_map: { type: 'string', description: 'Cross op: destination map id.' },
      context: {
        type: 'object',
        additionalProperties: true,
        description: 'Optional VAR context: {quests, save, flags}. Activates BASE+VAR+DYN WorldSnapshot reads.',
      },
    },
    output: { schema: OUTPUT_SCHEMA, render: renderResult },
    execute: (args, exec) => handleNav(args, store, config, exec),
  };
}
