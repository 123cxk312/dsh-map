import type { Pos } from '../map/types.ts';
import { MapIndex, type IndexedEntity, type PointRef, type ResolvedPoint } from '../query/index.ts';
import { astar } from './astar.ts';
import { astarHpa } from './hpa.ts';
import { astarJps } from './jps.ts';
import { astarTheta } from './theta.ts';

export interface RouteOptions {
  cornerCutting?: boolean;
  cost?: ArrayLike<number>;
  blocked?: Uint8Array;
  landmarkRadius?: number;
  landmarks?: number;
  /** Use hierarchical A* for maps above the HPA area threshold. Default true. */
  hpa?: boolean;
  /** Prefer JPS when corner cutting is allowed and cost is uniform. Default true. */
  jps?: boolean;
  /** Prefer Theta* for any-angle smoothing when JPS is not applicable. Default false. */
  theta?: boolean;
  /** Explicit HPA cluster size in tiles. */
  clusterSize?: number;
}

export interface RouteResult {
  found: boolean;
  from: ResolvedPoint;
  to: ResolvedPoint;
  path: Pos[];
  cost: number;
  steps: number;
  landmarks: IndexedEntity[];
  text: string;
  reason?: string;
  /** Which planner produced the path; `astar` also covers the HPA/JPS fallback. */
  algorithm: 'astar' | 'hpa' | 'jps' | 'theta';
  /** Present when Theta* was attempted. */
  theta?: { readonly used: boolean; readonly reason?: string };
}

/**
 * The human-readable answer for a found route.
 *
 * Both `computeRoute` and the cache-hit path in the tool call this, so the text
 * of a hit cannot drift from the text of the miss that filled it. Labels come
 * from the current request (the same position can be addressed as `S1` or
 * `7,5`), which is why the text is rebuilt rather than cached.
 */
export function routeText(result: {
  readonly from: ResolvedPoint;
  readonly to: ResolvedPoint;
  readonly cost: number;
  readonly steps: number;
  readonly landmarks: readonly IndexedEntity[];
  readonly theta?: { readonly used: boolean; readonly reason?: string };
}): string {
  const via =
    result.landmarks.length > 0
      ? ` via ${result.landmarks.map((entity) => entity.id).join(',')}`
      : '';
  const thetaNote =
    result.theta?.used === false && result.theta.reason !== undefined
      ? ` | theta UNUSED (${result.theta.reason})`
      : '';
  return `R ${result.from.label} -> ${result.to.label}${via} | ${result.cost.toFixed(1)}t | ${result.steps} steps${thetaNote}`;
}

function entityBuckets(index: MapIndex): Map<number, IndexedEntity[]> {
  const [width] = index.map.base.coord.size;
  const buckets = new Map<number, IndexedEntity[]>();
  for (const entity of index.entities) {
    const key = entity.pos[1] * width + entity.pos[0];
    const bucket = buckets.get(key) ?? [];
    bucket.push(entity);
    buckets.set(key, bucket);
  }
  return buckets;
}

function findLandmarks(
  index: MapIndex,
  path: Pos[],
  from: ResolvedPoint,
  to: ResolvedPoint,
  radius: number,
  limit: number,
): IndexedEntity[] {
  if (limit <= 0) return [];
  const [width, height] = index.map.base.coord.size;
  const buckets = entityBuckets(index);
  const excluded = new Set<string>();
  if (from.entity) excluded.add(from.entity.id);
  if (to.entity) excluded.add(to.entity.id);
  const seen = new Set<string>(excluded);
  const result: IndexedEntity[] = [];
  const radiusSquared = radius * radius;
  const cellRadius = Math.max(1, Math.min(16, Math.ceil(Number.isFinite(radius) ? radius : 1.5)));

  for (const [x, y] of path) {
    for (let oy = -cellRadius; oy <= cellRadius; oy++) {
      for (let ox = -cellRadius; ox <= cellRadius; ox++) {
        const nx = x + ox;
        const ny = y + oy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        for (const entity of buckets.get(ny * width + nx) ?? []) {
          // Routes are placed at the midpoint of their endpoints; treating one as a `via` landmark would name a
          // synthetic point as if it were a real place the player passes through.
          if (seen.has(entity.id) || entity.group === 'actor' || entity.group === 'route') continue;
          const dx = entity.pos[0] - x;
          const dy = entity.pos[1] - y;
          if (dx * dx + dy * dy > radiusSquared) continue;
          seen.add(entity.id);
          result.push(entity);
          if (result.length >= limit) return result;
        }
      }
    }
  }
  return result;
}

export function computeRoute(
  index: MapIndex,
  fromRef: PointRef,
  toRef: PointRef,
  options: RouteOptions = {},
): RouteResult {
  const from = index.resolve(fromRef);
  const to = index.resolve(toRef);
  const walkable = index.map.walkable;
  const movement = index.map.base.profile.movement;

  if (!walkable) {
    return {
      found: false,
      from,
      to,
      path: [],
      cost: Number.POSITIVE_INFINITY,
      steps: 0,
      landmarks: [],
      text: `NO_WALKABLE ${from.label} -> ${to.label}`,
      reason: 'NO_WALKABLE',
      algorithm: 'astar',
    };
  }
  if (movement !== 'grid4' && movement !== 'grid8') {
    return {
      found: false,
      from,
      to,
      path: [],
      cost: Number.POSITIVE_INFINITY,
      steps: 0,
      landmarks: [],
      text: `UNSUPPORTED_MOVEMENT ${movement}`,
      reason: 'UNSUPPORTED_MOVEMENT',
      algorithm: 'astar',
    };
  }

  const [width, height] = index.map.base.coord.size;
  const cornerCutting = options.cornerCutting ?? index.map.base.rules.corner_cutting;
  const blocked = options.blocked === undefined ? {} : { blocked: options.blocked };
  const area = width * height;
  const hpaEligible = options.hpa !== false && options.cost === undefined && area >= 128 * 128;
  const jpsEligible =
    options.jps !== false &&
    options.cost === undefined &&
    cornerCutting === true &&
    !hpaEligible &&
    movement === 'grid8';
  const thetaEligible =
    options.theta === true &&
    options.cost === undefined &&
    !hpaEligible &&
    !jpsEligible &&
    movement === 'grid8';
  let result: RouteResult & { algorithm: 'astar' | 'hpa' | 'jps' | 'theta' };
  let thetaMeta: { used: boolean; reason?: string } | undefined;
  if (options.theta === true && !thetaEligible) {
    // Explicitly asked for Theta* but this call will not try it. Say why instead of
    // silently returning the same route as without the flag.
    thetaMeta = {
      used: false,
      reason:
        movement !== 'grid8'
          ? 'UNSUPPORTED_MOVEMENT'
          : options.cost !== undefined
            ? 'COST_LAYER'
            : hpaEligible
              ? 'HPA'
              : 'JPS',
    };
  }
  if (jpsEligible) {
    const jps = astarJps({
      walkable,
      width,
      height,
      start: from.pos,
      goal: to.pos,
      movement,
      cornerCutting,
      ...blocked,
    });
    result =
      jps.algorithm === 'jps'
        ? {
            found: jps.found,
            from,
            to,
            path: jps.path,
            cost: jps.cost,
            steps: Math.max(0, jps.path.length - 1),
            landmarks: [],
            text: '',
            algorithm: 'jps',
            ...(jps.found ? {} : { reason: 'NO_PATH' as const }),
          }
        : {
            ...astar({
              walkable,
              width,
              height,
              start: from.pos,
              goal: to.pos,
              movement,
              cornerCutting,
              ...blocked,
            }),
            from,
            to,
            steps: 0,
            landmarks: [],
            text: '',
            algorithm: 'astar' as const,
          };
  } else if (thetaEligible) {
    const theta = astarTheta({
      walkable,
      width,
      height,
      start: from.pos,
      goal: to.pos,
      movement,
      cornerCutting,
      ...blocked,
    });
    if (theta.algorithm === 'theta') {
      thetaMeta = { used: true };
      result = {
        found: theta.found,
        from,
        to,
        path: theta.path,
        cost: theta.cost,
        steps: Math.max(0, theta.path.length - 1),
        landmarks: [],
        text: '',
        algorithm: 'theta',
        ...(theta.found ? {} : { reason: 'NO_PATH' as const }),
      };
    } else {
      thetaMeta = { used: false, reason: theta.reason };
      result = {
        ...astar({
          walkable,
          width,
          height,
          start: from.pos,
          goal: to.pos,
          movement,
          cornerCutting,
          ...blocked,
        }),
        from,
        to,
        steps: 0,
        landmarks: [],
        text: '',
        algorithm: 'astar' as const,
      };
    }
  } else if (hpaEligible) {
    result = {
      ...astarHpa(walkable, width, height, from.pos, to.pos, {
        movement,
        cornerCutting,
        ...blocked,
        ...(options.clusterSize === undefined ? {} : { clusterSize: options.clusterSize }),
      }),
      from,
      to,
      steps: 0,
      landmarks: [],
      text: '',
    };
  } else {
    result = {
      ...astar({
        walkable,
        width,
        height,
        start: from.pos,
        goal: to.pos,
        movement,
        cornerCutting,
        ...(options.cost === undefined ? {} : { cost: options.cost }),
        ...blocked,
      }),
      from,
      to,
      steps: 0,
      landmarks: [],
      text: '',
      algorithm: 'astar' as const,
    };
  }

  if (!result.found) {
    return {
      found: false,
      from,
      to,
      path: [],
      cost: Number.POSITIVE_INFINITY,
      steps: 0,
      landmarks: [],
      text: `NO_PATH ${from.label} -> ${to.label}`,
      reason: 'NO_PATH',
      algorithm: result.algorithm,
      ...(thetaMeta === undefined ? {} : { theta: thetaMeta }),
    };
  }

  const landmarks = findLandmarks(
    index,
    result.path,
    from,
    to,
    options.landmarkRadius ?? 1.5,
    options.landmarks ?? 4,
  );
  const steps = Math.max(0, result.path.length - 1);
  const text = routeText({
    from,
    to,
    cost: result.cost,
    steps,
    landmarks,
    ...(thetaMeta === undefined ? {} : { theta: thetaMeta }),
  });

  return {
    found: true,
    from,
    to,
    path: result.path,
    cost: result.cost,
    steps,
    landmarks,
    text,
    algorithm: result.algorithm,
    ...(thetaMeta === undefined ? {} : { theta: thetaMeta }),
  };
}
