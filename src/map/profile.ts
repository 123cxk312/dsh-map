import type { CoordType, Issue, MapProfile, Movement, Perspective } from './types.ts';

const ALLOWED: Record<
  Perspective,
  { movement: Movement[]; canonical: CoordType[]; interaction: string[]; view: string[] }
> = {
  top_down: {
    movement: ['grid4', 'grid8', 'free2d', 'hex'],
    canonical: ['grid2d', 'world2d', 'hex2d'],
    interaction: ['proximity', 'mouse'],
    view: ['top_down'],
  },
  isometric: {
    movement: ['grid8'],
    canonical: ['isometric2d', 'grid2d'],
    interaction: ['proximity', 'mouse'],
    view: ['isometric'],
  },
  side_view: {
    movement: ['platformer', 'free2d'],
    canonical: ['world2d'],
    interaction: ['proximity', 'raycast'],
    view: ['side_view'],
  },
  sandbox: {
    movement: ['grid4', 'grid8', 'free2d'],
    canonical: ['grid2d', 'world2d'],
    interaction: ['proximity', 'mouse'],
    view: ['top_down'],
  },
  first_person: {
    movement: ['grid4', 'grid8'],
    canonical: ['grid2d'],
    interaction: ['raycast'],
    view: ['grid_fp'],
  },
  point_click: {
    movement: ['graph', 'grid4'],
    canonical: ['graph2d', 'grid2d'],
    interaction: ['mouse', 'graph'],
    view: ['point_click'],
  },
  lane: {
    movement: ['lane'],
    canonical: ['lane2d'],
    interaction: ['proximity', 'mouse'],
    view: ['top_down'],
  },
};

const PERSPECTIVES = new Set(Object.keys(ALLOWED));
const MOVEMENTS = new Set<Movement>([
  'grid4',
  'grid8',
  'free2d',
  'platformer',
  'hex',
  'graph',
  'lane',
]);
const CANONICALS = new Set<CoordType>([
  'grid2d',
  'world2d',
  'isometric2d',
  'hex2d',
  'graph2d',
  'lane2d',
  'normalized2d',
]);

export function validateProfile(profile: MapProfile): Issue[] {
  const issues: Issue[] = [];
  const at = 'profile';
  const p = profile as unknown as Record<string, unknown>;

  if (!PERSPECTIVES.has(p.perspective as string)) {
    issues.push({ path: `${at}.perspective`, message: `unknown perspective ${String(p.perspective)}`, level: 'error' });
    return issues;
  }
  if (!MOVEMENTS.has(p.movement as Movement)) {
    issues.push({ path: `${at}.movement`, message: `unknown movement ${String(p.movement)}`, level: 'error' });
  }
  if (!CANONICALS.has(p.canonical as CoordType)) {
    issues.push({ path: `${at}.canonical`, message: `unknown canonical ${String(p.canonical)}`, level: 'error' });
  }
  if (typeof p.gravity !== 'boolean') {
    issues.push({ path: `${at}.gravity`, message: 'gravity must be boolean', level: 'error' });
  }
  if (!Array.isArray(p.abilities) || p.abilities.some((a) => typeof a !== 'string')) {
    issues.push({ path: `${at}.abilities`, message: 'abilities must be string[]', level: 'error' });
  }

  const allowed = ALLOWED[profile.perspective];
  if (allowed) {
    if (!allowed.movement.includes(profile.movement)) {
      issues.push({
        path: `${at}.movement`,
        message: `${profile.movement} is not valid for perspective ${profile.perspective}`,
        level: 'error',
      });
    }
    if (!allowed.canonical.includes(profile.canonical)) {
      issues.push({
        path: `${at}.canonical`,
        message: `${profile.canonical} is not valid for perspective ${profile.perspective}`,
        level: 'error',
      });
    }
    if (!allowed.interaction.includes(profile.interaction)) {
      issues.push({
        path: `${at}.interaction`,
        message: `${profile.interaction} is not valid for perspective ${profile.perspective}`,
        level: 'error',
      });
    }
    if (!allowed.view.includes(profile.view)) {
      issues.push({
        path: `${at}.view`,
        message: `${profile.view} is not valid for perspective ${profile.perspective}`,
        level: 'error',
      });
    }
  }

  if (profile.perspective === 'side_view' && profile.gravity !== true) {
    issues.push({ path: `${at}.gravity`, message: 'side_view requires gravity=true', level: 'error' });
  }

  if (profile.perspective === 'point_click' && profile.movement === 'graph' && profile.canonical !== 'graph2d') {
    issues.push({
      path: `${at}.canonical`,
      message: 'graph movement requires graph2d canonical',
      level: 'error',
    });
  }

  return issues;
}

export function defaultProfile(canonical: CoordType): MapProfile {
  if (canonical === 'world2d') {
    return {
      perspective: 'side_view',
      movement: 'platformer',
      gravity: true,
      abilities: ['jump'],
      interaction: 'proximity',
      view: 'side_view',
      canonical,
    };
  }
  if (canonical === 'isometric2d') {
    return {
      perspective: 'isometric',
      movement: 'grid8',
      gravity: false,
      abilities: [],
      interaction: 'proximity',
      view: 'isometric',
      canonical,
    };
  }
  if (canonical === 'hex2d') {
    return {
      perspective: 'top_down',
      movement: 'hex',
      gravity: false,
      abilities: [],
      interaction: 'proximity',
      view: 'top_down',
      canonical,
    };
  }
  if (canonical === 'graph2d') {
    return {
      perspective: 'point_click',
      movement: 'graph',
      gravity: false,
      abilities: [],
      interaction: 'mouse',
      view: 'point_click',
      canonical,
    };
  }
  if (canonical === 'lane2d') {
    return {
      perspective: 'lane',
      movement: 'lane',
      gravity: false,
      abilities: [],
      interaction: 'proximity',
      view: 'top_down',
      canonical,
    };
  }
  return {
    perspective: 'top_down',
    movement: 'grid8',
    gravity: false,
    abilities: [],
    interaction: 'proximity',
    view: 'top_down',
    canonical,
  };
}
