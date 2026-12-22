import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DynFactView } from '../src/map/dyn-facts.ts';
import { defaultProfile } from '../src/map/profile.ts';
import { writePreviewArtifacts } from '../src/map/preview-image.ts';
import { MapStore } from '../src/map/store.ts';
import type { LoadedMap, Pos } from '../src/map/types.ts';
import {
  buildRenderFrame,
  createViewProjection,
  frameToSvg,
  resolveViewId,
  type RenderViewId,
} from '../src/view/index.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

function mapFor(view: RenderViewId, width = 4, height = 3): LoadedMap {
  const result = fixture('empty', { width, height, id: `view_${view}` });
  const base = result.base;
  if (view === 'isometric') {
    base.coord.type = 'isometric2d';
    base.profile = defaultProfile('isometric2d');
  } else if (view === 'hex') {
    base.coord.type = 'hex2d';
    base.profile = {
      perspective: 'top_down',
      movement: 'hex',
      gravity: false,
      abilities: [],
      interaction: 'proximity',
      view: 'top_down',
      canonical: 'hex2d',
    };
  } else if (view === 'side_view') {
    base.coord.type = 'world2d';
    base.profile = defaultProfile('world2d');
  } else if (view === 'grid_fp') {
    base.coord.type = 'grid2d';
    base.profile = {
      perspective: 'first_person',
      movement: 'grid4',
      gravity: false,
      abilities: [],
      interaction: 'raycast',
      view: 'grid_fp',
      canonical: 'grid2d',
    };
  } else if (view === 'point_click') {
    base.coord.type = 'graph2d';
    base.profile = defaultProfile('graph2d');
  }
  return { base, walkable: result.walkable };
}

test('top_down projection uses cell centers and a stable origin', () => {
  const projection = createViewProjection(mapFor('top_down').base, {
    view: 'top_down',
    scale: 10,
    padding: 4,
  });
  assert.deepEqual(projection.profile.origin, [4, 4]);
  assert.equal(projection.width, 48);
  assert.equal(projection.height, 38);
  assert.deepEqual(projection.point([1, 2]), [19, 29]);
  assert.deepEqual(projection.cell([1, 2]), {
    kind: 'rect',
    x: 14,
    y: 24,
    width: 10,
    height: 10,
  });
  assert.deepEqual(projection.unproject([19, 29]), [1, 2]);
});

test('isometric projection produces diamond cells and round-trips points', () => {
  const projection = createViewProjection(mapFor('isometric').base, {
    view: 'isometric',
    scale: 5,
    padding: 4,
  });
  assert.deepEqual(projection.profile.origin, [19, 6.5]);
  assert.deepEqual(projection.profile.tile, { width: 10, height: 5 });
  assert.equal(projection.width, 43);
  assert.equal(projection.height, 26);
  assert.deepEqual(projection.point([1, 0]), [24, 9]);
  assert.deepEqual(projection.point([0, 1]), [14, 9]);
  assert.deepEqual(projection.cell([0, 0]), {
    kind: 'polygon',
    points: [
      [19, 4],
      [24, 6.5],
      [19, 9],
      [14, 6.5],
    ],
  });
  assert.deepEqual(projection.unproject([24, 9]), [1, 0]);
});

test('hex projection uses flat-top odd-q cells and round-trips points', () => {
  const projection = createViewProjection(mapFor('hex', 3, 2).base, {
    view: 'hex',
    scale: 4,
    padding: 4,
  });
  assert.deepEqual(projection.profile.origin, [8, 7.464]);
  assert.equal(projection.width, 28);
  assert.equal(projection.height, 26);
  assert.deepEqual(projection.point([0, 0]), [8, 7.464]);
  assert.deepEqual(projection.point([1, 0]), [14, 10.928]);
  assert.deepEqual(projection.point([0, 1]), [8, 14.392]);
  const shape = projection.cell([0, 0]);
  assert.equal(shape.kind, 'polygon');
  if (shape.kind === 'polygon') {
    assert.equal(shape.points.length, 6);
    assert.deepEqual(shape.points[0], [12, 7.464]);
    assert.deepEqual(shape.points[3], [4, 7.464]);
  }
  assert.deepEqual(projection.unproject([14, 10.928]), [1, 0]);
});

test('side_view keeps screen-space coordinates and renders solid cells', () => {
  const loaded = mapFor('side_view');
  const solid = new Uint8Array(loaded.walkable!.length);
  solid[2 * 4 + 1] = 1;
  loaded.solid = solid;
  const projection = createViewProjection(loaded.base, {
    view: 'side_view',
    scale: 10,
    padding: 4,
  });
  assert.deepEqual(projection.point([1, 2]), [14, 24]);
  assert.deepEqual(projection.cell([1, 2]), {
    kind: 'rect',
    x: 14,
    y: 24,
    width: 10,
    height: 10,
  });

  const frame = buildRenderFrame(loaded, { view: 'side_view', scale: 10, padding: 4, hud: false });
  const solidRect = frame.primitives.find(
    (primitive) =>
      primitive.kind === 'rect' &&
      primitive.layer === 'terrain' &&
      primitive.x === 14 &&
      primitive.y === 24 &&
      primitive.fill === '#8b4513',
  );
  assert.ok(solidRect);
  assert.equal(frame.stats.terrain, 1);
});

test('side_view and grid_fp merge horizontal runs', () => {
  // side_view: one fully solid row must be a single rect, not one per cell.
  const side = mapFor('side_view', 8, 8);
  const solid = new Uint8Array(8 * 8);
  for (let x = 0; x < 8; x++) solid[2 * 8 + x] = 1;
  side.solid = solid;
  const sideFrame = buildRenderFrame(side, { view: 'side_view', scale: 10, padding: 4, hud: false });
  const solidRuns = sideFrame.primitives.filter(
    (primitive) =>
      primitive.kind === 'rect' &&
      primitive.layer === 'terrain' &&
      primitive.fill === '#8b4513',
  );
  assert.equal(solidRuns.length, 1, 'the solid row is one run');
  assert.equal(sideFrame.stats.terrain, 8, 'stats still count cells, not runs');

  // grid_fp: same-colour neighbours merge. Row 0 is wall+floor (two runs), the other seven rows are one run
  // each, so 9 terrain runs cover 64 cells.
  const fp = mapFor('grid_fp', 8, 8);
  fp.walkable![0] = 0;
  const fpFrame = buildRenderFrame(fp, { view: 'grid_fp', scale: 10, padding: 4, hud: false });
  const terrainRuns = fpFrame.primitives.filter(
    (primitive) => primitive.kind === 'rect' && primitive.layer === 'terrain',
  );
  assert.equal(terrainRuns.length, 9, '2 runs in row 0 plus 7 full-floor rows');
  assert.equal(fpFrame.stats.terrain, 64, 'stats still count cells, not runs');
});

test('frame generation is deterministic and includes route and DYN markers', () => {
  const loaded = mapFor('top_down');
  const route: Pos[] = [[0, 0], [1, 0], [2, 0]];
  const dyn: DynFactView[] = [
    {
      actor: { id: 'C1', kind: 'player', pos: [1, 1] },
      state: 'current',
      expired: false,
      conf: 1,
      blocking: true,
    },
  ];
  const options = {
    view: 'top_down' as const,
    scale: 10,
    padding: 4,
    hud: false,
    route,
    dyn,
  };
  const first = buildRenderFrame(loaded, options);
  const second = buildRenderFrame(loaded, options);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.primitives.filter((primitive) => primitive.layer === 'route').length, 1);
  const routePrimitive = first.primitives.find((primitive) => primitive.kind === 'polyline');
  assert.ok(routePrimitive);
  assert.deepEqual(routePrimitive.kind === 'polyline' ? routePrimitive.points : [], [
    [9, 9],
    [19, 9],
    [29, 9],
  ]);
  assert.equal(first.stats.dyn, 1);
  assert.ok(
    first.primitives.some(
      (primitive) => primitive.kind === 'text' && primitive.text === 'C1',
    ),
  );
});

test('frameToSvg escapes text and serializes view dimensions', () => {
  const frame = buildRenderFrame(mapFor('isometric'), {
    view: 'isometric',
    scale: 5,
    padding: 4,
    hud: false,
  });
  const svg = frameToSvg({
    ...frame,
    primitives: [
      {
        kind: 'text',
        layer: 'labels',
        x: 10,
        y: 20,
        text: '<A&B>"',
        size: 12,
        fill: '#fff',
      },
    ],
  });
  assert.match(svg, /<svg[^>]*width="43" height="26"/);
  assert.match(svg, /&lt;A&amp;B&gt;&quot;/);
});

test('preview --view writes a schematic SVG and PNG', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 4, height: 3, id: 'view_preview' });
    result.base.coord.type = 'isometric2d';
    result.base.profile = defaultProfile('isometric2d');
    await store.save(result.base, result);
    const loaded = await store.load('view_preview');
    const preview = await writePreviewArtifacts(store, loaded, { view: 'isometric', scale: 5 });
    const svg = await readFile(preview.svgPath, 'utf8');
    assert.match(svg, /<polygon/);
    assert.equal(svg.includes('data-layer="hud"'), false);
    assert.equal(svg.includes('scale 5px/tile'), false);
    assert.equal(loaded.base.id, 'view_preview');
    const png = await readFile(preview.pngPath);
    assert.ok(png.length > 0);
    assert.equal(join(dir, 'view_preview', 'preview.png'), preview.pngPath);
  } finally {
    await cleanup(dir);
  }
});

test('preview --view omits the clipped HUD on a small top_down canvas', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 14, height: 18, id: 'view_small' });
    await store.save(result.base, result);
    const loaded = await store.load('view_small');
    const preview = await writePreviewArtifacts(store, loaded, { view: 'top_down', scale: 8 });
    const svg = await readFile(preview.svgPath, 'utf8');
    assert.match(svg, /^<svg[^>]*width="128" height="160"/);
    assert.equal(svg.includes('data-layer="hud"'), false);
    assert.equal(svg.includes('scale 8px/tile'), false);
    assert.match(svg, /data-layer="terrain"/);
    const png = await readFile(preview.pngPath);
    assert.ok(png.length > 0);
    const sharp = (await import('sharp')).default;
    const meta = await sharp(png).metadata();
    assert.equal(meta.width, 128);
    assert.equal(meta.height, 160);
  } finally {
    await cleanup(dir);
  }
});

test('resolveViewId follows canonical coordinates and profile', () => {
  assert.equal(resolveViewId(mapFor('top_down').base), 'top_down');
  assert.equal(resolveViewId(mapFor('isometric').base), 'isometric');
  assert.equal(resolveViewId(mapFor('hex').base), 'hex');
  assert.equal(resolveViewId(mapFor('side_view').base), 'side_view');
});

test('grid_fp projection keeps canonical cells and renders walls plus doors', () => {
  const loaded = mapFor('grid_fp');
  loaded.base.profile = {
    perspective: 'first_person',
    movement: 'grid4',
    gravity: false,
    abilities: [],
    interaction: 'raycast',
    view: 'grid_fp',
    canonical: 'grid2d',
  };
  loaded.base.entities.hotspots = [
    {
      id: 'D1',
      pos: [1, 2],
      kind: 'door',
      shape: { type: 'rect', x: 1, y: 2, w: 1, h: 1 },
      verbs: ['open'],
    },
  ];
  // One blocked cell gives the first-person view a visible wall.
  loaded.walkable![0] = 0;
  const projection = createViewProjection(loaded.base, {
    view: 'grid_fp',
    scale: 10,
    padding: 4,
  });
  assert.deepEqual(projection.point([1, 2]), [14, 24]);
  assert.deepEqual(projection.unproject([14, 24]), [1, 2]);
  assert.equal(projection.profile.projection, 'grid');

  const frame = buildRenderFrame(loaded, { view: 'grid_fp', scale: 10, padding: 4, hud: false });
  assert.ok(frame.primitives.some((item) => item.kind === 'rect' && item.fill === '#1f1f1f'));
  assert.ok(frame.primitives.some((item) => item.kind === 'circle'));
  const doorMarker = frame.primitives.find(
    (item) => item.kind === 'text' && item.text === 'D1',
  );
  assert.ok(doorMarker);
  assert.equal(resolveViewId(loaded.base), 'grid_fp');
});

test('point_click projection uses graph bounds and draws adjacency edges', () => {
  const loaded = mapFor('point_click');
  loaded.base.coord.type = 'graph2d';
  loaded.base.profile = defaultProfile('graph2d');
  // Isolate graph bounds to the two rooms; the empty fixture spawn would widen them.
  loaded.base.entities = {};
  loaded.base.layers.regions = [
    { id: 'R1', name: 'Hall', polygon: [[10, 10], [12, 10], [12, 12], [10, 12]] },
    { id: 'R2', name: 'Cellar', polygon: [[14, 14], [16, 14], [16, 16], [14, 16]] },
  ];
  loaded.base.derived = { region_adjacency: [{ a: 'R1', b: 'R2' }] };
  const projection = createViewProjection(loaded.base, {
    view: 'point_click',
    scale: 10,
    padding: 4,
  });
  assert.equal(projection.profile.projection, 'graph');
  assert.deepEqual(projection.point([10.5, 10.5]), [14, 14]);
  assert.deepEqual(projection.unproject([14, 14]), [10.5, 10.5]);
  assert.equal(projection.width, 78);
  assert.equal(projection.height, 78);

  const frame = buildRenderFrame(loaded, { view: 'point_click', scale: 10, padding: 4, hud: false });
  assert.ok(
    frame.primitives.some(
      (item) => item.kind === 'polygon' && item.layer === 'regions' && item.fill !== '#e9e9e9',
    ),
  );
  assert.ok(frame.primitives.some((item) => item.kind === 'polyline' && item.dash === '6,4'));
  assert.equal(frame.stats.terrain, 0);
  assert.equal(resolveViewId(loaded.base), 'point_click');
});
