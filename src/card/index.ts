import type { DynFactView } from '../map/dyn-facts.ts';
import type { LoadedMap, Pos, Region } from '../map/types.ts';
import { MapIndex, MapQueryError, type PointRef } from '../query/index.ts';
import { createViewProjection, resolveViewId } from '../view/project.ts';
import type { RenderViewId } from '../view/types.ts';

export interface CardDynView {
  rev: number;
  dyn_hash?: string;
  facts: readonly DynFactView[];
}

export interface CardOptions {
  scope?: 'brief' | 'full' | 'region';
  focus?: PointRef;
  regionId?: string;
  maxPerSection?: number;
  dyn?: CardDynView;
  /** Override the inferred render view for the VIEW metadata line. */
  view?: RenderViewId;
}

function pointInPolygon(point: Pos, polygon: Pos[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    const intersects =
      yi > point[1] !== yj > point[1] &&
      point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function distance(a: Pos, b: Pos): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/**
 * Render one `requires` entry so a reader can tell why a hotspot is closed.
 *
 * The card used to print only the number of requirements (`req=2`), which says a condition exists but not what
 * it is. Scalars print verbatim, objects print as `key=value` pairs joined by `,`, and anything else falls back
 * to JSON so an exotic shape still shows up instead of disappearing.
 */
function formatRequirement(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(formatRequirement).join(',')}]`;
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, inner]) => `${key}=${formatRequirement(inner)}`)
      .join(',');
  }
  return JSON.stringify(value) ?? String(value);
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function sectionLines<T extends { pos: Pos }>(
  items: T[],
  max: number,
  focus: Pos | undefined,
  render: (item: T) => string,
): { lines: string[]; truncated: number } {
  const sorted =
    focus === undefined
      ? [...items]
      : [...items].sort((a, b) => distance(focus, a.pos) - distance(focus, b.pos));
  return {
    lines: sorted.slice(0, max).map(render),
    truncated: Math.max(0, sorted.length - max),
  };
}

export function renderCard(map: LoadedMap, options: CardOptions = {}): string {
  const base = map.base;
  const viewProfile = createViewProjection(base, {
    view: options.view ?? resolveViewId(base),
  }).profile;
  const index = new MapIndex(map, options.dyn === undefined ? {} : { dyn: options.dyn.facts });
  const scope = options.scope ?? 'brief';
  const max = Math.max(1, options.maxPerSection ?? (scope === 'brief' ? 3 : 20));
  const focus = options.focus === undefined ? undefined : index.resolve(options.focus).pos;
  const focusLabel = options.focus === undefined ? undefined : index.resolve(options.focus).label;

  let region: Region | undefined;
  if (scope === 'region') {
    region =
      (options.regionId === undefined
        ? base.layers.regions?.[0]
        : base.layers.regions?.find((item) => item.id === options.regionId)) ?? undefined;
    if (!region) {
      throw new MapQueryError(
        'UNKNOWN_REGION',
        options.regionId === undefined ? 'map has no regions' : `unknown region: ${options.regionId}`,
      );
    }
  }

  const inRegion = (pos: Pos): boolean =>
    region === undefined || pointInPolygon(pos, region.polygon);
  const filter = <T extends { pos: Pos }>(items: T[]): T[] => items.filter((item) => inRegion(item.pos));

  const spawns = sectionLines(filter(base.entities.spawns ?? []), max, focus, (spawn) => {
    const extra = [
      spawn.lane === undefined ? '' : `lane=${spawn.lane}`,
      spawn.interval === undefined ? '' : `every=${spawn.interval}s`,
    ]
      .filter(Boolean)
      .join(' ');
    return `${spawn.id} (${spawn.pos[0]},${spawn.pos[1]})${extra ? ` ${extra}` : ''}`;
  });
  const platforms = sectionLines(filter(base.entities.platforms ?? []), max, focus, (platform) => {
    const kind = platform.kind === undefined ? '' : ` ${platform.kind}`;
    return `${platform.id} (${platform.pos[0]},${platform.pos[1]}) w=${platform.size[0]}${kind}`;
  });
  const pipes = sectionLines(filter(base.entities.pipes ?? []), max, focus, (pipe) => {
    const size = pipe.size === undefined ? '' : ` ${pipe.size[0]}x${pipe.size[1]}`;
    const direction = pipe.direction === undefined ? '' : ` ${pipe.direction}`;
    return `${pipe.id} (${pipe.pos[0]},${pipe.pos[1]})${size}${direction}`;
  });
  const slots = sectionLines(filter(base.entities.slots ?? []), max, focus, (slot) => {
    const build = slot.build?.length ? ` build=${slot.build.join(',')}` : '';
    return `${slot.id} (${slot.pos[0]},${slot.pos[1]})${build}`;
  });
  const resources = sectionLines(filter(base.entities.resources ?? []), max, focus, (resource) => {
    const amount = resource.amount === undefined ? '' : ` x${resource.amount}`;
    return `${resource.id} (${resource.pos[0]},${resource.pos[1]}) ${resource.kind}${amount}`;
  });
  const objectives = sectionLines(filter(base.entities.objectives ?? []), max, focus, (objective) => {
    const hp = objective.hp === undefined ? '' : ` hp=${objective.hp}`;
    return `${objective.id} (${objective.pos[0]},${objective.pos[1]}) ${objective.kind}${hp}`;
  });
  const pois = sectionLines(filter(base.entities.pois ?? []), max, focus, (poi) => {
    const name = poi.name === undefined ? '' : ` "${poi.name}"`;
    const open = poi.open === undefined ? '' : ` open=${poi.open}`;
    return `${poi.id} (${poi.pos[0]},${poi.pos[1]}) ${poi.kind}${name}${open}`;
  });
  const hotspots = sectionLines(filter(base.entities.hotspots ?? []), max, focus, (hotspot) => {
    const verbs = hotspot.verbs?.length ? ` ${hotspot.verbs.join(',')}` : '';
    const requires = hotspot.requires?.length
      ? ` req=${hotspot.requires.map(formatRequirement).join(';')}`
      : '';
    return `${hotspot.id} (${hotspot.pos[0]},${hotspot.pos[1]})${verbs}${requires}`;
  });
  const hazards = sectionLines(filter(base.entities.hazards ?? []), max, focus, (hazard) => {
    return `${hazard.id} (${hazard.pos[0]},${hazard.pos[1]}) ${hazard.kind ?? 'hazard'}`;
  });
  const dynItems = (options.dyn?.facts ?? [])
    .filter((fact) => inRegion(fact.actor.pos))
    .map((fact) => ({ pos: fact.actor.pos, fact }));
  const dynSection = sectionLines(dynItems, max, focus, ({ fact }) => {
    const marker =
      fact.state === 'conflict'
        ? '!'
        : fact.state === 'last_known' || fact.state === 'inferred'
          ? '?'
          : fact.state === 'dead'
            ? 'x'
            : '';
    const blocking = fact.blocking ? ' blocking' : '';
    return `${fact.actor.id} ${fact.actor.kind}${marker} (${fact.actor.pos[0]},${fact.actor.pos[1]}) ${fact.state} conf=${fact.conf.toFixed(2)}${blocking}`;
  });
  const chokes = sectionLines(filter(base.derived?.chokes ?? []), max, focus, (choke) => {
    const width = choke.width === undefined ? '' : ` width=${choke.width}`;
    return `${choke.id} (${choke.pos[0]},${choke.pos[1]})${width}`;
  });
  const routeItems = (base.derived?.routes ?? []).filter((route) => {
    if (region === undefined) return true;
    const from = index.entity(route.from);
    const to = index.entity(route.to);
    if (!from || !to) return true;
    return inRegion(from.pos) || inRegion(to.pos);
  });
  const routes = {
    lines: routeItems.slice(0, max).map((route) => {
      const landmarks = route.landmarks?.length ? ` via ${route.landmarks.join(',')}` : '';
      const time = route.time === undefined ? '' : ` | ${route.time}t`;
      const risk = route.risk === undefined ? '' : ` | risk ${route.risk}`;
      return `${route.id} ${route.from} -> ${route.to}${landmarks}${time}${risk}`;
    }),
    truncated: Math.max(0, routeItems.length - max),
  };

  const truncated = spawns.truncated + platforms.truncated + pipes.truncated + slots.truncated +
    resources.truncated + routes.truncated + chokes.truncated + pois.truncated +
    objectives.truncated + hotspots.truncated + hazards.truncated + dynSection.truncated;

  const header = [
    `[MAP ${base.id} v${base.version}`,
    `${base.coord.size[0]}x${base.coord.size[1]} ${base.coord.type}`,
    base.meta.status,
    `conf ${base.meta.confidence.toFixed(2)}`,
  ];
  if (region) header.push(`region=${region.id} "${region.name}"`);
  if (options.dyn !== undefined) header.push(`dyn rev=${options.dyn.rev}`);
  const lines: string[] = [`${header.join(' | ')}]`];
  lines.push(
    `VIEW ${viewProfile.id} projection=${viewProfile.projection} tile=${round3(viewProfile.tile.width / viewProfile.scale)}x${round3(viewProfile.tile.height / viewProfile.scale)} y-sort=${viewProfile.ySort}`,
  );

  const sections: Array<[string, string[]]> = [
    ['SPAWN', spawns.lines],
    ['PLATFORM', platforms.lines],
    ['PIPE', pipes.lines],
    ['SLOT', slots.lines],
    ['RESOURCE', resources.lines],
    ['ROUTE', routes.lines],
    ['CHOKE', chokes.lines],
    ['POI', pois.lines],
    ['EVENT', [...objectives.lines, ...hotspots.lines, ...hazards.lines]],
    ['DYN', dynSection.lines],
  ];
  for (const [name, values] of sections) {
    if (values.length === 0) continue;
    lines.push(name);
    lines.push(...values);
  }

  const ability = base.rules.abilities?.length ? ` abilities=${base.rules.abilities.join(',')}` : '';
  const terrain = base.layers.terrain?.legend?.length
    ? ` terrain=${base.layers.terrain.legend.join('/')}`
    : '';
  lines.push(
    `RULE ${base.rules.movement} gravity=${base.rules.gravity} corner=${base.rules.corner_cutting} fog=${base.rules.fog} team=${base.rules.team_size} build=${base.rules.build_grid}${ability}${terrain}`,
  );

  const notes: string[] = [];
  if (focusLabel !== undefined) notes.push(`focus=${focusLabel}`);
  if (truncated > 0) notes.push(`+${truncated} more; use near/search`);
  if (notes.length > 0) {
    lines.push('NOTE');
    lines.push(...notes);
  }

  return lines.join('\n');
}
