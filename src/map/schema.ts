import { bitboardStride } from './bitboard.ts';
import { inBounds, isGridType, validateCalibration } from './coord.ts';
import { validateProfile } from './profile.ts';
import type { BaseMap, Calibration, CoordSpec, Issue, JumpLink, MapProfile } from './types.ts';
import { SCHEMA_ID } from './types.ts';

// Mirrors `store.ts`. The `_interpret_*` form is the candidate namespace for maps written by
// `emitBase`, which is deliberately kept out of the real map name space.
const MAP_ID = /^(?:[a-z0-9]|_[a-z])[a-z0-9_]*$/;
const GAME_ID = /^[a-z0-9][a-z0-9_.-]*$/;
const ENTITY_ID = /^[A-Z][A-Z0-9_]*$/;
const CHUNK_SIZE = 64;
const ROUTE_ID = /^[A-Z][A-Z0-9_.]*$/;

/**
 * Per-type id prefixes, used only when `strictIds` is requested.
 *
 * The hard default stays the shared `ENTITY_ID` pattern: enforcing prefixes by default would reject every map
 * written before P1-2/P1-3 migrate the id scheme. Regions, chokes and routes are deliberately absent — their ids
 * are derived (`R{n}`, `K{n}`) and need that migration first.
 */
const ENTITY_ID_PREFIX: Readonly<Record<string, string>> = {
  spawns: 'SPAWN',
  slots: 'SLOT',
  resources: 'RES',
  objectives: 'OBJ',
  pois: 'POI',
  hotspots: 'HOT',
  hazards: 'HAZ',
  portals: 'PORTAL',
  lanes: 'LANE',
  platforms: 'PLAT',
  pipes: 'PIPE',
};

const QUEST_STATES = new Set(['not_started', 'in_progress', 'done', 'failed']);

export interface SchemaOptions {
  /** Require `entities.*` ids to start with their type prefix. Off by default. */
  readonly strictIds?: boolean;
}

const STATUSES = new Set(['draft', 'completed']);
const SOURCES = new Set(['manual', 'import', 'vision', 'ai', 'hybrid']);
const COORD_TYPES = new Set([
  'grid2d',
  'world2d',
  'isometric2d',
  'hex2d',
  'graph2d',
  'lane2d',
  'normalized2d',
]);
const METRIC_COORD_TYPES = new Set(['grid2d', 'world2d', 'isometric2d', 'hex2d', 'normalized2d']);
const MOVEMENTS = new Set(['grid4', 'grid8', 'free2d', 'platformer', 'hex', 'graph', 'lane']);
const LINK_TYPES = new Set(['jump', 'drop', 'dash', 'wall_jump', 'climb', 'glide', 'grapple']);

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value: unknown): value is number {
  return Number.isInteger(value);
}

function isPos(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && value.every(isFiniteNumber);
}

function isIntPos(value: unknown): value is [number, number] {
  return isPos(value) && Number.isInteger(value[0]) && Number.isInteger(value[1]);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function typeIssue(issues: Issue[], path: string, expected: string): void {
  issues.push({ path, message: `expected ${expected}`, level: 'error' });
}

const HASH_STRING = /^sha256:[0-9a-f]{64}$/;
const DEPENDENCY_KINDS = new Set(['map', 'asset', 'profile', 'schema']);
const DEPENDENCY_MODES = new Set(['base', 'visual', 'asset', 'effective']);

function validateDependencies(issues: Issue[], value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) return typeIssue(issues, 'dependencies', 'array');
  value.forEach((item: unknown, index) => {
    const path = `dependencies[${index}]`;
    if (!isRecord(item)) return typeIssue(issues, path, 'object');
    if (!isString(item.kind) || !DEPENDENCY_KINDS.has(item.kind)) {
      issues.push({ path: `${path}.kind`, message: 'kind must be map|asset|profile|schema', level: 'error' });
    }
    if (!isString(item.id)) typeIssue(issues, `${path}.id`, 'non-empty string');
    if (typeof item.hash !== 'string' || !HASH_STRING.test(item.hash)) {
      issues.push({ path: `${path}.hash`, message: 'hash must be sha256:<64 lowercase hex>', level: 'error' });
    }
    if (!isString(item.mode) || !DEPENDENCY_MODES.has(item.mode)) {
      issues.push({ path: `${path}.mode`, message: 'mode must be base|visual|asset|effective', level: 'error' });
    }
    if (item.optional !== undefined && typeof item.optional !== 'boolean') {
      typeIssue(issues, `${path}.optional`, 'boolean');
    }
  });
}

function validateAssets(issues: Issue[], value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) return typeIssue(issues, 'assets', 'array');
  value.forEach((item: unknown, index) => {
    const path = `assets[${index}]`;
    if (!isRecord(item)) return typeIssue(issues, path, 'object');
    if (!isString(item.id)) typeIssue(issues, `${path}.id`, 'non-empty string');
    if (item.kind !== undefined && !isString(item.kind)) typeIssue(issues, `${path}.kind`, 'non-empty string');
    if (item.hash !== undefined && (typeof item.hash !== 'string' || !HASH_STRING.test(item.hash))) {
      issues.push({ path: `${path}.hash`, message: 'hash must be sha256:<64 lowercase hex>', level: 'error' });
    }
  });
}

function validateLayerRef(issues: Issue[], path: string, value: unknown): void {
  if (value === null || value === undefined) return;
  if (!isRecord(value)) return typeIssue(issues, path, 'object or null');
  if (value.format !== 'bitboard' && value.format !== 'rle' && value.format !== 'json') {
    issues.push({ path: `${path}.format`, message: 'format must be bitboard|rle|json', level: 'error' });
  }
  if (!isString(value.path)) typeIssue(issues, `${path}.path`, 'non-empty string');
  if (value.chunked !== undefined && typeof value.chunked !== 'boolean') {
    typeIssue(issues, `${path}.chunked`, 'boolean');
  }
  if (value.stride !== undefined && (!isInteger(value.stride) || value.stride < 1)) {
    issues.push({ path: `${path}.stride`, message: 'stride must be a positive integer', level: 'error' });
  }
  if (value.legend !== undefined && !isStringArray(value.legend)) typeIssue(issues, `${path}.legend`, 'string[]');
}

function validateAudit(issues: Issue[], path: string, value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value)) return typeIssue(issues, path, 'audit object');
  if (typeof value.source !== 'string' || !SOURCES.has(value.source)) {
    issues.push({ path: `${path}.source`, message: 'audit.source must be manual|import|vision|ai|hybrid', level: 'error' });
  }
  if (!isFiniteNumber(value.confidence) || value.confidence < 0 || value.confidence > 1) {
    issues.push({ path: `${path}.confidence`, message: 'audit.confidence must be 0..1', level: 'error' });
  }
  if (!isInteger(value.version) || value.version < 1) {
    issues.push({ path: `${path}.version`, message: 'audit.version must be a positive integer', level: 'error' });
  }
  if (value.evidence !== undefined && typeof value.evidence !== 'string') {
    typeIssue(issues, `${path}.evidence`, 'string');
  }
}

function validateRegion(issues: Issue[], path: string, region: unknown, coord: CoordSpec | undefined, seen: Set<string>): void {
  if (!isRecord(region)) return typeIssue(issues, path, 'object');
  if (typeof region.id !== 'string' || !ENTITY_ID.test(region.id)) {
    issues.push({ path: `${path}.id`, message: 'region id must match ^[A-Z][A-Z0-9_]*$', level: 'error' });
  } else if (seen.has(region.id)) {
    issues.push({ path: `${path}.id`, message: `duplicate id ${region.id}`, level: 'error' });
  } else {
    seen.add(region.id);
  }
  if (!isString(region.name)) typeIssue(issues, `${path}.name`, 'non-empty string');
  if (!Array.isArray(region.polygon) || region.polygon.length < 3) {
    issues.push({ path: `${path}.polygon`, message: 'polygon must have at least 3 points', level: 'error' });
  } else if (coord) {
    region.polygon.forEach((point, index) => {
      if (!isPos(point)) typeIssue(issues, `${path}.polygon[${index}]`, '[x,y]');
      else if (!inBounds(coord, point)) {
        issues.push({ path: `${path}.polygon[${index}]`, message: 'point is outside map bounds', level: 'error' });
      }
    });
  }
  if (region.tags !== undefined && !isStringArray(region.tags)) typeIssue(issues, `${path}.tags`, 'string[]');
  validateAudit(issues, `${path}.audit`, region.audit);
}

function validateEntityList(
  issues: Issue[],
  path: string,
  list: unknown,
  coord: CoordSpec | undefined,
  seen: Set<string>,
  key: string,
  prefix?: string,
): void {
  if (list === undefined) return;
  if (!Array.isArray(list)) return typeIssue(issues, path, 'array');
  list.forEach((entity, index) => {
    const at = `${path}[${index}]`;
    if (!isRecord(entity)) return typeIssue(issues, at, 'object');
    if (typeof entity.id !== 'string' || !ENTITY_ID.test(entity.id)) {
      issues.push({ path: `${at}.id`, message: 'entity id must match ^[A-Z][A-Z0-9_]*$', level: 'error' });
    } else if (seen.has(entity.id)) {
      issues.push({ path: `${at}.id`, message: `duplicate id ${entity.id}`, level: 'error' });
    } else {
      seen.add(entity.id);
      if (prefix !== undefined && !entity.id.startsWith(`${prefix}_`)) {
        issues.push({
          path: `${at}.id`,
          message: `strictIds: ${key} id must start with ${prefix}_ (got ${entity.id})`,
          level: 'error',
        });
      }
    }
    if (!isPos(entity.pos)) {
      typeIssue(issues, `${at}.pos`, '[x,y]');
    } else if (coord && !inBounds(coord, entity.pos)) {
      issues.push({ path: `${at}.pos`, message: 'position is outside map bounds', level: 'error' });
    }
    validateAudit(issues, `${at}.audit`, entity.audit);
    validateEntityExtras(issues, key, at, entity);
  });
}

/** Type-specific checks for entity kinds that share the generic list shape. */
function validateEntityExtras(issues: Issue[], key: string, at: string, entity: Rec): void {
  if (key === 'hotspots') {
    if (entity.shape !== undefined) validateHotspotShape(issues, `${at}.shape`, entity.shape);
    if (entity.verbs !== undefined && !isStringArray(entity.verbs)) {
      typeIssue(issues, `${at}.verbs`, 'string[]');
    }
  }
  if (key === 'spawns' && entity.interval !== undefined) {
    if (!isFiniteNumber(entity.interval) || entity.interval <= 0) {
      issues.push({ path: `${at}.interval`, message: 'interval must be a positive number', level: 'error' });
    }
  }
  if (key === 'resources' && entity.amount !== undefined && !isFiniteNumber(entity.amount)) {
    typeIssue(issues, `${at}.amount`, 'number');
  }
  if (key === 'objectives' && entity.hp !== undefined && !isFiniteNumber(entity.hp)) {
    typeIssue(issues, `${at}.hp`, 'number');
  }
  if (key === 'hazards' && entity.kind !== undefined && !isString(entity.kind)) {
    typeIssue(issues, `${at}.kind`, 'non-empty string');
  }
  if (key === 'slots' && entity.build !== undefined && !isStringArray(entity.build)) {
    typeIssue(issues, `${at}.build`, 'string[]');
  }
}

function validateHotspotShape(issues: Issue[], path: string, shape: unknown): void {
  if (!isRecord(shape)) return typeIssue(issues, path, 'object');
  if (shape.type !== 'rect') {
    issues.push({ path, message: 'shape.type must be rect', level: 'error' });
    return;
  }
  for (const key of ['x', 'y', 'w', 'h'] as const) {
    if (!isFiniteNumber(shape[key])) typeIssue(issues, `${path}.${key}`, 'number');
  }
  // The path stays on `shape` (not `shape.w`) so a reader sees one location: a zero-sized rect is invalid as a
  // whole, and `w=0` is merely the reason.
  if (isFiniteNumber(shape.w) && shape.w <= 0) {
    issues.push({ path, message: 'shape.w must be > 0', level: 'error' });
  }
  if (isFiniteNumber(shape.h) && shape.h <= 0) {
    issues.push({ path, message: 'shape.h must be > 0', level: 'error' });
  }
}

function validatePortalLinks(issues: Issue[], list: unknown): void {
  if (!Array.isArray(list)) return;
  list.forEach((portal, index) => {
    const at = `entities.portals[${index}]`;
    if (!isRecord(portal)) return;
    // `req` does not depend on `to`: a portal can be requirement-gated even if the destination is missing, and
    // checking it after the early return hid every malformed requirement on a portal without `to`.
    if (portal.req !== undefined) {
      if (!isRecord(portal.req)) {
        typeIssue(issues, `${at}.req`, 'object');
      } else {
        const req = portal.req;
        for (const key of ['quest', 'save', 'flag'] as const) {
          if (req[key] !== undefined && !isString(req[key])) {
            typeIssue(issues, `${at}.req.${key}`, 'non-empty string');
          }
        }
        if (req.state !== undefined && !QUEST_STATES.has(String(req.state))) {
          typeIssue(issues, `${at}.req.state`, 'not_started|in_progress|done|failed');
        }
        if (req.eq !== undefined && typeof req.eq !== 'boolean') {
          typeIssue(issues, `${at}.req.eq`, 'boolean');
        }
      }
    }
    if (portal.to === undefined) return;
    if (!isRecord(portal.to)) {
      typeIssue(issues, `${at}.to`, 'object');
      return;
    }
    const to = portal.to as Rec;
    if (!isString(to.map_id)) {
      typeIssue(issues, `${at}.to.map_id`, 'non-empty string');
    }
    if (!isString(to.portal_id)) {
      typeIssue(issues, `${at}.to.portal_id`, 'non-empty string');
    }
    if (portal.cost !== undefined && (!isFiniteNumber(portal.cost) || portal.cost < 0)) {
      issues.push({ path: `${at}.cost`, message: 'cost must be a non-negative number', level: 'error' });
    }
    if (portal.one_way !== undefined && typeof portal.one_way !== 'boolean') {
      typeIssue(issues, `${at}.one_way`, 'boolean');
    }
  });
}

function validateLanes(issues: Issue[], list: unknown, coord: CoordSpec | undefined, seen: Set<string>, prefix?: string): void {
  if (list === undefined) return;
  if (!Array.isArray(list)) return typeIssue(issues, 'entities.lanes', 'array');
  list.forEach((lane, index) => {
    const at = `entities.lanes[${index}]`;
    if (!isRecord(lane)) return typeIssue(issues, at, 'object');
    if (typeof lane.id !== 'string' || !ENTITY_ID.test(lane.id)) {
      issues.push({ path: `${at}.id`, message: 'lane id must match ^[A-Z][A-Z0-9_]*$', level: 'error' });
    } else if (seen.has(lane.id)) {
      issues.push({ path: `${at}.id`, message: `duplicate id ${lane.id}`, level: 'error' });
    } else {
      seen.add(lane.id);
      if (prefix !== undefined && !lane.id.startsWith(`${prefix}_`)) {
        issues.push({
          path: `${at}.id`,
          message: `strictIds: lanes id must start with ${prefix}_ (got ${lane.id})`,
          level: 'error',
        });
      }
    }
    validateAudit(issues, `${at}.audit`, lane.audit);
    if (
      lane.direction !== undefined &&
      !['forward', 'backward', 'both'].includes(String(lane.direction))
    ) {
      typeIssue(issues, `${at}.direction`, 'forward|backward|both');
    }
    if (lane.waypoints !== undefined) {
      if (!Array.isArray(lane.waypoints)) typeIssue(issues, `${at}.waypoints`, 'array');
      else if (coord) {
        lane.waypoints.forEach((point: unknown, i: number) => {
          if (!isPos(point)) typeIssue(issues, `${at}.waypoints[${i}]`, '[x,y]');
          else if (!inBounds(coord, point)) {
            issues.push({ path: `${at}.waypoints[${i}]`, message: 'point is outside map bounds', level: 'error' });
          }
        });
      }
    }
  });
}

function validateJumpLink(issues: Issue[], path: string, link: unknown, profile: MapProfile | undefined): void {
  if (!isRecord(link)) return typeIssue(issues, path, 'object');
  if (typeof link.from !== 'string' || !ENTITY_ID.test(link.from)) {
    issues.push({ path: `${path}.from`, message: 'jump link from must be a platform id', level: 'error' });
  }
  if (typeof link.to !== 'string' || !ENTITY_ID.test(link.to)) {
    issues.push({ path: `${path}.to`, message: 'jump link to must be a platform id', level: 'error' });
  }
  if (!isString(link.from)) typeIssue(issues, `${path}.from`, 'non-empty string');
  if (!isString(link.to)) typeIssue(issues, `${path}.to`, 'non-empty string');
  if (link.from === link.to) {
    issues.push({ path, message: 'jump link from and to must differ', level: 'error' });
  }
  if (typeof link.type !== 'string' || !LINK_TYPES.has(link.type)) {
    issues.push({ path: `${path}.type`, message: 'invalid jump link type', level: 'error' });
  }
  for (const key of ['dx', 'dy'] as const) {
    if (!isFiniteNumber(link[key])) typeIssue(issues, `${path}.${key}`, 'number');
  }
  for (const key of ['maxJumpHeight', 'maxJumpDistance', 'duration', 'clearance', 'confidence'] as const) {
    if (link[key] !== undefined && !isFiniteNumber(link[key])) typeIssue(issues, `${path}.${key}`, 'number');
  }
  if (link.requires !== undefined && !isStringArray(link.requires)) typeIssue(issues, `${path}.requires`, 'string[]');
  if (link.one_way !== undefined && typeof link.one_way !== 'boolean') typeIssue(issues, `${path}.one_way`, 'boolean');
  if (isFiniteNumber(link.confidence) && (link.confidence < 0 || link.confidence > 1)) {
    issues.push({ path: `${path}.confidence`, message: 'confidence must be 0..1', level: 'error' });
  }
  validateAudit(issues, `${path}.audit`, link.audit);
  if (profile && profile.perspective !== 'side_view') {
    issues.push({ path, message: 'jump links are only valid for side_view maps', level: 'warning' });
  }
}

function validateEntities(
  issues: Issue[],
  value: Rec,
  coord: CoordSpec | undefined,
  profile: MapProfile | undefined,
  seen: Set<string>,
  options: SchemaOptions,
): void {
  if (!isRecord(value.entities)) {
    typeIssue(issues, 'entities', 'object');
    return;
  }
  const prefixFor = (key: string): string | undefined =>
    options.strictIds === true ? ENTITY_ID_PREFIX[key] : undefined;
  for (const key of ['spawns', 'slots', 'resources', 'objectives', 'pois', 'hotspots', 'hazards', 'portals'] as const) {
    validateEntityList(
      issues,
      `entities.${key}`,
      value.entities[key],
      coord,
      seen,
      key,
      prefixFor(key),
    );
  }
  validateLanes(issues, value.entities.lanes, coord, seen, prefixFor('lanes'));
  validatePortalLinks(issues, value.entities.portals);
  if (value.entities.jump_links !== undefined) {
    if (!Array.isArray(value.entities.jump_links)) {
      typeIssue(issues, 'entities.jump_links', 'array');
    } else {
      value.entities.jump_links.forEach((link: JumpLink, index) => {
        validateJumpLink(issues, `entities.jump_links[${index}]`, link, profile);
      });
    }
  }
  validatePlatforms(issues, value.entities.platforms, coord, seen, prefixFor('platforms'));
  validatePipes(issues, value.entities.pipes, coord, seen, prefixFor('pipes'));
}

function validatePlatforms(
  issues: Issue[],
  list: unknown,
  coord: CoordSpec | undefined,
  seen: Set<string>,
  prefix?: string,
): void {
  if (list === undefined) return;
  if (!Array.isArray(list)) return typeIssue(issues, 'entities.platforms', 'array');
  list.forEach((platform, index) => {
    const at = `entities.platforms[${index}]`;
    if (!isRecord(platform)) return typeIssue(issues, at, 'object');
    if (typeof platform.id !== 'string' || !ENTITY_ID.test(platform.id)) {
      issues.push({ path: `${at}.id`, message: 'platform id must match ^[A-Z][A-Z0-9_]*$', level: 'error' });
    } else if (seen.has(platform.id)) {
      issues.push({ path: `${at}.id`, message: `duplicate id ${platform.id}`, level: 'error' });
    } else {
      seen.add(platform.id);
      if (prefix !== undefined && !platform.id.startsWith(`${prefix}_`)) {
        issues.push({
          path: `${at}.id`,
          message: `strictIds: platforms id must start with ${prefix}_ (got ${platform.id})`,
          level: 'error',
        });
      }
    }
    if (!isPos(platform.pos) || !isIntPos(platform.pos)) {
      typeIssue(issues, `${at}.pos`, '[integer x,y]');
    }
    if (!isIntPos(platform.size) || !platform.size.every((value) => value > 0)) {
      typeIssue(issues, `${at}.size`, '[positive integer w,h]');
    }
    if (isIntPos(platform.pos) && isIntPos(platform.size) && coord) {
      const endX = platform.pos[0] + platform.size[0] - 1;
      const endY = platform.pos[1] + platform.size[1] - 1;
      if (!inBounds(coord, platform.pos) || !inBounds(coord, [endX, endY])) {
        issues.push({ path: at, message: 'platform is outside map bounds', level: 'error' });
      }
    }
    if (platform.one_way !== undefined && typeof platform.one_way !== 'boolean') {
      typeIssue(issues, `${at}.one_way`, 'boolean');
    }
    // Direction on a platform graph comes from the jump links, which are already
    // directed (`from` -> `to`): a two-way connection is stored as two links and
    // a one-way one as a single link. Nothing reads the platform's own flag, so
    // accepting it silently would imply it changes routing.
    if (platform.one_way === true) {
      issues.push({
        path: `${at}.one_way`,
        message:
          'platform.one_way is not read by the platform planner; express one-way ' +
          'passages as a single directed jump_link instead',
        level: 'warning',
      });
    }
    if (platform.kind !== undefined && !isString(platform.kind)) typeIssue(issues, `${at}.kind`, 'string');
    validateAudit(issues, `${at}.audit`, platform.audit);
  });
}

function validatePipes(
  issues: Issue[],
  list: unknown,
  coord: CoordSpec | undefined,
  seen: Set<string>,
  prefix?: string,
): void {
  if (list === undefined) return;
  if (!Array.isArray(list)) return typeIssue(issues, 'entities.pipes', 'array');
  list.forEach((pipe, index) => {
    const at = `entities.pipes[${index}]`;
    if (!isRecord(pipe)) return typeIssue(issues, at, 'object');
    if (typeof pipe.id !== 'string' || !ENTITY_ID.test(pipe.id)) {
      issues.push({ path: `${at}.id`, message: 'pipe id must match ^[A-Z][A-Z0-9_]*$', level: 'error' });
    } else if (seen.has(pipe.id)) {
      issues.push({ path: `${at}.id`, message: `duplicate id ${pipe.id}`, level: 'error' });
    } else {
      seen.add(pipe.id);
      if (prefix !== undefined && !pipe.id.startsWith(`${prefix}_`)) {
        issues.push({
          path: `${at}.id`,
          message: `strictIds: pipes id must start with ${prefix}_ (got ${pipe.id})`,
          level: 'error',
        });
      }
    }
    if (!isIntPos(pipe.pos) || (coord && !inBounds(coord, pipe.pos))) {
      issues.push({ path: `${at}.pos`, message: 'pipe pos must be an integer point inside bounds', level: 'error' });
    }
    if (pipe.size !== undefined) {
      if (!isIntPos(pipe.size) || !pipe.size.every((value) => value > 0)) {
        typeIssue(issues, `${at}.size`, '[positive integer w,h]');
      } else if (isIntPos(pipe.pos) && coord) {
        const endX = pipe.pos[0] + pipe.size[0] - 1;
        const endY = pipe.pos[1] + pipe.size[1] - 1;
        if (!inBounds(coord, [endX, endY])) {
          issues.push({ path: at, message: 'pipe is outside map bounds', level: 'error' });
        }
      }
    }
    if (pipe.direction !== undefined && !['up', 'down', 'left', 'right'].includes(String(pipe.direction))) {
      typeIssue(issues, `${at}.direction`, 'up|down|left|right');
    }
    if (pipe.target !== undefined && !isString(pipe.target)) typeIssue(issues, `${at}.target`, 'string');
    validateAudit(issues, `${at}.audit`, pipe.audit);
  });
}

/** `derived.distances`: a square, symmetric-agnostic matrix of finite non-negative numbers or `null`. */
function validateDistances(issues: Issue[], path: string, value: unknown): void {
  if (!isRecord(value)) return typeIssue(issues, path, 'object');
  const nodes = value.nodes;
  const matrix = value.matrix;
  // An empty matrix is legitimate: a map with fewer than two route nodes has no pair to measure.
  if (!isStringArray(nodes)) {
    return typeIssue(issues, `${path}.nodes`, 'string[]');
  }
  if (new Set(nodes).size !== nodes.length) {
    issues.push({ path, message: 'nodes must be unique', level: 'error' });
  }
  if (!Array.isArray(matrix) || matrix.length !== nodes.length) {
    issues.push({ path, message: 'matrix must be square with one row per node', level: 'error' });
    return;
  }
  for (const row of matrix) {
    if (!Array.isArray(row) || row.length !== nodes.length) {
      issues.push({ path, message: 'matrix must be square with one row per node', level: 'error' });
      return;
    }
    for (const cell of row) {
      if (cell === null) continue;
      if (!isFiniteNumber(cell) || cell < 0) {
        issues.push({
          path,
          message: 'matrix cells must be finite non-negative numbers or null',
          level: 'error',
        });
        return;
      }
    }
  }
}

function validateDerived(issues: Issue[], derived: unknown, coord: CoordSpec | undefined, seen: Set<string>): void {
  if (derived === undefined) return;
  if (!isRecord(derived)) return typeIssue(issues, 'derived', 'object');
  if (derived.distances !== undefined) {
    validateDistances(issues, 'derived.distances', derived.distances);
  }
  if (derived.region_adjacency !== undefined) {
    if (!Array.isArray(derived.region_adjacency)) {
      typeIssue(issues, 'derived.region_adjacency', 'array');
    } else {
      derived.region_adjacency.forEach((entry, index) => {
        const at = `derived.region_adjacency[${index}]`;
        if (!isRecord(entry)) return typeIssue(issues, at, 'object');
        if (!isString(entry.a)) typeIssue(issues, `${at}.a`, 'non-empty string');
        if (!isString(entry.b)) typeIssue(issues, `${at}.b`, 'non-empty string');
        if (entry.chokes !== undefined && !isStringArray(entry.chokes)) {
          typeIssue(issues, `${at}.chokes`, 'string[]');
        }
      });
    }
  }
  if (derived.chokes !== undefined) {
    if (!Array.isArray(derived.chokes)) {
      typeIssue(issues, 'derived.chokes', 'array');
    } else {
      derived.chokes.forEach((choke, index) => {
        const at = `derived.chokes[${index}]`;
        if (!isRecord(choke)) return typeIssue(issues, at, 'object');
        if (typeof choke.id !== 'string' || !ENTITY_ID.test(choke.id)) {
          issues.push({ path: `${at}.id`, message: 'choke id must match ^[A-Z][A-Z0-9_]*$', level: 'error' });
        } else if (seen.has(choke.id)) {
          issues.push({ path: `${at}.id`, message: `duplicate id ${choke.id}`, level: 'error' });
        } else {
          seen.add(choke.id);
        }
        if (!isPos(choke.pos)) typeIssue(issues, `${at}.pos`, '[x,y]');
        else if (coord && !inBounds(coord, choke.pos)) {
          issues.push({ path: `${at}.pos`, message: 'position is outside map bounds', level: 'error' });
        }
        validateAudit(issues, `${at}.audit`, choke.audit);
      });
    }
  }
  if (derived.routes !== undefined) {
    if (!Array.isArray(derived.routes)) {
      typeIssue(issues, 'derived.routes', 'array');
    } else {
      derived.routes.forEach((route, index) => {
        const at = `derived.routes[${index}]`;
        if (!isRecord(route)) return typeIssue(issues, at, 'object');
        if (typeof route.id !== 'string' || !ROUTE_ID.test(route.id)) {
          issues.push({ path: `${at}.id`, message: 'route id must match ^[A-Z][A-Z0-9_.]*$', level: 'error' });
        } else if (seen.has(route.id)) {
          issues.push({ path: `${at}.id`, message: `duplicate id ${route.id}`, level: 'error' });
        } else {
          seen.add(route.id);
        }
        if (!isString(route.from) || !isString(route.to)) typeIssue(issues, at, 'from/to strings');
        validateAudit(issues, `${at}.audit`, route.audit);
      });
    }
  }
}

export function validateSchema(value: unknown, options: SchemaOptions = {}): Issue[] {
  const issues: Issue[] = [];
  if (!isRecord(value)) {
    issues.push({ path: '$', message: 'BASE must be an object', level: 'error' });
    return issues;
  }
  if (value.schema !== SCHEMA_ID) {
    issues.push({ path: 'schema', message: `schema must be ${SCHEMA_ID}`, level: 'error' });
    return issues;
  }
  if (typeof value.id !== 'string' || !MAP_ID.test(value.id)) {
    issues.push({
      path: 'id',
      message: 'id must match ^(?:[a-z0-9]|_[a-z])[a-z0-9_]*$',
      level: 'error',
    });
  }
  if (typeof value.game !== 'string' || !GAME_ID.test(value.game)) {
    issues.push({
      path: 'game',
      message: 'game must be a stable id matching ^[a-z0-9][a-z0-9_.-]*$',
      level: 'error',
    });
  }
  if (!isString(value.name)) typeIssue(issues, 'name', 'non-empty string');
  if (!isInteger(value.version) || value.version < 1) {
    issues.push({ path: 'version', message: 'version must be a positive integer', level: 'error' });
  }
  if (typeof value.hash !== 'string') typeIssue(issues, 'hash', 'string');

  const ext = isRecord(value.ext) ? value.ext : undefined;
  const metaRecord = isRecord(value.meta) ? value.meta : undefined;
  const metaSource = metaRecord && typeof metaRecord.source === 'string' ? metaRecord.source : undefined;
  const isVisual =
    ext?.visual !== undefined ||
    ext?.vision !== undefined ||
    metaSource === 'vision' ||
    metaSource === 'hybrid';

  const profile = isRecord(value.profile) ? (value.profile as unknown as MapProfile) : undefined;
  if (!profile) typeIssue(issues, 'profile', 'object');
  else issues.push(...validateProfile(profile));

  const coord = isRecord(value.coord) ? (value.coord as unknown as CoordSpec) : undefined;
  if (!coord) {
    typeIssue(issues, 'coord', 'object');
  } else {
    if (typeof coord.type !== 'string' || !COORD_TYPES.has(coord.type)) {
      issues.push({ path: 'coord.type', message: 'invalid coord type', level: 'error' });
    }
    if (!isString(coord.unit)) typeIssue(issues, 'coord.unit', 'non-empty string');
    if (!isPos(coord.size) || !coord.size.every((n) => Number.isInteger(n) && n > 0)) {
      issues.push({ path: 'coord.size', message: 'coord.size must be two positive integers', level: 'error' });
    }
    if (!isPos(coord.origin)) typeIssue(issues, 'coord.origin', '[x,y]');
    const requiresCalibration =
      typeof coord.type === 'string' && METRIC_COORD_TYPES.has(coord.type);
    if (requiresCalibration && coord.calibration === undefined) {
      issues.push({
        path: 'coord.calibration',
        message: 'coord.calibration is required for 2D maps',
        level: 'error',
      });
    }
    if (coord.screen !== undefined) {
      if (!isIntPos(coord.screen) || !coord.screen.every((n) => n > 0)) {
        issues.push({
          path: 'coord.screen',
          message: 'coord.screen must be two positive integers',
          level: 'error',
        });
      }
    }
    if (coord.calibration !== undefined) {
      const errors = validateCalibration(coord.calibration);
      errors.forEach((message) => issues.push({ path: 'coord.calibration', message, level: 'error' }));
      const calibration = isRecord(coord.calibration)
        ? (coord.calibration as unknown as Calibration)
        : undefined;
      const metric =
        calibration?.type === 'affine2d' || calibration?.type === 'homography3x3';
      if (metric && coord.screen === undefined) {
        issues.push({
          path: 'coord.screen',
          message: 'metric calibration requires coord.screen',
          level: 'error',
        });
      }
      if (isVisual && !metric) {
        issues.push({
          path: 'coord.calibration',
          message: 'visual maps require affine2d or homography3x3 calibration',
          level: 'error',
        });
      }
    } else if (isVisual) {
      issues.push({
        path: 'coord.calibration',
        message: 'visual maps require affine2d or homography3x3 calibration',
        level: 'error',
      });
    }
    if (profile && isString(profile.canonical) && typeof coord.type === 'string') {
      const isoGridException = profile.perspective === 'isometric' && coord.type === 'grid2d';
      if (profile.canonical !== coord.type && !isoGridException) {
        issues.push({
          path: 'profile.canonical',
          message: `profile.canonical (${profile.canonical}) must equal coord.type (${coord.type})`,
          level: 'error',
        });
      }
    }
  }

  if (!isRecord(value.chunk)) {
    typeIssue(issues, 'chunk', 'object');
  } else {
    const chunk = value.chunk;
    if (!isIntPos(chunk.size) || chunk.size[0] !== CHUNK_SIZE || chunk.size[1] !== CHUNK_SIZE) {
      issues.push({
        path: 'chunk.size',
        message: `chunk.size must be [${CHUNK_SIZE}, ${CHUNK_SIZE}]`,
        level: 'error',
      });
    }
    if (!isIntPos(chunk.count) || !chunk.count.every((n) => n > 0)) {
      issues.push({ path: 'chunk.count', message: 'chunk.count must be two positive integers', level: 'error' });
    }
    if (coord && isPos(coord.size) && isIntPos(chunk.size) && isIntPos(chunk.count)) {
      const chunkSize = chunk.size;
      const count = chunk.count;
      const expected: [number, number] = [
        Math.ceil(coord.size[0] / chunkSize[0]),
        Math.ceil(coord.size[1] / chunkSize[1]),
      ];
      if (count[0] !== expected[0] || count[1] !== expected[1]) {
        issues.push({
          path: 'chunk.count',
          message: `chunk.count must be [${expected[0]}, ${expected[1]}]`,
          level: 'error',
        });
      }
    }
  }

  const seen = new Set<string>();
  if (!isRecord(value.layers)) {
    typeIssue(issues, 'layers', 'object');
  } else {
    for (const key of ['walkable', 'solid', 'terrain', 'liquids', 'one_way', 'ladders', 'lane'] as const) {
      validateLayerRef(issues, `layers.${key}`, value.layers[key]);
    }
    // `one_way` still has no consumer: the grid planners read `walkable` only.
    // Declaring it is accepted, but the map must not pretend the layer affects
    // routing — a silent no-op would make an author believe one-way tiles were
    // being respected. `ladders` is implemented (see the store's ladder layer),
    // so it is not reported here.
    if (value.layers.one_way !== undefined && value.layers.one_way !== null) {
      issues.push({
        path: 'layers.one_way',
        message:
          'one_way layer is not read by any planner yet: grid A*/JPS/HPA use walkable only, ' +
          'so this layer will not affect routes',
        level: 'warning',
      });
    }
    if (isRecord(value.layers.walkable) && value.layers.walkable.format !== 'bitboard') {
      issues.push({ path: 'layers.walkable.format', message: 'walkable format must be bitboard', level: 'error' });
    }
    if (isRecord(value.layers.solid) && value.layers.solid.format !== 'bitboard') {
      issues.push({ path: 'layers.solid.format', message: 'solid format must be bitboard', level: 'error' });
    }
    if (isRecord(value.layers.terrain) && value.layers.terrain.format !== 'rle') {
      issues.push({ path: 'layers.terrain.format', message: 'terrain format must be rle', level: 'error' });
    }
    for (const key of ['walkable', 'solid'] as const) {
      const ref = value.layers[key];
      if (!isRecord(ref)) continue;
      if (ref.chunked !== true) {
        issues.push({ path: `layers.${key}.chunked`, message: 'chunked must be true', level: 'error' });
      }
      if (ref.path !== 'chunks') {
        issues.push({ path: `layers.${key}.path`, message: 'path must be "chunks"', level: 'error' });
      }
      if (ref.stride !== bitboardStride(CHUNK_SIZE)) {
        issues.push({
          path: `layers.${key}.stride`,
          message: `stride must be ${bitboardStride(CHUNK_SIZE)} for 64x64 chunks`,
          level: 'error',
        });
      }
    }
    if (isRecord(value.layers.terrain)) {
      if (value.layers.terrain.chunked !== true) {
        issues.push({ path: 'layers.terrain.chunked', message: 'chunked must be true', level: 'error' });
      }
      if (value.layers.terrain.path !== 'chunks') {
        issues.push({ path: 'layers.terrain.path', message: 'path must be "chunks"', level: 'error' });
      }
    }
    if (value.layers.regions !== undefined) {
      if (!Array.isArray(value.layers.regions)) {
        typeIssue(issues, 'layers.regions', 'array');
      } else {
        value.layers.regions.forEach((region: unknown, index) => {
          validateRegion(issues, `layers.regions[${index}]`, region, coord, seen);
        });
      }
    }
  }

  validateDependencies(issues, value.dependencies);
  validateAssets(issues, value.assets);

  validateEntities(issues, value, coord, profile, seen, options);
  validateDerived(issues, value.derived, coord, seen);

  if (value.ext !== undefined && !isRecord(value.ext)) {
    typeIssue(issues, 'ext', 'object');
  }

  if (!isRecord(value.rules)) {
    typeIssue(issues, 'rules', 'object');
  } else {
    const rules = value.rules;
    if (typeof rules.movement !== 'string' || !MOVEMENTS.has(rules.movement)) {
      issues.push({ path: 'rules.movement', message: 'invalid rules.movement', level: 'error' });
    }
    if (typeof rules.corner_cutting !== 'boolean') typeIssue(issues, 'rules.corner_cutting', 'boolean');
    if (typeof rules.gravity !== 'boolean') typeIssue(issues, 'rules.gravity', 'boolean');
    if (typeof rules.fog !== 'boolean') typeIssue(issues, 'rules.fog', 'boolean');
    if (!isInteger(rules.team_size) || rules.team_size < 1) {
      issues.push({ path: 'rules.team_size', message: 'team_size must be a positive integer', level: 'error' });
    }
    if (!isInteger(rules.build_grid) || rules.build_grid < 1) {
      issues.push({ path: 'rules.build_grid', message: 'build_grid must be a positive integer', level: 'error' });
    }
    if (rules.abilities !== undefined && !isStringArray(rules.abilities)) typeIssue(issues, 'rules.abilities', 'string[]');
    if (profile && typeof rules.movement === 'string' && rules.movement !== profile.movement) {
      issues.push({ path: 'rules.movement', message: 'rules.movement must match profile.movement', level: 'error' });
    }
    if (profile && typeof rules.gravity === 'boolean' && rules.gravity !== profile.gravity) {
      issues.push({ path: 'rules.gravity', message: 'rules.gravity must match profile.gravity', level: 'error' });
    }
    if (profile && rules.interaction !== undefined && rules.interaction !== profile.interaction) {
      issues.push({
        path: 'rules.interaction',
        message: 'rules.interaction must match profile.interaction',
        level: 'error',
      });
    }
    if (profile && isStringArray(rules.abilities) && Array.isArray(profile.abilities)) {
      if ([...rules.abilities].sort().join(',') !== [...profile.abilities].sort().join(',')) {
        issues.push({ path: 'rules.abilities', message: 'rules.abilities must match profile.abilities', level: 'error' });
      }
    }
  }

  if (!isRecord(value.meta)) {
    typeIssue(issues, 'meta', 'object');
  } else {
    const meta = value.meta;
    if (typeof meta.status !== 'string' || !STATUSES.has(meta.status)) {
      issues.push({ path: 'meta.status', message: 'status must be draft|completed', level: 'error' });
    }
    if (typeof meta.source !== 'string' || !SOURCES.has(meta.source)) {
      issues.push({ path: 'meta.source', message: 'source must be manual|import|vision|ai|hybrid', level: 'error' });
    }
    if (!isFiniteNumber(meta.confidence) || meta.confidence < 0 || meta.confidence > 1) {
      issues.push({ path: 'meta.confidence', message: 'confidence must be 0..1', level: 'error' });
    }
    if (
      meta.hash_profile !== undefined &&
      meta.hash_profile !== 'dsh-map/hash/1' &&
      meta.hash_profile !== 'dsh-map/hash/2' &&
      meta.hash_profile !== 'dsh-map/hash/3'
    ) {
      issues.push({
        path: 'meta.hash_profile',
        message: 'hash_profile must be dsh-map/hash/1, dsh-map/hash/2 or dsh-map/hash/3',
        level: 'error',
      });
    }
    // The authorisation channel is a closed set on purpose: a free-form string here would let any caller
    // claim any channel, which is the problem the field exists to prevent.
    if (
      meta.freeze_authorization !== undefined &&
      meta.freeze_authorization !== null &&
      meta.freeze_authorization !== 'human-settings' &&
      meta.freeze_authorization !== 'cli-explicit' &&
      meta.freeze_authorization !== 'cli-pipeline' &&
      meta.freeze_authorization !== 'library'
    ) {
      issues.push({
        path: 'meta.freeze_authorization',
        message: 'freeze_authorization must be human-settings|cli-explicit|cli-pipeline|library|null',
        level: 'error',
      });
    }
    if (
      meta.visual_hash !== undefined &&
      meta.visual_hash !== null &&
      typeof meta.visual_hash !== 'string'
    ) {
      typeIssue(issues, 'meta.visual_hash', 'string or null');
    }
    // A hash, not an enumerated set, so only the type is constrained.
    if (
      meta.parent_version !== undefined &&
      meta.parent_version !== null &&
      typeof meta.parent_version !== 'string'
    ) {
      typeIssue(issues, 'meta.parent_version', 'string or null');
    }
    if (meta.author !== undefined && !isString(meta.author)) {
      typeIssue(issues, 'meta.author', 'non-empty string');
    }
    if (meta.status === 'completed') {
      if (meta.freeze_hash !== undefined && meta.freeze_hash !== null && typeof meta.freeze_hash !== 'string') {
        typeIssue(issues, 'meta.freeze_hash', 'string or null');
      }
    }
  }

  return issues;
}

export function validateWalkableLayer(base: BaseMap, walkable: Uint8Array): Issue[] {
  const issues: Issue[] = [];
  const [width, height] = base.coord.size;
  if (walkable.length !== width * height) {
    issues.push({
      path: 'walkable',
      message: `walkable length ${walkable.length} does not match ${width}x${height}`,
      level: 'error',
    });
    return issues;
  }
  for (let i = 0; i < walkable.length; i++) {
    if (walkable[i] !== 0 && walkable[i] !== 1) {
      issues.push({ path: `walkable[${i}]`, message: 'walkable values must be 0 or 1', level: 'error' });
      break;
    }
  }
  if (base.layers.walkable) {
    const expectedStride = bitboardStride(base.chunk.size[0]);
    if (base.layers.walkable.stride !== expectedStride) {
      issues.push({ path: 'layers.walkable.stride', message: `stride must be ${expectedStride}`, level: 'error' });
    }
  }
  return issues;
}

export function validateSolidLayer(base: BaseMap, solid: Uint8Array): Issue[] {
  const issues: Issue[] = [];
  const [width, height] = base.coord.size;
  if (solid.length !== width * height) {
    issues.push({
      path: 'solid',
      message: `solid length ${solid.length} does not match ${width}x${height}`,
      level: 'error',
    });
    return issues;
  }
  for (let i = 0; i < solid.length; i++) {
    if (solid[i] !== 0 && solid[i] !== 1) {
      issues.push({ path: `solid[${i}]`, message: 'solid values must be 0 or 1', level: 'error' });
      break;
    }
  }
  if (base.layers.solid) {
    const expectedStride = bitboardStride(base.chunk.size[0]);
    if (base.layers.solid.stride !== expectedStride) {
      issues.push({ path: 'layers.solid.stride', message: `stride must be ${expectedStride}`, level: 'error' });
    }
  }
  return issues;
}
