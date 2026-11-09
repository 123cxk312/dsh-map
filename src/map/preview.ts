import { computePlatformRoute } from '../nav/platform.ts';
import { computeRoute } from '../nav/route.ts';
import { MapIndex } from '../query/index.ts';
import type { DynFactView } from './dyn-facts.ts';
import type { LoadedMap, Pos } from './types.ts';

export interface PreviewOptions {
  scale?: number;
  showIds?: boolean;
  /** Active DYN facts projected at a given time. */
  dyn?: readonly DynFactView[];
}

const COLORS = {
  walkable: '#e9e9e9',
  wall: '#2b2b2b',
  spawn: '#1a9850',
  poi: '#f08c00',
  objective: '#1c7ed6',
  slot: '#ae3ec9',
  resource: '#0ca678',
  hotspot: '#e8b400',
  choke: '#d6336c',
  solid: '#8b4513',
  pipe: '#00a800',
  sky: '#5c94fc',
  label: '#111111',
  player: '#00c853',
  enemy: '#e03131',
  ally: '#2f9e44',
  dyn: '#f08c00',
};

function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, (char) => {
    const map: Record<string, string> = {
      '<': '&lt;',
      '>': '&gt;',
      '&': '&amp;',
      '"': '&quot;',
      "'": '&apos;',
    };
    return map[char] ?? char;
  });
}

function dot(x: number, y: number, color: string, scale: number): string {
  const r = Math.max(2, scale * 0.28);
  return `<circle cx="${(x + 0.5) * scale}" cy="${(y + 0.5) * scale}" r="${r}" fill="${color}"/>`;
}

function label(id: string, x: number, y: number, scale: number): string {
  return `<text x="${(x + 0.6) * scale}" y="${(y + 0.25) * scale}" font-size="${Math.max(6, scale * 0.5)}" font-family="monospace" fill="${COLORS.label}">${escapeXml(id)}</text>`;
}

export function renderSvg(loaded: LoadedMap, options: PreviewOptions = {}): string {
  const scale = Math.max(1, Math.floor(options.scale ?? 8));
  const showIds = options.showIds ?? true;
  const { base, walkable, solid } = loaded;
  const [width, height] = base.coord.size;
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width * scale} ${height * scale}">`,
  );
  parts.push(`<rect width="100%" height="100%" fill="${solid ? COLORS.sky : COLORS.wall}"/>`);

  if (solid) {
    for (let y = 0; y < height; y++) {
      let runStart = -1;
      for (let x = 0; x <= width; x++) {
        const filled = x < width && solid[y * width + x] === 1;
        if (filled && runStart < 0) runStart = x;
        if (!filled && runStart >= 0) {
          parts.push(
            `<rect x="${runStart * scale}" y="${y * scale}" width="${(x - runStart) * scale}" height="${scale}" fill="${COLORS.solid}"/>`,
          );
          runStart = -1;
        }
      }
    }
  } else if (walkable) {
    for (let y = 0; y < height; y++) {
      let runStart = -1;
      for (let x = 0; x <= width; x++) {
        const open = x < width && walkable[y * width + x] === 1;
        if (open && runStart < 0) runStart = x;
        if (!open && runStart >= 0) {
          parts.push(
            `<rect x="${runStart * scale}" y="${y * scale}" width="${(x - runStart) * scale}" height="${scale}" fill="${COLORS.walkable}"/>`,
          );
          runStart = -1;
        }
      }
    }
  }

  for (const platform of base.entities.platforms ?? []) {
    parts.push(
      `<rect x="${platform.pos[0] * scale}" y="${platform.pos[1] * scale}" width="${platform.size[0] * scale}" height="${platform.size[1] * scale}" fill="none" stroke="#ffd43b" stroke-width="1"/>`,
    );
  }
  for (const pipe of base.entities.pipes ?? []) {
    const [w, h] = pipe.size ?? [1, 1];
    parts.push(
      `<rect x="${pipe.pos[0] * scale}" y="${pipe.pos[1] * scale}" width="${w * scale}" height="${h * scale}" fill="${COLORS.pipe}" opacity="0.65"/>`,
    );
  }

  const overlay = (list: Array<{ id: string; pos: Pos }> | undefined, color: string): void => {
    for (const entity of list ?? []) {
      parts.push(dot(entity.pos[0], entity.pos[1], color, scale));
      if (showIds) parts.push(label(entity.id, entity.pos[0], entity.pos[1], scale));
    }
  };
  overlay(base.entities.spawns, COLORS.spawn);
  overlay(base.entities.objectives, COLORS.objective);
  overlay(base.entities.pois, COLORS.poi);
  overlay(base.entities.slots, COLORS.slot);
  overlay(base.entities.resources, COLORS.resource);
  overlay(base.entities.hotspots, COLORS.hotspot);
  overlay(base.derived?.chokes, COLORS.choke);
  for (const fact of options.dyn ?? []) {
    const color =
      fact.actor.kind === 'player'
        ? COLORS.player
        : fact.actor.kind === 'enemy' || fact.actor.kind === 'hazard'
          ? COLORS.enemy
          : fact.actor.kind === 'ally'
            ? COLORS.ally
            : COLORS.dyn;
    parts.push(dot(fact.actor.pos[0], fact.actor.pos[1], color, scale));
    const marker =
      fact.state === 'conflict'
        ? '!'
        : fact.state === 'last_known' || fact.state === 'inferred'
          ? '?'
          : '';
    if (showIds) {
      parts.push(label(`${fact.actor.id}${marker}`, fact.actor.pos[0], fact.actor.pos[1], scale));
    }
  }

  for (const region of base.layers.regions ?? []) {
    const points = region.polygon.map((point) => `${point[0] * scale},${point[1] * scale}`).join(' ');
    parts.push(`<polygon points="${points}" fill="none" stroke="#4dabf7" stroke-width="1" opacity="0.7"/>`);
  }

  const index = new MapIndex(loaded);
  for (const route of (base.derived?.routes ?? []).slice(0, 4)) {
    try {
      let path: Pos[] = [];
      if (base.profile.movement === 'platformer') {
        const result = computePlatformRoute(index, route.from, route.to);
        if (result.found) {
          path = result.platforms
            .map((id) => base.entities.platforms?.find((platform) => platform.id === id))
            .filter((platform): platform is NonNullable<typeof platform> => platform !== undefined)
            .map((platform) => [platform.pos[0] + platform.size[0] / 2, platform.pos[1]] as Pos);
        }
      } else {
        const result = computeRoute(index, route.from, route.to);
        if (result.found) path = result.path;
      }
      if (path.length > 1) {
        const points = path
          .map(([x, y]) => `${(x + 0.5) * scale},${(y + 0.5) * scale}`)
          .join(' ');
        parts.push(
          `<polyline points="${points}" fill="none" stroke="#ffffff" stroke-width="${Math.max(1, scale * 0.08)}" stroke-dasharray="${Math.max(3, scale * 0.16)},${Math.max(2, scale * 0.1)}"/>`,
        );
      }
    } catch {
      // A derived route can become stale after edits; preview must still render.
    }
  }

  parts.push('</svg>');
  return parts.join('\n');
}
