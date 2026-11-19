import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertObservationDensity,
  buildCanvas,
  canvasTiles,
  InterpretCanvasError,
  InterpretDegenerateLayoutError,
  observationDensity,
} from '../src/image/interpret/canvas.ts';

/**
 * P2.5.3: canvas bounds and observation density.
 *
 * Both exist because a canvas can be *silently* wrong. A layout compressed by periodic aliasing
 * produces a perfectly valid — just tiny — canvas, and every later stage builds on it without
 * complaint. These two checks are independent of the pose measurements, which is what gives them
 * teeth: they measure the *shape of the result*, not whether the result agrees with itself.
 */

test('a plausible canvas passes without complaint', () => {
  // Spread the poses over roughly 75x61 tiles: 2400 x 1950 pixels of union.
  const poses: Array<[number, number]> = [];
  for (let i = 0; i < 6; i++) for (let j = 0; j < 4; j++) poses.push([i * 400, j * 400]);
  const canvas = buildCanvas(poses, { w: 544, h: 416 });
  const tiles = canvasTiles(canvas);
  assert.ok(tiles.w >= 60 && tiles.h >= 50, `canvas ${tiles.w}x${tiles.h} should clear the minimum`);
});

test('a collapsed canvas is refused, not returned', () => {
  // All frames at nearly the same place: the union is one frame's footprint.
  const poses: Array<[number, number]> = [[0, 0], [8, 0], [0, 8], [8, 8]];
  assert.throws(
    () => buildCanvas(poses, { w: 544, h: 416 }),
    (error: unknown) => {
      assert.ok(error instanceof InterpretCanvasError, 'must be the canvas error');
      assert.equal(error.code, 'INTERPRET_CANVAS_TOO_SMALL');
      // The measured size travels with the error so a caller can report it.
      assert.ok(error.measured.w < 60 && error.measured.h < 50);
      assert.match(error.message, /below the 60x50 minimum/);
      return true;
    },
  );
});

test('an exploded canvas is refused too', () => {
  // One frame jumped far away: the union is enormous in both axes.
  const poses: Array<[number, number]> = [[0, 0], [100_000, 100_000]];
  assert.throws(
    () => buildCanvas(poses, { w: 544, h: 416 }),
    (error: unknown) => {
      assert.ok(error instanceof InterpretCanvasError);
      assert.equal(error.code, 'INTERPRET_CANVAS_TOO_LARGE');
      return true;
    },
  );
});

test('the bounds are configurable, and expressed in tiles', () => {
  const poses: Array<[number, number]> = [[0, 0], [64 * 20, 0]];
  // 20 tiles wide at 32 pixels is below the default 60, so the default refuses...
  assert.throws(() => buildCanvas(poses, { w: 32, h: 32 }), InterpretCanvasError);
  // ...but a caller who knows the capture is small can say so. Union width is 20*64 + 32 = 1312,
  // which is 41 tiles at tile=32.
  const canvas = buildCanvas(poses, { w: 32, h: 32 }, { minSize: { w: 10, h: 1 } });
  assert.deepEqual(canvasTiles(canvas), { w: 41, h: 1 });
});

test('a tile size other than 32 scales the bounds with it', () => {
  // 16 cells of 64 pixels is 1024 pixels: 32 tiles at tile=32, 16 at tile=64.
  const poses: Array<[number, number]> = [[0, 0], [1024 - 64, 0]];
  assert.throws(
    () => buildCanvas(poses, { w: 64, h: 64 }, { tile: 64 }),
    (error: unknown) => {
      assert.ok(error instanceof InterpretCanvasError);
      assert.equal(error.code, 'INTERPRET_CANVAS_TOO_SMALL');
      return true;
    },
  );
  const ok = buildCanvas(poses, { w: 64, h: 64 }, { tile: 32, minSize: { w: 1, h: 1 } });
  assert.equal(canvasTiles(ok, 32).w, 32);
});

test('observation density counts only observed cells', () => {
  // Five cells observed 3, 1, 2, 0, 4 times: 4 observed, 10 observations, density 2.5.
  const result = observationDensity([3, 1, 2, 0, 4]);
  assert.equal(result.observed, 4);
  assert.equal(result.observations, 10);
  assert.equal(result.density, 2.5);
});

test('the ground-truth density is inside the accepted band', () => {
  // Design document: 2656 observed cells, 3.66 observations each. A capture whose layout is
  // right lands near this, so the bound of 8 must accept it comfortably.
  const observations = 9724;
  const observed = 2656;
  assert.ok(observations / observed < 8);
  assert.doesNotThrow(() => assertObservationDensity(observations / observed));
});

test('a piled-up layout is refused with its measured density', () => {
  // What a collapsed layout produces: 630 cells carrying the same 9724 observations.
  const density = 9724 / 630;
  assert.ok(density > 8);
  assert.throws(
    () => assertObservationDensity(density),
    (error: unknown) => {
      assert.ok(error instanceof InterpretDegenerateLayoutError);
      assert.equal(error.code, 'INTERPRET_DEGENERATE_LAYOUT');
      assert.ok(Math.abs(error.density - density) < 1e-9, 'the measured density travels with the error');
      assert.match(error.message, /compressed/);
      return true;
    },
  );
});

test('the density bound is configurable', () => {
  assert.throws(() => assertObservationDensity(12, 8), InterpretDegenerateLayoutError);
  assert.doesNotThrow(() => assertObservationDensity(12, 20));
});

test('an empty observation set does not divide by zero', () => {
  const result = observationDensity([]);
  assert.equal(result.observed, 0);
  assert.equal(result.density, 0);
  assert.doesNotThrow(() => assertObservationDensity(0));
});
