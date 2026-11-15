import { isMetricCalibration, roundTripStats } from './coord.ts';
import { reachableMask } from './grid.ts';
import { contentHash, freezeHash, hashProfileOf, HASH_PROFILE } from './hash.ts';
import { validateSchema, validateSolidLayer, validateWalkableLayer } from './schema.ts';
import type { BaseMap, BinaryLayers, Issue, Pos } from './types.ts';

export interface ValidateOptions {
  checkReachability?: boolean;
  visualHash?: string | null;
  /** Merged BASE+VAR snapshots intentionally differ from the frozen BASE. */
  skipFreezeCheck?: boolean;
}

/**
 * The first way a ladder layer contradicts the walkable layer, if any.
 *
 * A ladder tile must also be walkable — that is what lets ordinary grid
 * pathfinding climb it without a planner change. The rule lives here so every
 * consumer checks the same thing: `MapStore` on load/save, `validateBase` for
 * merged VAR snapshots and tool reports, and any future reader of a
 * `LoadedMap`.
 */
export type LadderViolation =
  | { readonly kind: 'no-walkable' }
  | { readonly kind: 'size'; readonly ladders: number; readonly walkable: number }
  | { readonly kind: 'tile'; readonly index: number };

export function ladderViolation(layers: BinaryLayers): LadderViolation | undefined {
  const ladders = layers.ladders;
  if (ladders === undefined) return undefined;
  const walkable = layers.walkable;
  if (walkable === undefined) return { kind: 'no-walkable' };
  if (ladders.length !== walkable.length) {
    return { kind: 'size', ladders: ladders.length, walkable: walkable.length };
  }
  for (let index = 0; index < ladders.length; index++) {
    if (ladders[index] !== 0 && walkable[index] === 0) return { kind: 'tile', index };
  }
  return undefined;
}

function anchorPoints(base: BaseMap): Array<{ id: string; pos: Pos }> {
  const anchors: Array<{ id: string; pos: Pos }> = [];
  for (const key of ['pois', 'objectives', 'spawns', 'hotspots'] as const) {
    for (const entity of base.entities[key] ?? []) {
      anchors.push({ id: entity.id, pos: entity.pos });
    }
  }
  return anchors;
}

export function validateBase(base: BaseMap, layers: BinaryLayers = {}, options: ValidateOptions = {}): Issue[] {
  const issues = validateSchema(base);
  const checkReachability = options.checkReachability ?? true;

  if (layers.walkable) {
    issues.push(...validateWalkableLayer(base, layers.walkable));
  } else if (base.coord.type === 'grid2d' && base.profile.perspective !== 'point_click') {
    issues.push({ path: 'layers.walkable', message: 'grid map requires a walkable layer', level: 'error' });
  }
  if (layers.solid) {
    issues.push(...validateSolidLayer(base, layers.solid));
  }
  // Ladders are a *subset* of walkable, not an independent surface. Checking
  // here as well as in the store means a merged VAR snapshot cannot quietly
  // produce a ladder tile nobody can reach.
  const ladderProblem = ladderViolation(layers);
  if (ladderProblem !== undefined) {
    if (ladderProblem.kind === 'no-walkable') {
      issues.push({
        path: 'layers.ladders',
        message: 'a ladders layer requires a walkable layer to sit on',
        level: 'error',
      });
    } else if (ladderProblem.kind === 'size') {
      issues.push({
        path: 'layers.ladders',
        message: `ladders length ${ladderProblem.ladders} does not match walkable ${ladderProblem.walkable}`,
        level: 'error',
      });
    } else {
      issues.push({
        path: `layers.ladders[${String(ladderProblem.index)}]`,
        message: 'ladder tile is not walkable',
        level: 'error',
      });
    }
  }

  const calibration = base.coord.calibration;
  const isVisual =
    base.ext?.visual !== undefined ||
    base.ext?.vision !== undefined ||
    base.meta.source === 'vision' ||
    base.meta.source === 'hybrid';
  if (isVisual && !isMetricCalibration(calibration)) {
    issues.push({
      path: 'coord.calibration',
      message: 'visual maps require affine2d or homography3x3 calibration',
      level: 'error',
    });
  }
  if (isMetricCalibration(calibration)) {
    try {
      const stats = roundTripStats(base.coord, 1000);
      if (stats.max > 1) {
        issues.push({
          path: 'coord.calibration',
          message: `coordinate round-trip max ${stats.max.toFixed(3)} exceeds 1 tile`,
          level: 'error',
        });
      } else if (stats.p95 > 0.5) {
        issues.push({
          path: 'coord.calibration',
          message: `coordinate round-trip p95 ${stats.p95.toFixed(3)} exceeds 0.5 tile`,
          level: 'warning',
        });
      }
    } catch (error) {
      issues.push({
        path: 'coord.calibration',
        message: `coordinate round-trip failed: ${(error as Error).message}`,
        level: 'error',
      });
    }
  }
  const rmse = calibration?.rmse;
  if (typeof rmse === 'number') {
    if (rmse > 1) {
      issues.push({ path: 'coord.calibration.rmse', message: `rmse ${rmse} exceeds 1 tile`, level: 'error' });
    } else if (rmse > 0.5) {
      issues.push({ path: 'coord.calibration.rmse', message: `rmse ${rmse} exceeds 0.5 tile`, level: 'warning' });
    }
  }

  if (checkReachability && layers.walkable && (base.profile.movement === 'grid4' || base.profile.movement === 'grid8')) {
    const [width, height] = base.coord.size;
    const anchors = anchorPoints(base);
    const [first] = anchors;
    if (first) {
      const startIndex = first.pos[1] * width + first.pos[0];
      if (!layers.walkable[startIndex]) {
        issues.push({
          path: `entities:${first.id}.pos`,
          message: 'anchor is on a non-walkable tile',
          level: 'error',
        });
      }
      const mask = reachableMask(
        layers.walkable,
        width,
        height,
        first.pos,
        base.profile.movement,
        base.rules.corner_cutting,
      );
      for (const anchor of anchors) {
        const index = anchor.pos[1] * width + anchor.pos[0];
        if (!layers.walkable[index]) {
          if (anchor.id !== first.id) {
            issues.push({
              path: `entities:${anchor.id}.pos`,
              message: 'anchor is on a non-walkable tile',
              level: 'error',
            });
          }
        } else if (!mask[index]) {
          issues.push({
            path: `entities:${anchor.id}.pos`,
            message: `unreachable from ${first.id}`,
            level: 'error',
          });
        }
      }
    }
  }

  if (layers.terrain) {
    const expected = base.coord.size[0] * base.coord.size[1];
    if (layers.terrain.length !== expected) {
      issues.push({
        path: 'terrain',
        message: `terrain length ${layers.terrain.length} does not match ${expected}`,
        level: 'error',
      });
    }
  }

  const platforms = base.entities.platforms ?? [];
  const jumpLinks = base.entities.jump_links ?? [];
  if (jumpLinks.length > 0) {
    const ids = new Set(platforms.map((platform) => platform.id));
    if (platforms.length === 0) {
      issues.push({
        path: 'entities.jump_links',
        message: 'jump links require platforms',
        level: 'error',
      });
    }
    jumpLinks.forEach((link, index) => {
      if (!ids.has(link.from) || !ids.has(link.to)) {
        issues.push({
          path: `entities.jump_links[${index}]`,
          message: 'jump link must reference existing platform ids',
          level: 'error',
        });
      }
    });
  }

  if (base.meta.status === 'completed' && options.skipFreezeCheck !== true) {
    if (!base.meta.freeze_hash) {
      issues.push({
        path: 'meta.freeze_hash',
        message: 'completed map must carry freeze_hash',
        level: 'error',
      });
    } else {
      const profile = hashProfileOf(base);
      const actual = contentHash(base, layers, { profile });
      const expected =
        profile === HASH_PROFILE
          ? freezeHash(actual, options.visualHash ?? null)
          : actual;
      if (expected !== base.meta.freeze_hash) {
        issues.push({
          path: 'meta.freeze_hash',
          message: 'freeze_hash does not match current content',
          level: 'error',
        });
      }
    }
  }

  return issues;
}

export function errorsOnly(issues: Issue[]): Issue[] {
  return issues.filter((issue) => issue.level === 'error');
}

export function formatIssues(issues: Issue[]): string {
  if (issues.length === 0) return 'OK';
  return issues.map((issue) => `${issue.level.toUpperCase()} ${issue.path}: ${issue.message}`).join('\n');
}
