import { join } from 'node:path';
import sharp from 'sharp';
import { computePlatformRoute } from '../nav/platform.ts';
import { computeRoute } from '../nav/route.ts';
import { MapIndex } from '../query/index.ts';
import { buildRenderFrame } from '../view/frame.ts';
import { frameToSvg } from '../view/svg.ts';
import type { RenderViewId } from '../view/types.ts';
import { evaluateDynActors, type DynFactView } from './dyn-facts.ts';
import { loadDynState } from './dyn-store.ts';
import { sha256 } from './hash.ts';
import type { MapStore } from './store.ts';
import type { BaseMap, LoadedMap, Pos } from './types.ts';

export interface PreviewOptions {
  scale?: number;
  route?: { from: string; to: string };
  /** Unix seconds used for DYN TTL projection. */
  now?: number;
  /** Render a schematic view instead of compositing the source visual. */
  view?: RenderViewId;
}

const COLORS = {
  spawn: '#1a9850',
  poi: '#f08c00',
  objective: '#1c7ed6',
  choke: '#d6336c',
  region: ['#4dabf7', '#f783ac', '#69db7c', '#ffd43b', '#b197fc', '#ffa94d'],
  route: '#ffffff',
  player: '#00c853',
  enemy: '#e03131',
  ally: '#2f9e44',
  neutral: '#f08c00',
  hazard: '#c92a2a',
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

function routePath(
  base: BaseMap,
  loaded: LoadedMap,
  options: PreviewOptions,
  facts: readonly DynFactView[],
): Pos[] {
  const route =
    options.route ??
    (() => {
      const spawn = base.entities.spawns?.[0];
      const player = facts.find((fact) => fact.actor.kind === 'player');
      const from = player?.actor.id ?? spawn?.id;
      const targets = [
        ...(base.entities.objectives ?? []),
        ...(base.entities.pois ?? []),
      ];
      const target =
        targets.find((item) => item.id !== from) ??
        targets.find((item) => item.pos[0] !== spawn?.pos[0] || item.pos[1] !== spawn?.pos[1]) ??
        targets[0];
      return from === undefined || target === undefined
        ? undefined
        : { from, to: target.id };
    })();
  if (route === undefined) return [];
  const index = new MapIndex(loaded, { dyn: facts });
  try {
    if (base.profile.movement === 'platformer') {
      const result = computePlatformRoute(index, route.from, route.to);
      if (!result.found) return [];
      const platforms = result.platforms;
      return platforms
        .map((id) => base.entities.platforms?.find((platform) => platform.id === id))
        .filter((platform): platform is NonNullable<typeof platform> => platform !== undefined)
        .map((platform) => [platform.pos[0] + platform.size[0] / 2, platform.pos[1]] as Pos);
    }
    const result = computeRoute(index, route.from, route.to);
    return result.found ? result.path : [];
  } catch {
    return [];
  }
}

function overlayElements(
  loaded: LoadedMap,
  scale: number,
  path: Pos[],
  facts: readonly DynFactView[],
): string {
  const base = loaded.base;
  const parts: string[] = [];
  const [width, height] = base.coord.size;
  if (loaded.walkable) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (loaded.walkable[y * width + x] === 1) {
          parts.push(
            `<rect x="${x * scale}" y="${y * scale}" width="${scale}" height="${scale}" fill="#1a9850" opacity="0.12"/>`,
          );
        }
      }
    }
  }
  const regions = base.layers.regions ?? [];
  regions.forEach((region, index) => {
    const points = region.polygon.map((point) => `${point[0] * scale},${point[1] * scale}`).join(' ');
    parts.push(
      `<polygon points="${points}" fill="${COLORS.region[index % COLORS.region.length]}" fill-opacity="0.08" stroke="${COLORS.region[index % COLORS.region.length]}" stroke-width="2"/>`,
    );
    const cx = region.polygon.reduce((sum, point) => sum + point[0], 0) / Math.max(1, region.polygon.length);
    const cy = region.polygon.reduce((sum, point) => sum + point[1], 0) / Math.max(1, region.polygon.length);
    parts.push(
      `<text x="${cx * scale}" y="${cy * scale}" font-size="${Math.max(10, scale * 0.35)}" font-family="monospace" fill="#ffffff" stroke="#000000" stroke-width="2" paint-order="stroke">${escapeXml(region.id)}</text>`,
    );
  });
  for (const choke of base.derived?.chokes ?? []) {
    const x = (choke.pos[0] + 0.5) * scale;
    const y = (choke.pos[1] + 0.5) * scale;
    parts.push(`<circle cx="${x}" cy="${y}" r="${Math.max(3, scale * 0.2)}" fill="${COLORS.choke}"/>`);
    parts.push(
      `<text x="${x}" y="${y - Math.max(4, scale * 0.3)}" font-size="${Math.max(9, scale * 0.28)}" font-family="monospace" fill="#ffffff" stroke="#000000" stroke-width="2" paint-order="stroke">${escapeXml(choke.id)}</text>`,
    );
  }
  if (path.length > 1) {
    const points = path.map(([x, y]) => `${(x + 0.5) * scale},${(y + 0.5) * scale}`).join(' ');
    parts.push(
      `<polyline points="${points}" fill="none" stroke="${COLORS.route}" stroke-width="${Math.max(2, scale * 0.08)}" stroke-dasharray="${Math.max(4, scale * 0.16)},${Math.max(3, scale * 0.1)}"/>`,
    );
  }
  const entity = (id: string, pos: Pos, color: string): void => {
    const x = (pos[0] + 0.5) * scale;
    const y = (pos[1] + 0.5) * scale;
    parts.push(`<circle cx="${x}" cy="${y}" r="${Math.max(4, scale * 0.22)}" fill="${color}" stroke="#000000" stroke-width="1"/>`);
    parts.push(
      `<text x="${x + Math.max(3, scale * 0.2)}" y="${y - Math.max(3, scale * 0.2)}" font-size="${Math.max(10, scale * 0.3)}" font-family="monospace" fill="#ffffff" stroke="#000000" stroke-width="2" paint-order="stroke">${escapeXml(id)}</text>`,
    );
  };
  for (const spawn of base.entities.spawns ?? []) entity(spawn.id, spawn.pos, COLORS.spawn);
  for (const poi of base.entities.pois ?? []) entity(poi.id, poi.pos, COLORS.poi);
  for (const objective of base.entities.objectives ?? []) entity(objective.id, objective.pos, COLORS.objective);
  for (const fact of facts) {
    const color =
      fact.actor.kind === 'player'
        ? COLORS.player
        : fact.actor.kind === 'enemy' || fact.actor.kind === 'hazard'
          ? COLORS.enemy
          : fact.actor.kind === 'ally'
            ? COLORS.ally
            : COLORS.neutral;
    const marker =
      fact.state === 'conflict'
        ? '!'
        : fact.state === 'last_known' || fact.state === 'inferred'
          ? '?'
          : '';
    entity(`${fact.actor.id}${marker}`, fact.actor.pos, color);
  }
  const legend = `${base.id} v${base.version} | ${base.game} | ${width}x${height} | scale ${scale}px/tile${facts.length > 0 ? ` | dyn ${facts.length}` : ''}`;
  parts.push(
    `<rect x="8" y="8" width="${Math.min(width * scale - 16, 620)}" height="28" fill="#000000" opacity="0.65"/>`,
  );
  parts.push(
    `<text x="16" y="28" font-size="14" font-family="monospace" fill="#ffffff">${escapeXml(legend)}</text>`,
  );
  return parts.join('\n');
}

export async function writePreviewArtifacts(
  store: MapStore,
  loaded: LoadedMap,
  options: PreviewOptions = {},
): Promise<{ pngPath: string; svgPath: string }> {
  const dir = store.dirFor(loaded.base.id);
  const visualPath = join(dir, 'visual.json');
  let visual: { canvas?: [number, number]; tileSize?: number; renders?: { withCharacters?: string } } | undefined;
  try {
    const raw = await store.safeFs.tryReadFile({
      path: visualPath,
      mode: 'read',
      purpose: 'visual',
    });
    if (raw !== undefined) visual = JSON.parse(raw.toString('utf8')) as typeof visual;
  } catch {
    visual = undefined;
  }
  const requestedImage = visual?.renders?.withCharacters;
  const imageName =
    typeof requestedImage === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(requestedImage)
      ? requestedImage
      : 'map.characters.png';
  const imagePath = join(dir, imageName);
  let imageBytes: Buffer | undefined;
  try {
    imageBytes = await store.safeFs.tryReadFile({
      path: imagePath,
      mode: 'read',
      purpose: 'visual',
    });
  } catch {
    imageBytes = undefined;
  }
  let scale = options.scale;
  let imageWidth = 0;
  let imageHeight = 0;
  if (imageBytes !== undefined) {
    try {
      const metadata = await sharp(imageBytes).metadata();
      imageWidth = metadata.width ?? 0;
      imageHeight = metadata.height ?? 0;
      if (scale === undefined && imageWidth > 0 && visual?.canvas?.[0] !== undefined) {
        scale = visual.tileSize ?? imageWidth / loaded.base.coord.size[0];
      }
    } catch {
      imageWidth = 0;
      imageHeight = 0;
    }
  }
  if (scale === undefined) scale = 8;
  const dyn = await loadDynState(store, loaded.base.id);
  const facts =
    dyn === undefined
      ? []
      : evaluateDynActors(dyn.state.actors, options.now ?? Date.now() / 1000);
  const path = routePath(loaded.base, loaded, options, facts);
  const elements = overlayElements(loaded, scale, path, facts);
  const svgPath = join(dir, 'preview.svg');
  const pngPath = join(dir, 'preview.png');
  if (options.view !== undefined) {
    const frame = buildRenderFrame(loaded, {
      view: options.view,
      // Explicit views are schematic: keep the default small unless the caller asks for a scale.
      scale: options.scale ?? 8,
      route: path,
      dyn: facts,
      // A standalone schematic at small scales (rpg_dungeon_2 14x18 at scale 8 is
      // 128x160) cannot fit the 14px single-line HUD; it is clipped and covers the
      // top K1/S1/C1/K2 labels. The settings preview already drops it for the same
      // reason; the visual-overlay branch below keeps its own overlay legend.
      hud: false,
    });
    const svg = frameToSvg(frame);
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    await store.safeFs.writeFileAtomic({ path: pngPath, mode: 'write', purpose: 'map' }, png);
    await store.safeFs.writeFileAtomic({ path: svgPath, mode: 'write', purpose: 'map' }, `${svg}\n`);
  } else if (imageBytes !== undefined && imageWidth > 0 && imageHeight > 0) {
    const overlaySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="${imageHeight}" viewBox="0 0 ${imageWidth} ${imageHeight}">${elements}</svg>`;
    const vectorSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="${imageHeight}" viewBox="0 0 ${imageWidth} ${imageHeight}"><image href="${imageName}" width="${imageWidth}" height="${imageHeight}"/>${elements}</svg>`;
    const baseImage = await sharp(imageBytes).png().toBuffer();
    const png = await sharp(baseImage)
      .composite([{ input: Buffer.from(overlaySvg) }])
      .png()
      .toBuffer();
    await store.safeFs.writeFileAtomic({ path: pngPath, mode: 'write', purpose: 'map' }, png);
    await store.safeFs.writeFileAtomic({ path: svgPath, mode: 'write', purpose: 'map' }, `${vectorSvg}\n`);
  } else {
    const { renderSvg } = await import('./preview.ts');
    const svg = renderSvg(loaded, { scale, dyn: facts });
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    await store.safeFs.writeFileAtomic({ path: pngPath, mode: 'write', purpose: 'map' }, png);
    await store.safeFs.writeFileAtomic({ path: svgPath, mode: 'write', purpose: 'map' }, `${svg}\n`);
  }
  await store.updateManifest(loaded.base.id, {
    files: {
      'preview.png': sha256(
        await store.safeFs.readFile({ path: pngPath, mode: 'read', purpose: 'map' }),
      ),
      'preview.svg': sha256(
        await store.safeFs.readFile({ path: svgPath, mode: 'read', purpose: 'map' }),
      ),
    },
  });
  return { pngPath, svgPath };
}
