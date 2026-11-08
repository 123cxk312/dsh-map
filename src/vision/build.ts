import { attachBinaryLayers, createBase } from '../import/common.ts';
import { ensureEntityAudit } from '../map/audit.ts';
import { affineCalibration } from '../map/coord.ts';
import { applyDerived, deriveMap } from '../map/derive.ts';
import type { BaseMap, MapProfile, Objective, Pos, Spawn } from '../map/types.ts';
import { deriveJumpLinks, derivePipes, derivePlatforms, solidFromStats } from './geometry.ts';
import type { TileStat, VisionConfig, VisionSummary } from './types.ts';

const SIDE_PROFILE: MapProfile = {
  perspective: 'side_view',
  movement: 'platformer',
  gravity: true,
  abilities: ['jump', 'run'],
  interaction: 'proximity',
  view: 'side_view',
  canonical: 'world2d',
};

export interface BuildOptions {
  id: string;
  name: string;
  game?: string;
  width: number;
  height: number;
  config: VisionConfig;
  video: string;
  frames: number;
  minShift: number;
  maxShift: number;
  uncertainShifts: number;
  flagpole?: { x: number; y: number; detected: boolean };
}

export interface BuiltVisionMap {
  base: BaseMap;
  solid: Uint8Array;
  summary: VisionSummary;
}

function averageConfidence(stats: Map<string, TileStat>): number {
  if (stats.size === 0) return 0;
  let total = 0;
  for (const stat of stats.values()) total += stat.confidence;
  return Math.min(1, total / stats.size);
}

function chooseSpawn(platforms: ReturnType<typeof derivePlatforms>, height: number): Spawn {
  const ground = platforms.find((platform) => platform.kind === 'ground');
  if (ground) {
    const x = Math.min(ground.pos[0] + Math.min(2, ground.size[0] - 1), ground.pos[0] + ground.size[0] - 1);
    return { id: 'S1', pos: [x, Math.max(0, ground.pos[1] - 1)] };
  }
  return { id: 'S1', pos: [1, Math.max(0, height - 2)] };
}

function chooseGoal(
  platforms: ReturnType<typeof derivePlatforms>,
  flagpole: BuildOptions['flagpole'],
  height: number,
  width: number,
): Objective {
  if (flagpole?.detected) {
    return { id: 'G1', pos: [flagpole.x, flagpole.y], kind: 'goal', name: 'flagpole' };
  }
  const ground = [...platforms].reverse().find((platform) => platform.kind === 'ground');
  if (ground) {
    return {
      id: 'G1',
      pos: [
        Math.max(0, Math.min(width - 1, ground.pos[0] + ground.size[0] - 2)),
        Math.max(0, ground.pos[1] - 1),
      ],
      kind: 'goal',
    };
  }
  return { id: 'G1', pos: [1, Math.max(0, height - 2)], kind: 'goal' };
}

export function buildVisionMap(
  stats: Map<string, TileStat>,
  options: BuildOptions,
): BuiltVisionMap {
  const { width, height, config } = options;
  const solid = solidFromStats(stats, width, height);
  const platforms = derivePlatforms(solid, width, height);
  const pipes = derivePipes(stats, width, height);
  const jumpLinks = deriveJumpLinks(platforms, solid, width, height, config);
  const spawn = chooseSpawn(platforms, height);
  const goal = chooseGoal(platforms, options.flagpole, height, width);

  const base = createBase(width, height, {
    id: options.id,
    name: options.name,
    game: options.game ?? 'super_mario_bros',
    source: 'vision',
    confidence: averageConfidence(stats),
    profile: SIDE_PROFILE,
  });
  base.coord.screen = [config.crop.width, config.crop.height];
  base.coord.calibration = affineCalibration(
    config.tile.width,
    config.tile.height,
    [config.origin.x, config.origin.y],
    { method: 'vision' },
  );
  attachBinaryLayers(base, { solid });
  base.entities = {
    spawns: [spawn],
    objectives: [goal],
    platforms,
    pipes,
    jump_links: jumpLinks,
  };
  ensureEntityAudit(base, {
    source: 'vision',
    confidence: averageConfidence(stats),
    version: 1,
    evidence: 'vision-build',
  });
  const derived = deriveMap({ base, solid }, { maxRoutes: 8 });
  applyDerived(base, derived);

  let solidTiles = 0;
  for (const value of solid) if (value === 1) solidTiles++;
  let unknownTiles = 0;
  const labels: VisionSummary['labels'] = {};
  for (const stat of stats.values()) {
    labels[stat.label] = (labels[stat.label] ?? 0) + 1;
    if (stat.label === 'unknown') unknownTiles++;
  }
  const summary: VisionSummary = {
    video: options.video,
    frames: options.frames,
    width,
    height,
    solidTiles,
    unknownTiles,
    platforms: platforms.length,
    pipes: pipes.length,
    jumpLinks: jumpLinks.length,
    minShift: options.minShift,
    maxShift: options.maxShift,
    uncertainShifts: options.uncertainShifts,
    flagpole: options.flagpole ?? null,
    labels,
    crop: config.crop,
    tile: config.tile,
    origin: config.origin,
    fps: config.fps,
  };
  base.ext = { vision: summary };
  return { base, solid, summary };
}

export function flagpoleFromPosition(x: number, solid: Uint8Array, width: number, height: number): Pos {
  let y = height - 1;
  for (let row = 0; row < height; row++) {
    const index = row * width + x;
    if (index >= 0 && index < solid.length && solid[index] === 1) {
      y = Math.max(0, row - 1);
      break;
    }
  }
  return [x, y];
}
