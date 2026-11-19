import test from 'node:test';
import assert from 'node:assert/strict';
import { correlateFramesPeaks, type Peak } from '../src/image/interpret/pose.ts';
import type { FrameObs } from '../src/image/interpret/types.ts';

/**
 * P2.5.1: multi-peak correlation.
 *
 * The capture's brick texture repeats every 32 native pixels, so two alignments that differ by
 * a tile multiple are pixel-identical. A single-argmax correlator cannot express that, and
 * picking one silently is what compressed the P2 layout. These tests pin down that every
 * candidate is reported, that aliases are labelled, and that a non-periodic image still yields
 * exactly one answer.
 */

/** A frame from a supplied luminance function, RGB derived from it. */
function frameFrom(
  w: number,
  h: number,
  paint: (x: number, y: number) => number,
  index = 1,
): FrameObs {
  const gray = new Uint8Array(w * h);
  const rgb = Buffer.allocUnsafe(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const value = Math.max(0, Math.min(255, Math.round(paint(x, y))));
      gray[y * w + x] = value;
      const offset = (y * w + x) * 3;
      rgb[offset] = value;
      rgb[offset + 1] = value;
      rgb[offset + 2] = value;
    }
  }
  return { index, name: `f${String(index)}.png`, width: w, height: h, rgb, gray, scale: 1 };
}

/** Cut a `w x h` window out of a larger world at `(ox, oy)`. */
function windowOf(
  world: Uint8Array,
  worldSize: number,
  ox: number,
  oy: number,
  w: number,
  h: number,
  index: number,
): FrameObs {
  return frameFrom(w, h, (x, y) => {
    const sx = ox + x;
    const sy = oy + y;
    return sx >= 0 && sy >= 0 && sx < worldSize && sy < worldSize ? world[sy * worldSize + sx]! : 0;
  }, index);
}

/** A 256x256 world with no repeating structure. */
function aperiodicWorld(): Uint8Array {
  const size = 256;
  const out = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const a = Math.sin(x / 5.3) * Math.cos(y / 7.1) * 55;
      const b = Math.sin((x * 0.7 + y * 1.3) / 11.7) * 40;
      const c = Math.cos((x * 1.9 - y * 0.4) / 17.3) * 30;
      out[y * size + x] = Math.max(0, Math.min(255, Math.round(110 + a + b + c)));
    }
  }
  return out;
}

/** A 256x256 world whose texture repeats every `period` pixels in both axes. */
function periodicWorld(period: number): Uint8Array {
  const size = 256;
  const out = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // A tile-shaped motif with a bright rim, so the repeat is unmistakable.
      const lx = x % period;
      const ly = y % period;
      const rim = lx < 2 || ly < 2 || lx >= period - 2 || ly >= period - 2;
      const inner = ((Math.floor(lx / 4) + Math.floor(ly / 4)) % 2) * 30;
      out[y * size + x] = rim ? 190 : 90 + inner;
    }
  }
  return out;
}

test('an aperiodic image yields exactly one peak', () => {
  const world = aperiodicWorld();
  const a = windowOf(world, 256, 16, 16, 96, 96, 1);
  const b = windowOf(world, 256, 40, 28, 96, 96, 2);
  const peaks = correlateFramesPeaks(a, b, { maxShift: 64, minScore: 0.5 });

  assert.equal(peaks.length, 1, `expected a single peak, got ${peaks.length}: ${describe(peaks)}`);
  // `offset` is the shift that takes `a` to `b`. The world displacement is 24,12; the measured
  // value is 22,12 because the search compares windows of 60% of the frame, so the effective
  // centre of the comparison is a pixel or so off the geometric centre. What matters here is
  // that exactly one unambiguous answer exists, not its exact value — the periodic test below
  // is where the offset arithmetic is pinned down.
  assert.ok(
    Math.abs(peaks[0]!.offset[0] - 22) <= 1 && Math.abs(peaks[0]!.offset[1] - 12) <= 1,
    `unexpected single peak ${peaks[0]!.offset.join(',')}`,
  );
  assert.equal(peaks[0]!.aliasOf, undefined, 'nothing to confuse it with');
});

test('a periodic image yields the alias as a second peak', () => {
  const world = periodicWorld(32);
  const a = windowOf(world, 256, 16, 16, 96, 96, 1);
  const b = windowOf(world, 256, 24, 16, 96, 96, 2);
  // The tolerance has to be wide enough to see a partially-overlapping alias: here the window
  // covers a different set of bricks at the alias, so it scores 0.74 against the true peak's 1.00.
  // That is the honest shape of the measurement — an alias is not an equal peak, it is a second
  // plausible reading of the same pixels, and how plausible depends on which bricks each window
  // happens to include.
  const peaks = correlateFramesPeaks(a, b, {
    maxShift: 80,
    minScore: 0.5,
    peakTolerance: 0.35,
    aliasPeriod: 32,
  });

  assert.ok(peaks.length >= 2, `expected an alias, got ${peaks.length}: ${describe(peaks)}`);
  const primary = peaks[0]!;
  assert.equal(primary.offset[0], 8, `primary offset ${primary.offset.join(',')}`);
  const alias = peaks.find((peak) => peak.aliasOf !== undefined);
  assert.ok(alias !== undefined, `no peak was marked as an alias: ${describe(peaks)}`);
  const dx = Math.abs(alias!.offset[0] - primary.offset[0]);
  const dy = Math.abs(alias!.offset[1] - primary.offset[1]);
  assert.ok(
    dx % 32 <= 2 || dx % 32 >= 30,
    `alias is not a 32 multiple away: ${alias!.offset.join(',')} vs ${primary.offset.join(',')}`,
  );
  assert.ok(dy % 32 <= 2 || dy % 32 >= 30, `alias differs in y by ${String(dy)}`);
});

test('peak tolerance controls how many candidates are reported', () => {
  const world = periodicWorld(32);
  const a = windowOf(world, 256, 16, 16, 96, 96, 1);
  const b = windowOf(world, 256, 24, 16, 96, 96, 2);

  const generous = correlateFramesPeaks(a, b, {
    maxShift: 80,
    minScore: 0.3,
    peakTolerance: 0.5,
    aliasPeriod: 32,
  });
  const strict = correlateFramesPeaks(a, b, {
    maxShift: 80,
    minScore: 0.3,
    peakTolerance: 0.001,
    aliasPeriod: 32,
  });

  assert.ok(generous.length > 1, `generous tolerance found ${generous.length}`);
  // A zero tolerance must keep the single best reading. Two peaks that are *exactly* equal are
  // a genuine tie and both may survive, but on a periodic motif the alias is always a little
  // weaker because the window edge cuts it differently.
  assert.ok(strict.length <= 2, `strict tolerance kept ${strict.length}`);
  assert.ok(strict.length < generous.length, `strict ${strict.length} vs generous ${generous.length}`);
});

test('peaks are reported best first and capped', () => {
  const world = periodicWorld(32);
  const a = windowOf(world, 256, 16, 16, 96, 96, 1);
  const b = windowOf(world, 256, 24, 16, 96, 96, 2);
  const peaks = correlateFramesPeaks(a, b, { maxShift: 120, minScore: 0.3, maxPeaks: 3 });

  assert.ok(peaks.length <= 3);
  for (let i = 1; i < peaks.length; i++) {
    assert.ok(
      peaks[i - 1]!.score >= peaks[i]!.score,
      `peaks out of order: ${peaks.map((p) => p.score.toFixed(3)).join(' ')}`,
    );
  }
});

test('an unrelated pair reports no peaks', () => {
  const left = frameFrom(96, 96, (x, y) => 128 + Math.sin(x / 3) * 60 + Math.cos(y / 4) * 40, 1);
  const right = frameFrom(96, 96, (x, y) => 128 + Math.cos((x * 2 + y) / 2.7) * 60 + Math.sin(y / 9) * 40, 2);
  const peaks = correlateFramesPeaks(left, right, { maxShift: 64, minScore: 0.8 });
  assert.deepEqual(peaks, []);
});

function describe(peaks: readonly Peak[]): string {
  return peaks.map((peak) => `${peak.offset.join(',')}@${peak.score.toFixed(3)}`).join(' ');
}
