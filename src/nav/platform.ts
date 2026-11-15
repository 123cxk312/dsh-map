import type { JumpLink, Platform, Pos } from '../map/types.ts';
import { MapIndex, type PointRef, type ResolvedPoint } from '../query/index.ts';

export interface PlatformRouteOptions {
  maxLandmarks?: number;
  /**
   * Abilities the character has. Defaults to the map's `rules.abilities`.
   *
   * A `requires` entry the character cannot satisfy makes the link impossible,
   * not merely expensive — there is no point returning a route that no one can
   * play.
   */
  abilities?: readonly string[];
}

/** Why a jump link cannot be used. */
export type LinkRejection =
  | 'MISSING_ABILITY'
  | 'EXCEEDS_JUMP_HEIGHT'
  | 'EXCEEDS_JUMP_DISTANCE';

export interface RejectedLink {
  readonly from: string;
  readonly to: string;
  readonly reason: LinkRejection;
  /** The value that failed, for a report the caller can act on. */
  readonly detail: string;
}

/**
 * A compact rejection summary.
 *
 * A successful route only needs to say that some links were skipped and why; the
 * full list can be hundreds of entries on a map with 274 links, and it travels in
 * the tool answer where every byte is billed. A failed search keeps the full list,
 * because there the individual links are the explanation.
 */
export interface RejectedSummary {
  readonly count: number;
  readonly reasons: readonly LinkRejection[];
}

export interface PlatformRouteResult {
  found: boolean;
  from: ResolvedPoint;
  to: ResolvedPoint;
  platforms: string[];
  links: JumpLink[];
  cost: number;
  jumps: number;
  text: string;
  reason?: string;
  /** Full list on failure: the individual links are the explanation. */
  rejected?: readonly RejectedLink[];
  /** Compact count on success, so a 274-link map does not bloat the answer. */
  rejectedSummary?: RejectedSummary;
}

interface Edge {
  to: string;
  link: JumpLink;
  cost: number;
}

function contains(platform: Platform, pos: Pos): boolean {
  return (
    pos[0] >= platform.pos[0] &&
    pos[0] < platform.pos[0] + platform.size[0] &&
    (pos[1] === platform.pos[1] - 1 || pos[1] === platform.pos[1])
  );
}

function findPlatform(platforms: Platform[], pos: Pos): Platform | undefined {
  return platforms
    .filter((platform) => contains(platform, pos))
    .sort((a, b) => Math.abs(a.pos[1] - (pos[1] + 1)) - Math.abs(b.pos[1] - (pos[1] + 1)))[0];
}

function linkCost(link: JumpLink): number {
  const jump = link.type === 'drop' ? 0.8 : 1;
  return jump + Math.max(0, link.dx) * 0.2 + Math.max(0, link.dy) * 0.2;
}

/**
 * Which abilities the character has, or `undefined` when the map never said.
 *
 * Three sources in order of authority: an explicit caller override, what the map
 * declares in `rules`, then the profile default that every map carries. The
 * distinction that matters is *undeclared* versus *declared empty*:
 *
 * - `undefined` (a legacy map with no profile abilities) means "the map never
 *   stated a capability set", so `requires` cannot be judged and links are left
 *   alone.
 * - `[]` means "this character can do nothing", so every `requires` link really
 *   is impossible and is rejected.
 *
 * Falling through to `[]` for the undeclared case — which is what a bare
 * `?? []` did — turned every `requires: ["jump"]` link on such a map into an
 * impossible jump, and the map lost its entire route.
 */
function resolveAbilities(
  base: MapIndex['map']['base'],
  override: readonly string[] | undefined,
): readonly string[] | undefined {
  if (override !== undefined) return override;
  if (base.rules.abilities !== undefined) return base.rules.abilities;
  return base.profile.abilities;
}

/**
 * Can this link be taken at all?
 *
 * Fail-closed on purpose: a link the character provably cannot use is removed
 * rather than given a higher cost, because a route through it is a route no one
 * can play. Only the three constraints that are fully recorded are checked:
 *
 * - `requires` against the character's abilities (skipped when the map never
 *   declared them),
 * - recorded `dy` against a recorded `maxJumpHeight`,
 * - recorded `dx` against a recorded `maxJumpDistance`.
 *
 * `clearance` is *not* judged: it records headroom at the take-off point, but
 * there is no reliable way to decide from a single number whether a particular
 * arc clears the geometry, and guessing would reject valid jumps. It stays
 * recorded for the visual layer.
 *
 * @param link - the candidate jump.
 * @param abilities - what the character can do, or `undefined` when undeclared.
 * @returns ok, or the reason the link is impossible.
 */
export function linkUsability(
  link: JumpLink,
  abilities: readonly string[] | undefined,
): { ok: true } | { ok: false; reason: LinkRejection; detail: string } {
  if (abilities !== undefined) {
    for (const required of link.requires ?? []) {
      if (!abilities.includes(required)) {
        return {
          ok: false,
          reason: 'MISSING_ABILITY',
          detail: `requires ${required}`,
        };
      }
    }
  }
  if (link.maxJumpHeight !== undefined && link.dy > link.maxJumpHeight) {
    return {
      ok: false,
      reason: 'EXCEEDS_JUMP_HEIGHT',
      detail: `dy ${link.dy} > maxJumpHeight ${link.maxJumpHeight}`,
    };
  }
  if (link.maxJumpDistance !== undefined && Math.abs(link.dx) > link.maxJumpDistance) {
    return {
      ok: false,
      reason: 'EXCEEDS_JUMP_DISTANCE',
      detail: `|dx| ${Math.abs(link.dx)} > maxJumpDistance ${link.maxJumpDistance}`,
    };
  }
  return { ok: true };
}

export function computePlatformRoute(
  index: MapIndex,
  fromRef: PointRef,
  toRef: PointRef,
  options: PlatformRouteOptions = {},
): PlatformRouteResult {
  const from = index.resolve(fromRef);
  const to = index.resolve(toRef);
  const platforms = index.map.base.entities.platforms ?? [];
  if (platforms.length === 0) {
    return {
      found: false,
      from,
      to,
      platforms: [],
      links: [],
      cost: Number.POSITIVE_INFINITY,
      jumps: 0,
      text: `NO_PLATFORMS ${from.label} -> ${to.label}`,
      reason: 'NO_PLATFORMS',
    };
  }
  const startPlatform = findPlatform(platforms, from.pos);
  const goalPlatform = findPlatform(platforms, to.pos);
  if (!startPlatform || !goalPlatform) {
    return {
      found: false,
      from,
      to,
      platforms: [],
      links: [],
      cost: Number.POSITIVE_INFINITY,
      jumps: 0,
      text: `NO_PLATFORM ${from.label} -> ${to.label}`,
      reason: 'NO_PLATFORM',
    };
  }
  if (startPlatform.id === goalPlatform.id) {
    const cost = Math.abs(from.pos[0] - to.pos[0]) * 0.2;
    return {
      found: true,
      from,
      to,
      platforms: [startPlatform.id],
      links: [],
      cost,
      jumps: 0,
      text: `R ${from.label} -> ${to.label} | ${cost.toFixed(1)}t | walk`,
    };
  }

  const edges = new Map<string, Edge[]>();
  for (const platform of platforms) edges.set(platform.id, []);
  const abilities = resolveAbilities(index.map.base, options.abilities);
  const rejected: RejectedLink[] = [];
  for (const link of index.map.base.entities.jump_links ?? []) {
    const list = edges.get(link.from);
    if (!list) continue;
    const usability = linkUsability(link, abilities);
    if (!usability.ok) {
      rejected.push({
        from: link.from,
        to: link.to,
        reason: usability.reason,
        detail: usability.detail,
      });
      continue;
    }
    list.push({ to: link.to, link, cost: linkCost(link) });
  }

  const gScore = new Map<string, number>();
  const cameFrom = new Map<string, { previous: string; link: JumpLink }>();
  const open = new Set<string>([startPlatform.id]);
  gScore.set(startPlatform.id, 0);

  while (open.size > 0) {
    let current: string | undefined;
    let currentScore = Number.POSITIVE_INFINITY;
    for (const candidate of open) {
      const score = gScore.get(candidate) ?? Number.POSITIVE_INFINITY;
      if (score < currentScore) {
        current = candidate;
        currentScore = score;
      }
    }
    if (current === undefined) break;
    if (current === goalPlatform.id) break;
    open.delete(current);
    for (const edge of edges.get(current) ?? []) {
      const tentative = currentScore + edge.cost;
      if (tentative + 1e-9 >= (gScore.get(edge.to) ?? Number.POSITIVE_INFINITY)) continue;
      gScore.set(edge.to, tentative);
      cameFrom.set(edge.to, { previous: current, link: edge.link });
      open.add(edge.to);
    }
  }

  if (!gScore.has(goalPlatform.id)) {
    // Report why links were dropped: "no path" over a graph whose edges were
    // filtered is actionable only if the reasons travel with it.
    const summary =
      rejected.length === 0
        ? ''
        : ` | rejected ${rejected.length}: ${[...new Set(rejected.map((item) => item.reason))].join(',')}`;
    return {
      found: false,
      from,
      to,
      platforms: [],
      links: [],
      cost: Number.POSITIVE_INFINITY,
      jumps: 0,
      text: `NO_PATH ${from.label} -> ${to.label}${summary}`,
      reason: 'NO_PATH',
      rejected,
    };
  }

  const platformPath: string[] = [];
  const links: JumpLink[] = [];
  let cursor = goalPlatform.id;
  while (cursor !== startPlatform.id) {
    platformPath.push(cursor);
    const step = cameFrom.get(cursor);
    if (!step) break;
    links.push(step.link);
    cursor = step.previous;
  }
  platformPath.push(startPlatform.id);
  platformPath.reverse();
  links.reverse();

  const max = Math.max(1, options.maxLandmarks ?? 6);
  const via = platformPath.length <= max ? platformPath.join(',') : [...platformPath.slice(0, max - 1), '...'].join(',');
  const cost = gScore.get(goalPlatform.id)!;
  return {
    found: true,
    from,
    to,
    platforms: platformPath,
    links,
    cost,
    jumps: links.length,
    text: `R ${from.label} -> ${to.label} via ${via} | ${cost.toFixed(1)}t | ${links.length} jumps`,
    ...(rejected.length === 0
      ? {}
      : {
          rejectedSummary: {
            count: rejected.length,
            reasons: [...new Set(rejected.map((item) => item.reason))],
          },
        }),
  };
}
