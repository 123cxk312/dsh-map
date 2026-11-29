import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { interpretFrames } from '../src/image/interpret/pipeline.ts';
import { InterpretCanvasError } from '../src/image/interpret/canvas.ts';

/**
 * P2.5-fix, F1 end to end on the real capture.
 *
 * The point of `onRefused` is that a refused run must still *say something*. Before this, the
 * canvas check threw during construction, so the only observable fact about the real 70-frame
 * capture was an exception — no gates, no measured numbers, no way to write a regression test.
 *
 * These run only when the capture is present, so a fresh checkout skips them rather than failing.
 */

const DIR = process.env.TEMP + '\\mapwork\\seq';
const available = existsSync(DIR);

test('the real capture is available', { skip: !available }, () => {
  assert.ok(available);
});

test('the real capture is accepted at the default bounds', { skip: !available }, async () => {
  // P2.6's headline result: the cell-level layout produces a plausible canvas, so the production
  // defaults no longer refuse this capture. Before P2.6 the same call threw.
  const run = await interpretFrames({
    inputDir: DIR,
    tile: 32,
    dedupe: true,
    safeFs: createDefaultSafeFs(DIR),
  });
  assert.equal(run.refused, undefined, 'the capture must now be accepted');
  assert.ok(run.grid.width >= 60, `canvas width ${String(run.grid.width)}`);
  assert.ok(run.grid.height >= 40, `canvas height ${String(run.grid.height)}`);
  assert.ok(run.report.gates.G7 === 'pass', `G7 ${run.report.gates.G7}`);
});

test('onRefused: report returns measured numbers when the bounds reject the layout', { skip: !available }, async () => {
  // The diagnostic path still has to work, so it is exercised with bounds this capture cannot meet.
  // Tightening the minimum is the honest way to force a refusal: it changes the verdict without
  // changing the measurement.
  const run = await interpretFrames({
    inputDir: DIR,
    tile: 32,
    dedupe: true,
    safeFs: createDefaultSafeFs(DIR),
    canvasMin: { w: 500, h: 500 },
    onRefused: 'report',
    // Asking for textures on a refusal must not produce them: a refused layout is a diagnostic, not a map,
    // and fusing it would spend the frame pass on a result the caller can never emit.
    textures: true,
  });

  assert.ok(run.refused !== undefined, 'a 500x500 minimum must refuse this capture');
  assert.equal(run.textures, undefined, 'a refused layout is never fused');
  const refused = run.refused;
  assert.equal(refused.reason, 'CANVAS_TOO_SMALL');
  assert.ok(refused.measured.w > 0 && refused.measured.w < 500, `width ${String(refused.measured.w)}`);
  assert.ok(refused.framesPlaced > 0, `framesPlaced ${String(refused.framesPlaced)}`);
  assert.ok(refused.framesTotal >= refused.framesPlaced);

  // The gates are the real measured ones, which is the whole reason the mode exists.
  assert.equal(refused.gates.G1, 'pass');
  assert.ok(refused.metrics.observations > 0);
  assert.ok(refused.metrics.poseErrorShare >= 0 && refused.metrics.poseErrorShare <= 1);

  // A refused outcome is still a complete outcome: the artifacts exist for diagnosis.
  assert.ok(run.artifacts.gridText.length > 0);
  assert.equal(run.grid.width, run.artifacts.report.canvas.w);
  assert.equal(run.artifacts.report.extent.frames_placed, refused.framesPlaced);
});

test('onRefused: throw is the default and still fails', { skip: !available }, async () => {
  await assert.rejects(
    () =>
      interpretFrames({
        inputDir: DIR,
        tile: 32,
        dedupe: true,
        safeFs: createDefaultSafeFs(DIR),
        canvasMin: { w: 500, h: 500 },
      }),
    (error: unknown) => {
      assert.ok(error instanceof InterpretCanvasError, `got ${String(error)}`);
      assert.equal(error.code, 'INTERPRET_CANVAS_TOO_SMALL');
      return true;
    },
  );
});

test('the component sizes match the component count', { skip: !available }, async () => {
  const run = await interpretFrames({
    inputDir: DIR,
    tile: 32,
    dedupe: true,
    safeFs: createDefaultSafeFs(DIR),
  });

  const components = run.artifacts.report.components;
  assert.equal(components.basis, 'floor-only');
  assert.equal(
    components.floor_component_sizes.length,
    components.after,
    'one size per component, or the count cannot be checked',
  );
  // The sizes must describe the grid, not a placeholder: their total is the floor population.
  const total = components.floor_component_sizes.reduce((sum, size) => sum + size, 0);
  assert.ok(total > 0, `total floor cells ${String(total)}`);
  assert.equal(
    total,
    run.report.labels.floor,
    'the component sizes must account for every floor cell',
  );
  // And the largest share is the first size over the total, not an independent number.
  assert.ok(
    Math.abs(components.largest_share - components.floor_component_sizes[0]! / total) < 1e-3,
    `${String(components.largest_share)} vs ${String(components.floor_component_sizes[0]! / total)}`,
  );
  // Some cells are unobserved here, and that number is stated rather than absorbed.
  assert.equal(components.unknown_excluded, run.report.labels.unknown);
});

test('two runs produce byte-identical artifacts', { skip: !available }, async () => {
  // Determinism is independent of whether the layout is accepted: the same input must produce the
  // same bytes, or a reported number is a race rather than a measurement.
  const options = {
    inputDir: DIR,
    tile: 32,
    dedupe: true,
    safeFs: createDefaultSafeFs(DIR),
  };
  const first = await interpretFrames(options);
  const second = await interpretFrames(options);
  assert.equal(first.refused?.reason, second.refused?.reason);
  assert.deepEqual(first.report.gates, second.report.gates);
  assert.equal(first.artifacts.json, second.artifacts.json, 'report bytes must be reproducible');
  assert.equal(first.artifacts.gridText, second.artifacts.gridText, 'grid bytes must be reproducible');
  assert.deepEqual(first.artifacts.provenance, second.artifacts.provenance);
});
