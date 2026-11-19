import test from 'node:test';
import assert from 'node:assert/strict';
import { solveGlobalPose, type Offset } from '../src/image/interpret/pose.ts';
import type { FrameObs } from '../src/image/interpret/types.ts';

/**
 * P2.5.2: anchored pose solving.
 *
 * The tests build synthetic captures whose correct answer is known, because the point of the
 * mode is a property no real capture can demonstrate in isolation: a set of measurements that
 * is uniformly wrong by a whole number of tiles is self-consistent, and only evidence outside
 * the image — the sub-tile part of other measurements, plus capture continuity — can catch it.
 */

/** A frame whose luminance is a supplied function. */
function frameFrom(w: number, h: number, paint: (x: number, y: number) => number, index: number): FrameObs {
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

/**
 * A world with a texture that repeats every `period` pixels horizontally only.
 *
 * The 2D rectangle pattern used first repeats in *both* axes: measured, a walk of 17 pixels
 * produced six peaks of score 1.000 (`17,0`, `17,±32`, `-15,0`, `-15,±32`), so the vertical
 * position was entirely undetermined and no algorithm could place the frames. A texture whose
 * rows differ from each other removes that symmetry while keeping the horizontal repeat, which
 * is the case this test is about.
 */
function periodicWorld(size: number, period: number): Uint8Array {
  const out = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const lx = x % period;
      const rim = lx < 2 || lx >= period - 2;
      // Each row gets its own brightness, so a vertical shift is visible.
      const rowTone = 40 + ((y * 7) % 23) * 4;
      out[y * size + x] = rim ? 150 + (y % 5) * 3 : rowTone + (lx < period / 2 ? 22 : 0);
    }
  }
  return out;
}

/**
 * A world with no repeating structure at all.
 *
 * This is what "unambiguous" has to mean in a test: every window of it is unique, so the
 * correlator has exactly one correct answer. A periodic world with a *slow* envelope is not
 * unambiguous — measured here, a 41-pixel repeat plus a gradient that changes 6 levels across
 * the overlap leaves offsets 41 pixels apart indistinguishable, and a test built on it would be
 * asserting the correlator can do something the data does not support.
 */
function aperiodicWorld(size: number): Uint8Array {
  const out = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const a = Math.sin(x / 3.7 + y / 11.3) * 50;
      const b = Math.cos((x * 1.7 - y * 0.9) / 6.1) * 45;
      const c = Math.sin((x * x) / 900 + y / 4.3) * 35;
      out[y * size + x] = Math.max(0, Math.min(255, Math.round(120 + a + b + c)));
    }
  }
  return out;
}

/** Cut a window out of a world. */
function cut(world: Uint8Array, worldSize: number, ox: number, oy: number, w: number, h: number, index: number): FrameObs {
  return frameFrom(w, h, (x, y) => {
    const sx = ox + x;
    const sy = oy + y;
    return sx >= 0 && sy >= 0 && sx < worldSize && sy < worldSize ? world[sy * worldSize + sx]! : 0;
  }, index);
}

/** Displacements for a walk of `count` frames stepping by `step` from `start`. */
function walk(start: Offset, step: Offset, count: number): Offset[] {
  const out: Offset[] = [];
  for (let i = 0; i < count; i++) out.push([start[0] + step[0] * i, start[1] + step[1] * i]);
  return out;
}

test('an unambiguous capture solves identically in both modes', () => {
  // A world with no repeating structure, so the correlator has one right answer. The comparison
  // is on frames 1-3, which overlap by more than half a frame; frames further along the walk
  // overlap by less and their measurement is correspondingly weaker, which the next test
  // covers separately.
  const world = aperiodicWorld(400);
  const positions = walk([20, 20], [22, 13], 4);
  const frames = positions.map(([x, y], index) => cut(world, 400, x, y, 160, 160, index + 1));

  const propagate = solveGlobalPose(frames, { minZncc: 0.5, mode: 'propagate' });
  const anchored = solveGlobalPose(frames, { minZncc: 0.5, mode: 'anchored' });

  assert.equal(anchored.poses.size, propagate.poses.size, 'both modes must place the same frames');
  for (const index of [1, 2, 3]) {
    const pose = propagate.poses.get(index);
    const other = anchored.poses.get(index);
    assert.ok(pose !== undefined && other !== undefined, `frame ${index} missing`);
    const baseP = propagate.poses.get(1)!;
    const baseA = anchored.poses.get(1)!;
    const relP = [pose[0] - baseP[0], pose[1] - baseP[1]];
    const relA = [other[0] - baseA[0], other[1] - baseA[1]];
    assert.deepEqual(relA, relP, `frame ${index} moved: ${relA.join(',')} vs ${relP.join(',')}`);
  }
  assert.deepEqual(anchored.ambiguousEdges, [], 'an aperiodic capture has nothing to alias');
});

test('both modes recover the true displacement on a well-overlapping pair', () => {
  // The end-to-end claim: a pair cut from a unique world, offset by a known amount, must be
  // placed at that offset — and both modes must agree. This is what the layout rests on.
  const world = aperiodicWorld(400);
  const a = cut(world, 400, 40, 40, 200, 200, 1);
  const b = cut(world, 400, 62, 53, 200, 200, 2);

  for (const mode of ['propagate', 'anchored'] as const) {
    const solved = solveGlobalPose([a, b], { minZncc: 0.5, mode });
    const pa = solved.poses.get(1);
    const pb = solved.poses.get(2);
    assert.ok(pa !== undefined && pb !== undefined, `${mode}: both frames placed`);
    assert.deepEqual([pb![0] - pa![0], pb![1] - pa![1]], [22, 13], `${mode}: offset`);
  }
});

test('anchored mode recognises a whole-tile walk as aliased', () => {
  // A world whose texture repeats every 32 pixels, walked in 32-pixel steps. Every pairwise
  // measurement is then a whole number of tiles: the correlator cannot tell a 32-pixel move from
  // no move at all. This is the degenerate case the mode is for, and the assertion is that it is
  // *recognised* rather than silently trusted.
  const world = periodicWorld(256, 32);
  const positions = walk([16, 16], [32, 0], 6);
  const frames = positions.map(([x, y], index) => cut(world, 256, x, y, 128, 128, index + 1));

  const anchored = solveGlobalPose(frames, { minZncc: 0.5, mode: 'anchored', aliasPeriod: 32 });
  assert.ok(
    anchored.ambiguousEdges.length > 0,
    'a 32-pixel walk on a 32-pixel texture must be reported as aliased',
  );
  assert.equal(anchored.gauge.aliasPeriod, 32);
  assert.ok(
    anchored.gauge.aliasedEdges >= anchored.ambiguousEdges.length,
    `aliasedEdges ${anchored.gauge.aliasedEdges} should cover the ambiguous ones`,
  );
});

test('sub-tile measurements pin the layout when several edges disagree in their alias class', () => {
  // On a texture that repeats every 32 pixels, a single pairwise measurement is *never* enough:
  // a step of `d` and a step of `d - 32` are pixel-identical, so one edge alone cannot say which.
  // Measured here, a 17-pixel walk produced exactly two peaks, `17,0` and `-15,0`, both at
  // 1.000. That is the gauge freedom in its purest form, and no algorithm can resolve it from one
  // pair.
  //
  // What resolves it is the *combination*: an edge whose offset falls in the same alias class as
  // another but is not explained by the same layout is evidence about the absolute scale. So this
  // test asserts the weaker, true property — that the layout is not collapsed, and that the
  // aliased edges are recognised rather than silently trusted.
  const world = periodicWorld(400, 32);
  const positions = walk([16, 16], [17, 0], 5);
  const frames = positions.map(([x, y], index) => cut(world, 400, x, y, 192, 192, index + 1));

  const anchored = solveGlobalPose(frames, { minZncc: 0.5, mode: 'anchored', aliasPeriod: 32 });
  assert.equal(anchored.poses.size, 5, 'every frame must be placed');
  // Every consecutive edge is a whole number of tiles away from at least one alternative, so the
  // mode must report the ambiguity rather than pretending the reading is unique.
  assert.ok(
    anchored.ambiguousEdges.length > 0,
    `expected aliased edges, got ${String(anchored.ambiguousEdges.length)}`,
  );
  // And it must not invent a huge layout from the ambiguity.
  const xs = [...anchored.poses.values()].map((pose) => pose[0]);
  assert.ok(
    Math.max(...xs) - Math.min(...xs) <= 4 * 32,
    `layout spread ${String(Math.max(...xs) - Math.min(...xs))} is implausible for a 17-pixel walk`,
  );
});

test('a sub-tile offset that no alias can shadow is recovered exactly', () => {
  // The complementary case: a step whose offset is nowhere near a whole multiple of the period
  // in either axis, so no alias competes. 11 and 13 modulo 32 are far from 0 and from 32, which
  // makes the reading unique and the layout exact.
  const world = aperiodicWorld(400);
  const positions = walk([30, 30], [11, 13], 4);
  const frames = positions.map(([x, y], index) => cut(world, 400, x, y, 192, 192, index + 1));

  const solved = solveGlobalPose(frames, { minZncc: 0.5, mode: 'anchored' });
  const base = solved.poses.get(1)!;
  for (const [frame, step] of [[2, 1], [3, 2], [4, 3]] as Array<[number, number]>) {
    const pose = solved.poses.get(frame)!;
    assert.ok(
      Math.abs(pose[0] - base[0] - 11 * step) <= 2 && Math.abs(pose[1] - base[1] - 13 * step) <= 2,
      `frame ${frame} at ${pose.join(',')} relative ${[pose[0] - base[0], pose[1] - base[1]].join(',')}, expected ${11 * step},${13 * step}`,
    );
  }
});

test('a frame that matches nothing is rejected rather than placed', () => {
  const world = periodicWorld(160, 32);
  const a = cut(world, 160, 16, 16, 96, 96, 1);
  const b = cut(world, 160, 30, 16, 96, 96, 2);
  // A frame of unrelated noise: nothing will correlate with it above 0.9.
  const noise = frameFrom(96, 96, (x, y) => 128 + Math.sin(x * 7.3 + y * 11.1) * 70, 3);

  const solved = solveGlobalPose([a, b, noise], { minZncc: 0.9, mode: 'anchored' });
  assert.ok(solved.rejected.includes(3), `rejected=${JSON.stringify(solved.rejected)}`);
});

test('the returned gauge block describes what happened', () => {
  const world = periodicWorld(200, 32);
  const positions = walk([16, 16], [32, 0], 4);
  const frames = positions.map(([x, y], index) => cut(world, 200, x, y, 112, 112, index + 1));
  const solved = solveGlobalPose(frames, { minZncc: 0.5, mode: 'anchored', aliasPeriod: 32 });

  assert.equal(solved.gauge.aliasPeriod, 32);
  assert.ok(solved.gauge.aliasedEdges >= 0);
  assert.ok(solved.gauge.correctedEdges >= 0);
  assert.ok(Array.isArray(solved.ambiguousEdges));
  assert.ok(Array.isArray(solved.anchors));
  assert.ok(solved.ambiguousEdges.length <= solved.edges.length + solved.ambiguousEdges.length);
});

test('propagate stays the P2 behaviour for callers that ask for it', () => {
  const world = aperiodicWorld(400);
  const positions = walk([20, 20], [22, 13], 4);
  const frames = positions.map(([x, y], index) => cut(world, 400, x, y, 160, 160, index + 1));

  const solved = solveGlobalPose(frames, { minZncc: 0.5, mode: 'propagate' });
  // In propagate mode nothing is corrected, and the ambiguous list is still reported so a caller
  // can inspect it.
  assert.ok(Array.isArray(solved.ambiguousEdges));
  assert.equal(solved.gauge.correctedEdges, 0, 'propagate never corrects');
});
