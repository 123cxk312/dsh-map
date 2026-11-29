import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { applyDerived, deriveMap } from '../src/map/derive.ts';
import { runValidationReport } from '../src/map/validation-report.ts';
import { MapStore } from '../src/map/store.ts';
import type { BaseMap } from '../src/map/types.ts';

/**
 * B-03 counts geometry outside the map.
 *
 * `schema.ts` reports seven different out-of-bounds shapes. Six belong to B-03; region polygons belong to B-07,
 * and counting them in both places would report one defect twice. These tests exist because the old predicate
 * (`path.endsWith('.pos')` + `/outside map bounds/`) silently covered only two of the six — a failing map could
 * report "0 out of bounds" while carrying a lane that runs off the edge.
 */

interface BoundsCase {
  readonly name: string;
  readonly mutate: (base: BaseMap) => void;
  /** Expected B-03 status after the fix. */
  readonly b03: 'pass' | 'fail';
}

function sized(id: string) {
  const result = fixture('rooms', { width: 16, height: 12, id });
  applyDerived(result.base, deriveMap(result));
  return result;
}

/**
 * Build a `LoadedMap` directly instead of going through `store.save`.
 *
 * `save` runs `validateBase` and refuses a map with an out-of-bounds entity — correctly, since such a map should
 * never reach disk. The report's job is to describe a map that is already broken, which is exactly the state
 * `save` prevents; constructing the loaded shape is the only way to exercise it.
 */
function loadedWith(base: BaseMap, walkable: Uint8Array): Awaited<ReturnType<MapStore['load']>> {
  return {
    base,
    walkable,
    hash_profile: 'dsh-map/hash/2',
    visual_hash: null,
    files_hash: null,
  } as Awaited<ReturnType<MapStore['load']>>;
}

async function reportFor(loaded: Awaited<ReturnType<MapStore['load']>>, dir: string) {
  const preview = join(dir, 'preview.png');
  await writeFile(preview, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return runValidationReport(loaded, { loadMs: 1, previewPath: preview });
}

const CASES: readonly BoundsCase[] = [
  {
    name: 'poi pos out of bounds (the case the old predicate caught)',
    b03: 'fail',
    mutate: (base) => {
      base.entities!.pois![0]!.pos = [99, 99];
    },
  },
  {
    name: 'lane waypoint out of bounds (path entities.<list>[i].waypoints[j])',
    b03: 'fail',
    mutate: (base) => {
      base.entities!.lanes = [
        {
          id: 'L1',
          kind: 'patrol',
          waypoints: [
            [1, 1],
            [-3, 4],
          ],
        } as never,
      ];
    },
  },
  {
    name: 'platform bbox out of bounds (bare path entities.platforms[i])',
    b03: 'fail',
    mutate: (base) => {
      base.entities!.platforms = [
        { id: 'P1', kind: 'moving', pos: [15, 11], size: [4, 4] } as never,
      ];
    },
  },
  {
    name: 'pipe pos out of bounds (message is "integer point inside bounds")',
    b03: 'fail',
    mutate: (base) => {
      base.entities!.pipes = [{ id: 'PP1', kind: 'pipe', pos: [50, 50], size: [1, 1] } as never];
    },
  },
  {
    name: 'pipe pos non-integer (same message, different failure)',
    b03: 'fail',
    mutate: (base) => {
      base.entities!.pipes = [{ id: 'PP2', kind: 'pipe', pos: [1.5, 2], size: [1, 1] } as never];
    },
  },
  {
    name: 'choke pos out of bounds (already counted; guard against a silent drop)',
    b03: 'fail',
    mutate: (base) => {
      base.derived!.chokes = [{ id: 'C1', pos: [77, 2] } as never];
    },
  },
];

for (const testCase of CASES) {
  test(`B-03 fails on ${testCase.name}`, async () => {
    const dir = await tempDir('b03-');
    try {
      const result = sized('b03_map');
      testCase.mutate(result.base);
      const report = await reportFor(loadedWith(result.base, result.walkable!), dir);
      const b03 = report.checks.find((check) => check.id === 'B-03')!;
      assert.equal(b03.status, testCase.b03, `B-03 metric: ${b03.metric}`);
    } finally {
      await cleanup(dir);
    }
  });
}

test('B-03 does not double-report region polygon violations that belong to B-07', async () => {
  const dir = await tempDir('b03-region-');
  try {
    // A clean map's B-03 metric, captured before adding the region, so the assertion compares like with like.
    const clean = sized('b03_region');
    const cleanReport = await reportFor(loadedWith(clean.base, clean.walkable!), dir);
    const cleanMetric = cleanReport.checks.find((check) => check.id === 'B-03')!.metric;
    assert.match(cleanMetric ?? '', /^0 out of bounds/);

    // A single region polygon point off the map. This is B-07's job.
    const result = sized('b03_region');
    result.base.layers.regions = [
      {
        id: 'R1',
        kind: 'room',
        polygon: [
          [1, 1],
          [5, 1],
          [999, 999],
        ],
      } as never,
    ];
    const report = await reportFor(loadedWith(result.base, result.walkable!), dir);
    const b03 = report.checks.find((check) => check.id === 'B-03')!;
    const b07 = report.checks.find((check) => check.id === 'B-07')!;

    assert.equal(b03.status, 'pass', 'a region violation must not make B-03 fail');
    assert.equal(b03.metric, cleanMetric, 'the B-03 metric must be byte-identical, not merely still passing');
    assert.equal(b07.status, 'fail', 'B-07 is where a region violation is reported');
    assert.doesNotMatch(b07.details ?? '', /not checked on side-view/);
  } finally {
    await cleanup(dir);
  }
});

test('B-07 says why it skips on a side-view map', async () => {
  const dir = await tempDir('b07-side-');
  try {
    const result = sized('b07_side');
    // Side-view is a profile setting; region bounds are then not reported anywhere.
    result.base.profile.perspective = 'side_view';
    const report = await reportFor(loadedWith(result.base, result.walkable!), dir);
    const b07 = report.checks.find((check) => check.id === 'B-07')!;
    assert.equal(b07.status, 'skip');
    assert.match(b07.details ?? '', /region bounds are not checked on side-view maps/);
  } finally {
    await cleanup(dir);
  }
});

test('a clean derived map still reports zero bounds violations', async () => {
  const dir = await tempDir('b03-clean-');
  try {
    const result = sized('b03_clean');
    const report = await reportFor(loadedWith(result.base, result.walkable!), dir);
    const b03 = report.checks.find((check) => check.id === 'B-03')!;
    assert.equal(b03.status, 'pass');
    assert.match(b03.metric ?? '', /^0 out of bounds/);
  } finally {
    await cleanup(dir);
  }
});
