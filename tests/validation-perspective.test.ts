import test from 'node:test';
import assert from 'node:assert/strict';
import { runValidationReport, firstPersonIssues, pointClickIssues } from '../src/map/validation-report.ts';
import { MapStore } from '../src/map/store.ts';
import { createBase, attachBinaryLayers } from '../src/import/common.ts';
import { cleanup, tempDir } from './helpers.ts';
import type { BaseMap } from '../src/map/types.ts';

function pointClickBase(hotspots: Array<Record<string, unknown>>): BaseMap {
  const base = createBase(8, 8, { id: 'point_click_map', name: 'Probe', source: 'manual' });
  base.profile = {
    perspective: 'point_click',
    movement: 'graph',
    gravity: false,
    abilities: [],
    interaction: 'mouse',
    view: 'point_click',
    canonical: 'graph2d',
  };
  base.coord.type = 'graph2d';
  base.rules = {
    ...base.rules,
    movement: 'graph',
    interaction: 'mouse',
  } as typeof base.rules;
  base.entities = {
    spawns: [{ id: 'S1', pos: [0, 0] }],
    hotspots: hotspots as never,
  };
  return base;
}

function firstPersonBase(hotspots: Array<Record<string, unknown>>): BaseMap {
  const base = createBase(8, 8, { id: 'first_person_map', name: 'Probe', source: 'manual' });
  base.profile = {
    perspective: 'first_person',
    movement: 'grid4',
    gravity: false,
    abilities: [],
    interaction: 'raycast',
    view: 'grid_fp',
    canonical: 'grid2d',
  };
  base.coord.type = 'grid2d';
  base.rules = {
    ...base.rules,
    movement: 'grid4',
    interaction: 'raycast',
  } as typeof base.rules;
  base.entities = {
    spawns: [{ id: 'S1', pos: [0, 0] }],
    hotspots: hotspots as never,
  };
  return base;
}

test('B-15 passes a valid point-click hotspot set', async () => {
  const base = pointClickBase([
    {
      id: 'D1',
      pos: [2, 2],
      kind: 'door',
      shape: { type: 'rect', x: 2, y: 2, w: 1, h: 1 },
      verbs: ['open', 'look'],
    },
  ]);
  assert.deepEqual(pointClickIssues(base), []);

  const dir = await tempDir();
  try {
    const walkable = new Uint8Array(64).fill(1);
    attachBinaryLayers(base, { walkable });
    const store = new MapStore(dir);
    await store.save(base, { walkable });
    const loaded = await store.load(base.id);
    const report = await runValidationReport(loaded);
    assert.equal(report.checks.find((item) => item.id === 'B-15')?.status, 'pass');
  } finally {
    await cleanup(dir);
  }
});

test('B-15 fails hotspots with no verbs or out-of-bounds positions', () => {
  const noVerbs = pointClickBase([{ id: 'D1', pos: [2, 2], kind: 'door' }]);
  assert.match(pointClickIssues(noVerbs).join('; '), /no verbs/);

  const outside = pointClickBase([{ id: 'D1', pos: [20, 20], verbs: ['look'] }]);
  assert.match(pointClickIssues(outside).join('; '), /outside the map/);

  const duplicate = pointClickBase([
    { id: 'D1', pos: [1, 1], verbs: ['look'] },
    { id: 'D1', pos: [2, 2], verbs: ['look'] },
  ]);
  assert.match(pointClickIssues(duplicate).join('; '), /duplicate hotspot id/);

  const empty = pointClickBase([]);
  assert.match(pointClickIssues(empty).join('; '), /no hotspots/);
});

test('B-14 checks first-person line of sight to hotspots', () => {
  const open = firstPersonBase([{ id: 'D1', pos: [2, 2], kind: 'door', verbs: ['open'] }]);
  assert.deepEqual(firstPersonIssues(open, new Uint8Array(64).fill(1)), []);

  // Corner hotspot with both approach cells walled: no walkable line of sight.
  const walled = new Uint8Array(64).fill(1);
  walled[1 * 8 + 0] = 0;
  walled[0 * 8 + 1] = 0;
  const blocked = firstPersonBase([{ id: 'D1', pos: [0, 0], kind: 'door', verbs: ['open'] }]);
  assert.match(firstPersonIssues(blocked, walled).join('; '), /no walkable line of sight/);

  const noLayer = firstPersonBase([{ id: 'D1', pos: [2, 2], verbs: ['open'] }]);
  assert.match(firstPersonIssues(noLayer, undefined).join('; '), /no walkable layer/);
});
