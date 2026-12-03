import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import { validateSchema } from '../src/map/schema.ts';
import type { BaseMap } from '../src/map/types.ts';

function validBase(): BaseMap {
  return fixture('empty', { width: 16, height: 12, id: 'schema_valid' }).base;
}

function clone(base: BaseMap): BaseMap {
  return structuredClone(base);
}

test('valid fixture passes schema validation', () => {
  const issues = validateSchema(validBase());
  assert.deepEqual(issues, []);
});

test('schema and id are mandatory', () => {
  const base = clone(validBase());
  (base as unknown as Record<string, unknown>).schema = 'other/1';
  assert.ok(validateSchema(base).some((issue) => issue.path === 'schema'));
});

test('duplicate entity ids are rejected', () => {
  const base = clone(validBase());
  base.entities.spawns = [
    { id: 'S1', pos: [1, 1] },
    { id: 'S1', pos: [2, 2] },
  ];
  assert.ok(validateSchema(base).some((issue) => /duplicate id/.test(issue.message)));
});

test('entities outside bounds are rejected', () => {
  const base = clone(validBase());
  base.entities.pois = [{ id: 'P1', pos: [100, 100], kind: 'shop' }];
  assert.ok(validateSchema(base).some((issue) => issue.message.includes('outside map bounds')));
});

test('profile must match perspective and coord type', () => {
  const base = clone(validBase());
  base.profile.perspective = 'side_view';
  base.profile.movement = 'grid8';
  base.profile.canonical = 'grid2d';
  const issues = validateSchema(base);
  assert.ok(issues.some((issue) => issue.path === 'profile.movement'));
  assert.ok(issues.some((issue) => issue.path === 'profile.canonical'));
});

test('chunk count must match coord size', () => {
  const base = clone(validBase());
  base.chunk.count = [3, 3];
  assert.ok(validateSchema(base).some((issue) => issue.path === 'chunk.count'));
});

test('walkable stride must match width', () => {
  const base = clone(validBase());
  base.layers.walkable = { format: 'bitboard', path: 'chunks', chunked: true, stride: 99 };
  assert.ok(validateSchema(base).some((issue) => issue.path === 'layers.walkable.stride'));
});

test('rules must agree with profile', () => {
  const base = clone(validBase());
  base.rules.movement = 'grid4';
  base.rules.gravity = true;
  const issues = validateSchema(base);
  assert.ok(issues.some((issue) => issue.path === 'rules.movement'));
  assert.ok(issues.some((issue) => issue.path === 'rules.gravity'));
});

test('hash profile must be a known version', () => {
  const base = fixture('empty', { width: 10, height: 8, id: 'schema_hash_profile' }).base;
  base.meta.hash_profile = 'dsh-map/hash/999';
  assert.ok(validateSchema(base).some((issue) => issue.path === 'meta.hash_profile'));
  base.meta.hash_profile = 'dsh-map/hash/2';
  assert.ok(!validateSchema(base).some((issue) => issue.path === 'meta.hash_profile'));
});

test('completed maps require a freeze hash field', () => {
  const base = clone(validBase());
  base.meta.status = 'completed';
  base.meta.freeze_hash = 123 as unknown as string;
  assert.ok(validateSchema(base).some((issue) => issue.path === 'meta.freeze_hash'));
});

test('2D maps require a calibration object', () => {
  const base = clone(validBase());
  delete base.coord.calibration;
  assert.ok(
    validateSchema(base).some(
      (issue) => issue.path === 'coord.calibration' && /required/.test(issue.message),
    ),
  );
});

test('visual maps require a metric calibration and screen', () => {
  const base = clone(validBase());
  base.ext = { visual: { manifest: 'visual.json' } };
  base.coord.calibration = { type: 'none', matrix: [], rmse: 0 };
  assert.ok(
    validateSchema(base).some((issue) => /visual maps require/.test(issue.message)),
  );

  base.coord.calibration = { type: 'affine2d', matrix: [1, 0, 0, 0, 1, 0], rmse: 0 };
  assert.ok(validateSchema(base).some((issue) => issue.path === 'coord.screen'));

  base.coord.screen = [16, 12];
  assert.deepEqual(validateSchema(base), []);
});

test('metric calibration requires a positive integer screen', () => {
  const base = clone(validBase());
  base.coord.calibration = { type: 'affine2d', matrix: [1, 0, 0, 0, 1, 0], rmse: 0 };
  base.coord.screen = [0, 12];
  const issues = validateSchema(base);
  assert.ok(issues.some((issue) => /coord.screen/.test(issue.path)));
});

test('game must be a stable id', () => {
  const base = clone(validBase());
  base.game = 'RPG Demo (VX Ace)';
  assert.ok(validateSchema(base).some((issue) => issue.path === 'game'));
  base.game = 'rpg_demo_vxace';
  assert.deepEqual(validateSchema(base), []);
});

test('binary layers must use chunked layout with stride 8', () => {
  const base = clone(validBase());
  base.layers.walkable = { format: 'bitboard', path: 'walkable.bin', stride: 3 };
  const issues = validateSchema(base);
  assert.ok(issues.some((issue) => issue.path === 'layers.walkable.path'));
  assert.ok(issues.some((issue) => issue.path === 'layers.walkable.chunked'));
  assert.ok(issues.some((issue) => issue.path === 'layers.walkable.stride'));
});

test('singular calibrations are rejected', () => {
  const base = clone(validBase());
  base.coord.screen = [16, 12];
  base.coord.calibration = { type: 'affine2d', matrix: [1, 2, 0, 2, 4, 0], rmse: 0 };
  assert.ok(validateSchema(base).some((issue) => /singular/.test(issue.message)));
});

test('strictIds requires per-type prefixes without breaking legacy maps', () => {
  const base = clone(validBase());
  base.entities.pois = [{ id: 'P1', pos: [1, 1], kind: 'shop' }];

  const strict = validateSchema(base, { strictIds: true });
  const issue = strict.find((entry) => entry.path === 'entities.pois[0].id');
  assert.ok(issue, 'a poi id without POI_ must be rejected when strictIds is on');
  assert.match(issue.message, /POI_/);

  // The default must stay legacy-compatible: no prefix enforcement unless asked.
  assert.equal(
    validateSchema(base).some((entry) => entry.path === 'entities.pois[0].id'),
    false,
  );
});

test('derived and optional entity fields are validated', () => {
  const cases: Array<{ name: string; mutate: (base: BaseMap) => void; path: string }> = [
    {
      name: 'distances square',
      path: 'derived.distances',
      mutate: (base) => {
        base.derived = { distances: { nodes: ['P1'], matrix: [[1, 2]] } } as never;
      },
    },
    {
      name: 'region_adjacency endpoints',
      path: 'derived.region_adjacency[0].a',
      mutate: (base) => {
        base.derived = { region_adjacency: [{ a: 1, b: 'B' }] } as never;
      },
    },
    {
      name: 'lane direction',
      path: 'entities.lanes[0].direction',
      mutate: (base) => {
        base.entities.lanes = [
          { id: 'L1', waypoints: [[1, 1], [2, 1]], direction: 'sideways' } as never,
        ];
      },
    },
    {
      name: 'hotspot shape',
      path: 'entities.hotspots[0].shape',
      mutate: (base) => {
        base.entities.hotspots = [
          { id: 'H1', pos: [1, 1], shape: { type: 'rect', x: 1, y: 1, w: 0, h: 1 } } as never,
        ];
      },
    },
    {
      name: 'hotspot verbs',
      path: 'entities.hotspots[0].verbs',
      mutate: (base) => {
        base.entities.hotspots = [{ id: 'H2', pos: [1, 1], verbs: 'use' } as never];
      },
    },
    {
      name: 'spawn interval',
      path: 'entities.spawns[0].interval',
      mutate: (base) => {
        base.entities.spawns = [{ id: 'S1', pos: [1, 1], interval: 0 } as never];
      },
    },
    {
      name: 'resource amount',
      path: 'entities.resources[0].amount',
      mutate: (base) => {
        base.entities.resources = [
          { id: 'M1', pos: [1, 1], kind: 'ore', amount: Number.POSITIVE_INFINITY } as never,
        ];
      },
    },
    {
      name: 'objective hp',
      path: 'entities.objectives[0].hp',
      mutate: (base) => {
        base.entities.objectives = [{ id: 'G1', pos: [1, 1], kind: 'core', hp: 'many' } as never];
      },
    },
    {
      name: 'hazard kind',
      path: 'entities.hazards[0].kind',
      mutate: (base) => {
        base.entities.hazards = [{ id: 'X1', pos: [1, 1], kind: 3 } as never];
      },
    },
    {
      name: 'slot build',
      path: 'entities.slots[0].build',
      mutate: (base) => {
        base.entities.slots = [{ id: 'B1', pos: [1, 1], build: 'wall' } as never];
      },
    },
    {
      name: 'portal req quest',
      path: 'entities.portals[0].req.quest',
      mutate: (base) => {
        base.entities.portals = [{ id: 'Y1', pos: [1, 1], req: { quest: 7 } } as never];
      },
    },
    {
      name: 'meta author',
      path: 'meta.author',
      mutate: (base) => {
        base.meta.author = 42 as never;
      },
    },
    {
      name: 'ext object',
      path: 'ext',
      mutate: (base) => {
        base.ext = 'nope' as never;
      },
    },
  ];

  for (const testCase of cases) {
    const base = clone(validBase());
    testCase.mutate(base);
    const issues = validateSchema(base);
    assert.ok(
      issues.some((issue) => issue.path === testCase.path),
      `${testCase.name}: expected ${testCase.path}, got ${issues.map((issue) => issue.path).join(',')}`,
    );
  }
});
