import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { interpretFrames, type InterpretOutcome } from '../src/image/interpret/pipeline.ts';

/**
 * F7: the independent pixel check, measured over every pair with a reliability gate.
 *
 * The previous version sampled the 24 consecutive pairs and accepted any measurable match. On this
 * capture that reported 54.5% agreement on a layout that is in fact correct, and then — after the
 * overlap-aware measurement was introduced — reported a single 16-cell deviation at `25-27`.
 *
 * Both numbers were artefacts of the sample, and the geometry says why. A frame spans 17x13 cells and
 * the layout spans 73x55, so only 70 of 841 pairs (8.1%) share enough area for a 35% overlap at all.
 * Most pairs are physically incapable of a good measurement, and a match at 17% overlap is noise.
 *
 * Two conclusions follow, and they are the whole of F7:
 *
 * - The sample must be every pair, with unreliable pairs *excluded from the share* rather than scored.
 * - A reported deviation must come from a reliable measurement, or it accuses the layout on evidence
 *   that cannot support the accusation. `25-27` is exactly that case: at 17% overlap the triangle
 *   `23-25-27` does not close by 1.00 cell, while the layout's own triangle closes exactly. The layout
 *   is self-consistent; the pixel triangle is not. The deviation was the measurement's fault.
 *
 * Measured on this capture: 33 of 861 pairs are reliable, 32 of those agree, so agreement is 96.97%
 * and coverage 3.83%. The gates' thresholds are 95% and 3%.
 *
 * Every test here reads the same run. Enumerating 861 pairs takes about 34 seconds, and running the
 * pipeline once per assertion would spend four minutes of CPU on identical work — enough to starve the
 * timing-sensitive tests that share the suite.
 */

const DIR = process.env.TEMP + '\\mapwork\\seq';
const available = existsSync(DIR);

let cached: Promise<InterpretOutcome> | undefined;

/** The one pipeline run this file shares. */
function runOnce(): Promise<InterpretOutcome> {
  cached ??= interpretFrames({
    inputDir: DIR,
    tile: 32,
    dedupe: true,
    repairBudget: 0.02,
    safeFs: createDefaultSafeFs(DIR),
  });
  return cached;
}

test('the real capture measures 33 reliable pairs out of 861', { skip: !available }, async () => {
  const run = await runOnce();

  assert.equal(run.report.world.total_pairs, 861, 'every pair of placed frames is enumerated');
  assert.equal(run.report.world.reliable_pairs, 33, 'the reliability gate admits 33');
  assert.equal(run.report.world.total_pairs, (42 * 41) / 2, 'total is the full pair count of 42 frames');
  assert.ok(
    Math.abs(run.report.world.agreement - 0.9697) < 0.001,
    `agreement ${String(run.report.world.agreement)}`,
  );
  assert.ok(
    Math.abs(run.report.world.coverage - 0.0383) < 0.001,
    `coverage ${String(run.report.world.coverage)}`,
  );
  // Agreement is 32/33, so the coverage and the agreement describe the same sample.
  assert.equal(Math.round(run.report.world.agreement * run.report.world.reliable_pairs), 32);
});

test('the reliable graph is 23 islands and the largest holds 11 frames', { skip: !available }, async () => {
  // F8's measurement. The reliable pairs are not one connected chain: they fragment into 23 components
  // of sizes 11,3,2x7,1x14. That is why `frames_covered` is 26% while the touched set would read 67% —
  // a frame with one reliable edge is verified against a single neighbour and nothing else.
  //
  // Asserted as 11 / 42 / 0.2619, not as a pair count: reliable_pairs can legitimately vary with the
  // measurement floor, but a component of 11 has been stable across every run.
  const run = await runOnce();

  assert.equal(run.report.world.largest_reliable_component, 11, 'largest connected component');
  assert.equal(run.report.world.placed_frames, 42, 'denominator is placed frames, not all 44');
  assert.ok(
    Math.abs(run.report.world.frames_covered - 0.2619) < 0.001,
    `frames_covered ${String(run.report.world.frames_covered)}`,
  );
  // The three numbers must be consistent with each other.
  assert.equal(
    Number((run.report.world.largest_reliable_component / run.report.world.placed_frames).toFixed(4)),
    Number(run.report.world.frames_covered.toFixed(4)),
  );
  // And frame coverage must be far below the touched-set reading, which is exactly why definition A
  // would have been misleading: 28 of 42 frames are touched, 11 are chain-verified.
  assert.ok(run.report.world.frames_covered < 0.5, 'the chain spans a minority of the frames');
});

test('measurable pairs are a superset of reliable pairs', { skip: !available }, async () => {
  // The measurement floor (15% overlap) is deliberately lower than the reliability gate (35% + 0.85),
  // so the two counts describe different events: "a displacement was found" versus "it is trustworthy".
  const run = await runOnce();
  assert.ok(run.report.world.measurable_pairs >= run.report.world.reliable_pairs);
  assert.ok(run.report.world.measurable_pairs <= run.report.world.total_pairs);
  assert.equal(run.report.world.measurable_pairs, 773);
});

test('G21 fails, and the reason is frame coverage rather than agreement', { skip: !available }, async () => {
  const run = await runOnce();
  assert.equal(run.report.gates.G21, 'fail', 'the shipped verdict is a fail');

  // The other two conditions hold. Stating them proves the fail is attributable to the third rather
  // than to a measurement that regressed.
  assert.ok(run.report.world.agreement >= 0.95, `agreement ${String(run.report.world.agreement)} clears 0.95`);
  assert.ok(run.report.world.coverage >= 0.03, `coverage ${String(run.report.world.coverage)} clears 0.03`);
  assert.ok(
    run.report.world.frames_covered < 0.6,
    `frames_covered ${String(run.report.world.frames_covered)} is below 0.60`,
  );
});

test('the real capture records exactly one deviation, and it is not 25-27', { skip: !available }, async () => {
  // `25-27` was the F6 deviation. It is now excluded: 17% overlap cannot support a 16-cell claim, and
  // the layout's own triangle through 23 closes exactly while the pixel triangle misses by 1.00 cell.
  const run = await runOnce();

  assert.equal(run.report.deviations.length, 1, `deviations ${String(run.report.deviations.length)}`);
  const deviation = run.report.deviations[0]!;
  assert.equal(deviation.pair, '48-50');
  assert.deepEqual([deviation.layout[0], deviation.layout[1]], [16, -2]);
  assert.deepEqual([deviation.measured[0], deviation.measured[1]], [10, 0]);
  assert.ok(Math.abs(deviation.separation - 6.32) < 0.1, `separation ${String(deviation.separation)}`);
  assert.ok(
    !run.report.deviations.some((entry: { pair: string }) => entry.pair === '25-27'),
    'the unreliable pair must not be reported as a finding',
  );
});

test('every deviation is supported by a reliable measurement', { skip: !available }, async () => {
  // The rule F7.2 states, checked against the data rather than assumed: overlap >= 35%, score >= 0.85.
  // Carrying both numbers in the record is what makes this checkable after the run.
  const run = await runOnce();

  assert.ok(run.report.deviations.length > 0, 'the capture must have a deviation for this to mean anything');
  for (const deviation of run.report.deviations) {
    assert.ok(deviation.overlap >= 0.35, `${deviation.pair} overlap ${(deviation.overlap * 100).toFixed(0)}%`);
    assert.ok(deviation.score >= 0.85, `${deviation.pair} score ${deviation.score.toFixed(3)}`);
    assert.ok(deviation.separation > 1, `${deviation.pair} separation ${String(deviation.separation)}`);
  }
});

test('a deviation informs but never blocks G21', { skip: !available }, async () => {
  // The rule survives F8: G21 fails on frame coverage, and it fails by the same amount whether or not
  // a deviation exists. A deviation is a finding about one pair, not a gate.
  const run = await runOnce();
  assert.ok(run.report.deviations.length > 0, 'a non-empty list is required for this to mean anything');
  const failing = run.report.gates.G21 === 'fail';
  assert.ok(failing, 'the shipped verdict fails on frame coverage, not on deviations');
  // Attributable to the third condition rather than to the deviations: agreement still clears its floor.
  assert.ok(run.report.world.agreement >= 0.95);
});

test('the json carries world and deviations with the documented shape', { skip: !available }, async () => {
  const run = await runOnce();
  const json = JSON.parse(run.artifacts.json) as {
    world?: {
      agreement?: unknown;
      coverage?: unknown;
      reliable_pairs?: unknown;
      total_pairs?: unknown;
      measurable_pairs?: unknown;
      frames_covered?: unknown;
      largest_reliable_component?: unknown;
      placed_frames?: unknown;
    };
    deviations?: Array<{
      pair?: unknown;
      layout?: unknown;
      measured?: unknown;
      separation?: unknown;
      overlap?: unknown;
      score?: unknown;
    }>;
  };

  // All three reachability numbers must travel with the agreement. A reader who sees `G21: fail` and
  // 96.97% agreement without 3.83% pair coverage and 26.19% frame coverage would not know why.
  assert.ok(json.world !== undefined, 'interpret.json must carry the world block');
  assert.equal(json.world!.reliable_pairs, 33);
  assert.equal(json.world!.total_pairs, 861);
  assert.equal(json.world!.measurable_pairs, 773);
  assert.equal(typeof json.world!.agreement, 'number');
  assert.equal(typeof json.world!.coverage, 'number');
  // F8's three additions, each checked by name so a rename or omission is caught.
  assert.equal(typeof json.world!.frames_covered, 'number');
  assert.equal(json.world!.largest_reliable_component, 11);
  assert.equal(json.world!.placed_frames, 42);
  assert.equal(json.world!.frames_covered, 0.2619);

  assert.ok(Array.isArray(json.deviations), 'interpret.json must carry a deviations array');
  assert.equal(json.deviations!.length, 1);
  const entry = json.deviations![0]!;
  assert.equal(entry.pair, '48-50');
  assert.ok(Array.isArray(entry.layout) && (entry.layout as unknown[]).length === 2, 'layout is a 2-tuple');
  assert.ok(Array.isArray(entry.measured) && (entry.measured as unknown[]).length === 2, 'measured is a 2-tuple');
  assert.equal(typeof entry.separation, 'number');
  assert.equal(typeof entry.overlap, 'number');
  assert.equal(typeof entry.score, 'number');
});

test('the pipeline feeds G6 the conflict-free share, not the total', { skip: !available }, async () => {
  // M3's guard. The share G6 receives is computed inside `interpretFrames`, so it can only be checked
  // by running the pipeline and comparing the verdict against the edge data it had. With the exclusion
  // in place the four conflicting edges are dropped from the denominator and G6 reaches the middle
  // state; without it the total share is 6.33% and G6 fails.
  const run = await runOnce();
  assert.equal(run.report.conflicts.length, 1, `conflicts ${String(run.report.conflicts.length)}`);
  assert.equal(
    run.report.gates.G6,
    'pass-with-conflicts',
    'the conflict-free share must be what G6 compares; the total share would fail',
  );
});
