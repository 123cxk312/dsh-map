import type { JumpLink, Platform, Pos } from '../map/types.ts';
import { MapIndex, type PointRef, type ResolvedPoint } from '../query/index.ts';

export interface PlatformRouteOptions {
  maxLandmarks?: number;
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
  for (const link of index.map.base.entities.jump_links ?? []) {
    const list = edges.get(link.from);
    if (!list) continue;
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
    return {
      found: false,
      from,
      to,
      platforms: [],
      links: [],
      cost: Number.POSITIVE_INFINITY,
      jumps: 0,
      text: `NO_PATH ${from.label} -> ${to.label}`,
      reason: 'NO_PATH',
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
  };
}
