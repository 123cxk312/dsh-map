import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import type { BaseMap } from '../src/map/types.ts';
import type { CaptureAnnotation } from '../src/vision/adapters.ts';
import {
  LADDER_AUTO_CONFIDENCE,
  applyLadderTiles,
  projectBox,
  projectLadderAnnotation,
} from '../src/vision/ladder-projection.ts';

/**
 * Turning a visual annotation into ladder tiles.
 *
 * The visual module reports screen pixels; this module projects them through the
 * map's own calibration. Every test below pins a rule that, if broken, would put
 * a ladder somewhere the map never showed it — the kind of error that looks like
 * a working map until a route dead-ends.
 */

const TILE = 10;
const WIDTH = 8;
const HEIGHT = 8;

/**
 * A map whose calibration makes one tile exactly 10x10 pixels at the origin.
 *
 * Using a clean 1:1 scale keeps the arithmetic in the assertions readable, while
 * still going through the real `unproject` path rather than a test-only shortcut.
 */
function map(walkable: Uint8Array = new Uint8Array(WIDTH * HEIGHT).fill(1)): {
  base: BaseMap;
  walkable: Uint8Array;
} {
  const result = fixture('empty', { width: WIDTH, height: HEIGHT, id: 'ladder_projection' });
  result.base.coord.calibration = {
    type: 'affine2d',
    matrix: [TILE, 0, 0, 0, TILE, 0],
    rmse: 0,
    method: 'grid',
  };
  return { base: result.base, walkable };
}

function annotation(
  ladders: CaptureAnnotation['ladders'],
): CaptureAnnotation {
  return {
    frame: { pngPath: 'shots/0001.png', width: WIDTH * TILE, height: HEIGHT * TILE, t: 1 },
    ladders,
  };
}

/** A box covering exactly the tile at `[x, y]`. */
function tileBox(x: number, y: number, tilesWide = 1, tilesHigh = 1): [number, number, number, number] {
  return [x * TILE, y * TILE, tilesWide * TILE, tilesHigh * TILE];
}

test('a pixel box projects to the tile it covers', () => {
  const { base } = map();
  assert.deepEqual(projectBox(base, tileBox(1, 2)), { minX: 1, minY: 2, maxX: 1, maxY: 2 });
});

test('an exact boundary does not spill into the next tile', () => {
  // Tile `n` owns pixels [n, n+1). A box ending exactly at the boundary covers
  // none of the next tile; rounding the far edge down would claim it and invent
  // a ladder the detector never saw.
  const { base } = map();
  assert.deepEqual(projectBox(base, [10, 20, 10, 10]), { minX: 1, minY: 2, maxX: 1, maxY: 2 });
});

test('a fractional overhang does include the tile it touches', () => {
  const { base } = map();
  const bounds = projectBox(base, [10, 20, 10.5, 10]);
  assert.equal(bounds?.minX, 1);
  assert.equal(bounds?.maxX, 2, 'the box really covers part of tile 2');
});

test('a zero-sized box covers no tile', () => {
  const { base } = map();
  const bounds = projectBox(base, [10, 20, 0, 0]);
  assert.ok(bounds !== undefined);
  assert.ok(bounds.maxX < bounds.minX, 'an empty range produces no tiles');
});

test('missing calibration produces no tiles rather than a guess', () => {
  const { base, walkable } = map();
  base.coord.calibration = { type: 'none', matrix: [], rmse: 0, method: 'manual' };

  const result = projectLadderAnnotation(base, annotation([{ box: tileBox(2, 2), confidence: 0.9 }]), {
    walkable,
  });
  assert.deepEqual(result.tiles, []);
  assert.equal(result.rejectedObservations.length, 1);
  assert.ok(
    result.dropped.every((item) => item.reason !== 'outside-map'),
    'nothing is projected, so nothing can be outside the map',
  );
});

test('a box that leaves the map drops only the outside part', () => {
  const { base, walkable } = map();
  // Tile x=-1 is off the left edge; tile x=0 is on it.
  const result = projectLadderAnnotation(base, annotation([{ box: [-5, 0, 15, 10], confidence: 0.9 }]), {
    walkable,
  });
  assert.deepEqual(
    result.tiles.map((tile) => tile.pos),
    [[0, 0]],
  );
  assert.deepEqual(
    result.dropped.map((item) => ({ pos: item.pos, reason: item.reason })),
    [{ pos: [-1, 0], reason: 'outside-map' }],
  );
});

test('a ladder on a non-walkable tile is dropped', () => {
  const walkable = new Uint8Array(WIDTH * HEIGHT).fill(1);
  walkable[2 * WIDTH + 2] = 0;
  const { base } = map(walkable);

  const result = projectLadderAnnotation(base, annotation([{ box: tileBox(2, 2), confidence: 0.9 }]), {
    walkable,
  });
  assert.deepEqual(result.tiles, []);
  assert.deepEqual(
    result.dropped.map((item) => item.reason),
    ['not-walkable'],
  );
});

test('a ladder strip floating in the void is dropped as a whole', () => {
  // Three ladder tiles that only touch each other. Mutual support says nothing
  // about reachability: no tile in this component touches floor, so all three
  // are one detection error, not three.
  const walkable = new Uint8Array(WIDTH * HEIGHT);
  for (const y of [1, 2, 3]) walkable[y * WIDTH + 3] = 1;
  const { base } = map(walkable);

  const result = projectLadderAnnotation(
    base,
    annotation([{ box: tileBox(3, 1, 1, 3), confidence: 0.9 }]),
    { walkable },
  );
  assert.deepEqual(result.tiles, []);
  assert.deepEqual(
    result.dropped.map((item) => ({ pos: item.pos, reason: item.reason })),
    [
      { pos: [3, 1], reason: 'isolated' },
      { pos: [3, 2], reason: 'isolated' },
      { pos: [3, 3], reason: 'isolated' },
    ],
  );
});

test('a ladder strip is kept when its foot touches floor', () => {
  const walkable = new Uint8Array(WIDTH * HEIGHT);
  for (const y of [1, 2, 3, 4]) walkable[y * WIDTH + 3] = 1;
  // The floor tile beside the foot is what makes the strip climbable.
  walkable[4 * WIDTH + 4] = 1;
  const { base } = map(walkable);

  const result = projectLadderAnnotation(
    base,
    annotation([{ box: tileBox(3, 1, 1, 3), confidence: 0.9 }]),
    { walkable },
  );
  assert.deepEqual(
    result.tiles.map((tile) => tile.pos),
    [
      [3, 1],
      [3, 2],
      [3, 3],
    ],
  );
  assert.deepEqual(result.dropped, []);
});

test('an observation below the review threshold is discarded', () => {
  const { base, walkable } = map();
  // This module implements the agreed bands: below 0.5 the box is not written at
  // all, and it never reaches projection.
  const result = projectLadderAnnotation(base, annotation([{ box: tileBox(1, 1), confidence: 0.49 }]), {
    walkable,
  });
  assert.deepEqual(result.tiles, []);
  assert.equal(result.rejectedObservations.length, 1);
  assert.deepEqual(result.dropped, []);
});

test('a review-band observation is written but flagged', () => {
  const { base, walkable } = map();
  const result = projectLadderAnnotation(base, annotation([{ box: tileBox(1, 1), confidence: 0.6 }]), {
    walkable,
  });
  assert.equal(result.tiles.length, 1);
  assert.equal(result.tiles[0]!.verdict, 'review');
});

test('overlapping detections keep the most confident one', () => {
  const { base, walkable } = map();
  // The weaker detection comes *second* on purpose: a plain overwrite would end
  // up with 0.6 here, so this order is what makes the rule observable.
  const result = projectLadderAnnotation(
    base,
    annotation([
      { box: tileBox(1, 1), confidence: 0.95 },
      { box: tileBox(1, 1), confidence: 0.6 },
    ]),
    { walkable },
  );
  assert.equal(result.tiles.length, 1, 'a tile is written once');
  assert.equal(result.tiles[0]!.confidence, 0.95);
  assert.equal(result.tiles[0]!.verdict, 'auto');
  assert.equal(result.tiles[0]!.observation, 0, 'the winning observation is recorded');
});

test('isolation is skipped when no walkable grid is supplied', () => {
  const { base } = map();
  // Without the grid the check cannot be performed; the module must not pretend
  // a floating ladder was verified.
  const result = projectLadderAnnotation(base, annotation([{ box: tileBox(3, 3), confidence: 0.9 }]));
  assert.equal(result.tiles.length, 1);
  assert.equal(result.dropped.length, 0);
});

test('applying tiles writes both grids', () => {
  // `applyLadderTiles` is the write step, independent of projection: a ladder
  // must become both an identity (ladders) and a passable tile (walkable).
  const walkable = new Uint8Array(WIDTH * HEIGHT);
  const tile = { pos: [2, 2] as [number, number], index: 2 * WIDTH + 2, confidence: 0.9, verdict: 'auto' as const, observation: 0 };
  const applied = applyLadderTiles(walkable, [tile]);
  assert.equal(applied.ladders[tile.index], 1);
  assert.equal(applied.walkable[tile.index], 1);
  // The input is not mutated: a build step may still need the original grid.
  assert.equal(walkable[tile.index], 0);
  assert.notEqual(applied.walkable, walkable);
});

test('existing ladders survive a new annotation', () => {
  const walkable = new Uint8Array(WIDTH * HEIGHT).fill(1);
  const existing = new Uint8Array(WIDTH * HEIGHT);
  existing[0] = 1;

  const { base } = map(walkable);
  const result = projectLadderAnnotation(base, annotation([{ box: tileBox(2, 2), confidence: 0.9 }]), {
    walkable,
  });
  const applied = applyLadderTiles(walkable, result.tiles, existing);
  assert.equal(applied.ladders[0], 1, 'the ladder layer is additive');
  assert.equal(applied.ladders[2 * WIDTH + 2], 1);
});

test('a frame from a different pixel space is not projected', () => {
  // `coord.screen` is the pixel extent the calibration is expressed in. A frame
  // of another size would need a scale/offset that the map does not record, so
  // every ladder would land somewhere it never was.
  const { base, walkable } = map();
  base.coord.screen = [WIDTH * TILE, HEIGHT * TILE];

  const result = projectLadderAnnotation(
    base,
    {
      frame: { pngPath: 'shots/0002.png', width: WIDTH * TILE, height: HEIGHT * TILE + 10, t: 2 },
      ladders: [{ box: tileBox(1, 1), confidence: 0.9 }],
    },
    { walkable },
  );
  assert.deepEqual(result.tiles, []);
  assert.equal(result.dropped.length, 0);
  assert.equal(result.rejectedObservations.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0]!, /calibration space/);
});

test('a frame matching the calibration space is projected', () => {
  const { base, walkable } = map();
  base.coord.screen = [WIDTH * TILE, HEIGHT * TILE];
  const result = projectLadderAnnotation(base, annotation([{ box: tileBox(1, 1), confidence: 0.9 }]), {
    walkable,
  });
  assert.deepEqual(result.tiles.map((tile) => tile.pos), [[1, 1]]);
  assert.deepEqual(result.warnings, []);
});

test('a mismatched existing ladder grid is rejected', () => {
  const { walkable } = map();
  assert.throws(
    () => applyLadderTiles(walkable, [], new Uint8Array(4)),
    /existing ladder grid has 4 tiles/,
  );
});

test('the auto band is the agreed 0.75', () => {
  assert.equal(LADDER_AUTO_CONFIDENCE, 0.75);
});
