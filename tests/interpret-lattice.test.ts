import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyVentBrick, FLOOR_G_R, WALL_G_R } from '../src/image/interpret/classify.ts';
import { detectNativeScale, estimateLattice, NATIVE_TILE, undouble } from '../src/image/interpret/lattice.ts';

/**
 * P0: one tile definition, and a lattice that lands on the real seams.
 *
 * These tests are built on synthetic buffers with known answers, because the real
 * capture is in `%TEMP%` and a test that needs it cannot run on a fresh checkout. The
 * numbers used here come from measuring the real frames: floor `rgb(109,121,90)`,
 * wall `rgb(132,98,65)`, 2x nearest-neighbour doubling with within-block spread 0.
 */

/** A frame doubled by nearest neighbour, as the capture does. */
function doubled(
  width: number,
  height: number,
  paint: (x: number, y: number) => number,
): { gray: Uint8Array; w: number; h: number } {
  const w = width * 2;
  const h = height * 2;
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) gray[y * w + x] = paint(x >> 1, y >> 1);
  }
  return { gray, w, h };
}

test('a doubled frame is detected as scale 2 and reduced to native', () => {
  const source = doubled(40, 30, (x, y) => (x * 7 + y * 3) % 256);
  const detected = detectNativeScale(source.gray, source.w, source.h);
  assert.equal(detected.scale, 2);
  assert.deepEqual(detected.native, { w: 40, h: 30 });

  const native = undouble(source.gray, source.w, source.h);
  assert.equal(native.w, 40);
  assert.equal(native.h, 30);
  // Undoubling takes the top-left pixel, so the native image must equal the paint.
  for (let y = 0; y < 30; y++) {
    for (let x = 0; x < 40; x++) {
      assert.equal(native.gray[y * 40 + x], (x * 7 + y * 3) % 256);
    }
  }
});

test('a natural frame is not mistaken for a doubled one', () => {
  // Every pixel differs from its neighbour: no 2x2 block is constant.
  const w = 80;
  const h = 60;
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) gray[y * w + x] = (x * 131 + y * 197) % 251;
  }
  assert.equal(detectNativeScale(gray, w, h).scale, 1);
});

test('the lattice finds the tile size and the phase of a shifted grid', () => {
  // Vertical seams every 32 pixels at offset 11, horizontal every 32 at offset 5.
  // The pattern inside a cell is constant, so the only structure is the seam.
  const tile = 32;
  const phaseX = 11;
  const phaseY = 5;
  const w = 320;
  const h = 256;
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const onSeam = (x - phaseX) % tile === 0 || (y - phaseY) % tile === 0;
      // Floor is brighter than the seam, as in the real capture.
      gray[y * w + x] = onSeam ? 40 : 120;
    }
  }

  const lattice = estimateLattice(gray, w, h);
  assert.equal(lattice.tile, NATIVE_TILE, `tile=${String(lattice.tile)}`);
  // Phase comparisons are modulo the tile: -21 is the same lattice as 11.
  const mod = (value: number, base: number): number => ((value % base) + base) % base;
  assert.equal(mod(lattice.phase[0] - phaseX, tile), 0, `phaseX=${String(lattice.phase[0])}`);
  assert.equal(mod(lattice.phase[1] - phaseY, tile), 0, `phaseY=${String(lattice.phase[1])}`);
});

test('a 16 pixel stripe pattern does not become the tile size', () => {
  // 16 is the sub-harmonic: brick rows line up every 16, but a 16 pixel cell would
  // split a brick. The fundamental must win.
  const w = 320;
  const h = 256;
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const stripe = x % 16 === 0;
      const seam = x % 32 === 0;
      gray[y * w + x] = seam ? 30 : stripe ? 80 : 130;
    }
  }
  const lattice = estimateLattice(gray, w, h);
  assert.equal(lattice.tile, 32, `tile=${String(lattice.tile)}: a 16 grid would split bricks`);
});

test('a pure 16 pixel rhythm is promoted to its 32 pixel fundamental', () => {
  // A strong 16 pixel rhythm with no 32 pixel seam at all. This is the case the
  // promotion rule exists for: without it, the strongest lag (16) would become the cell
  // size and every brick would be split in two.
  const w = 320;
  const h = 256;
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      gray[y * w + x] = x % 16 === 0 ? 40 : 150;
    }
  }
  const lattice = estimateLattice(gray, w, h);
  assert.equal(lattice.tile, 32, `tile=${String(lattice.tile)}: 16 is a sub-harmonic here`);
});

test('classification separates the real floor and wall colours', () => {
  // Measured on the capture: floor rgb(109,121,90), wall rgb(132,98,65).
  const floor = Buffer.alloc(32 * 32 * 3);
  const wall = Buffer.alloc(32 * 32 * 3);
  for (let i = 0; i < 32 * 32; i++) {
    floor[i * 3] = 109;
    floor[i * 3 + 1] = 121;
    floor[i * 3 + 2] = 90;
    wall[i * 3] = 132;
    wall[i * 3 + 1] = 98;
    wall[i * 3 + 2] = 65;
  }

  const f = classifyVentBrick(floor, 32);
  const b = classifyVentBrick(wall, 32);
  assert.equal(f.label, 'floor');
  assert.equal(b.label, 'wall');
  assert.equal(f.greenShare, 1);
  assert.equal(b.greenShare, 0);
  // The decision must not sit on a knife edge: both are clearly outside the band.
  assert.ok(f.confidence > 0.3, `floor confidence ${f.confidence}`);
  assert.ok(b.confidence > 0.3, `wall confidence ${b.confidence}`);
});

test('a seam inside the core degrades the verdict instead of inventing a wall', () => {
  // The core is the central 8x8 block (12..20 for a 32 pixel cell). A seam at x=16
  // falls *inside* it, so the window is genuinely ambiguous. The verdict must reflect
  // that uncertainty rather than picking whichever side happens to be larger.
  const mixed = Buffer.alloc(32 * 32 * 3);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const floorish = x < 16;
      const offset = (y * 32 + x) * 3;
      mixed[offset] = floorish ? 109 : 132;
      mixed[offset + 1] = floorish ? 121 : 98;
      mixed[offset + 2] = floorish ? 90 : 65;
    }
  }
  const verdict = classifyVentBrick(mixed, 32);
  // Half the core is floor (+16 g-r) and half is wall (-47), so the mean is negative:
  // four pixels at -47 outweigh four at +16. The important part is that the result is
  // a hard verdict at all and that its confidence is not high — a strong claim from a
  // split window would be the failure.
  assert.ok(verdict.confidence < 0.5, `split-window confidence ${verdict.confidence}`);
});

test('a seam outside the core leaves the verdict unambiguous', () => {
  // The seam at x=4 is outside the core (12..20), so the core is pure floor.
  const cell = Buffer.alloc(32 * 32 * 3);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const floorish = x >= 4;
      const offset = (y * 32 + x) * 3;
      cell[offset] = floorish ? 109 : 132;
      cell[offset + 1] = floorish ? 121 : 98;
      cell[offset + 2] = floorish ? 90 : 65;
    }
  }
  const verdict = classifyVentBrick(cell, 32);
  assert.equal(verdict.label, 'floor', 'the core must not sample across the seam');
  assert.equal(verdict.greenShare, 1);
});

test('the dead band is between the two thresholds', () => {
  // A cell whose mean g-r is inside the band must be `unknown`.
  const mid = (FLOOR_G_R + WALL_G_R) / 2;
  const cell = Buffer.alloc(32 * 32 * 3);
  for (let i = 0; i < 32 * 32; i++) {
    // Pick rgb so that g - r is exactly the middle of the band.
    cell[i * 3] = 128;
    cell[i * 3 + 1] = 128 + mid;
    cell[i * 3 + 2] = 128;
  }
  const verdict = classifyVentBrick(cell, 32);
  assert.equal(verdict.label, 'unknown');
  assert.equal(verdict.confidence, 0);
});
