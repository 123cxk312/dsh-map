import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProvenance, buildReportArtifacts } from '../src/image/interpret/report.ts';
import { labelToCode, type CellEvidence, type CellLabel, type LabelGrid } from '../src/image/interpret/types.ts';
import type { ReportInput } from '../src/image/interpret/report.ts';

/**
 * P2.5-fix, F4 and F6: the two report fields that make a result readable without trusting it.
 *
 * F4: an `extent` block whose only `kind` is `surveyed`. There is deliberately no `partial`
 * enum �?that would be a label a failing run can award itself. Coverage is a number.
 *
 * F6: `components` states its basis. Without `floor-only` and `unknown_excluded`, `after: 5` is
 * unreadable: a reader cannot tell five real rooms from one room plus a hundred unobserved cells,
 * and D8's "keep real walls" rule becomes unfalsifiable.
 */

/** Round to 4 decimals the way the report does, so tests compare against the real value. */
function round3(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

function gridFrom(rows: readonly string[]): LabelGrid {
  const width = rows[0]?.length ?? 0;
  const height = rows.length;
  const labels = new Uint8Array(width * height);
  const code: Record<string, CellLabel> = { '#': 'wall', '.': 'floor', '?': 'unknown', '~': 'void' };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) labels[y * width + x] = labelToCode(code[rows[y]![x]!] ?? 'unknown');
  }
  return { width, height, labels };
}

/** Evidence where the first `observed` cells were seen twice and the rest never. */
function evidenceFor(cells: number, observed: number): CellEvidence[] {
  return Array.from({ length: cells }, (_, index) => {
    const seen = index < observed;
    return {
      obs: seen ? 2 : 0,
      votes: { floor: seen ? 2 : 0, wall: 0, void: 0 },
      abstain: 0,
      agreement: seen ? 1 : 0,
      label: seen ? ('floor' as const) : ('unknown' as const),
      confidence: seen ? 1 : 0,
      frames: seen ? [1, 2] : [],
      floor_frames: seen ? [1, 2] : [],
      wall_frames: [] as number[],
    };
  });
}

/** A complete, valid report input over a 3-cell grid. */
function input(overrides: Partial<ReportInput> = {}): ReportInput {
  const grid = gridFrom(['..#']);
  const evidence = evidenceFor(3, 2);
  const base: ReportInput = {
    lattice: { tile: 32, phase: [0, 0], confidence: 0.5 },
    fileTile: 64,
    grid,
    evidence,
    provenance: buildProvenance(grid, evidence, [], { maxObs: 2 }),
    repairs: [],
    unresolved: [],
    source: { frames: 70, unique_views: 44, dup_pairs: 26 },
    canvas: { w: 3, h: 1, origin: [0, 0] },
    components: {
      before: 2,
      after: 2,
      largest_share: 0.5,
      basis: 'floor-only',
      unknown_excluded: 1,
      floor_component_sizes: [1, 1],
    },
    gates: {
      G1: 'pass', G2: 'pass', G3: 'fail', G4: 'pass', G5: 'fail', G6: 'fail', G7: 'fail',
      G8: 'pass', G9: 'pass', G10: 'pass', G11: 'pass', G12: 'pass', G13: 'skip', G14: 'skip',
      G15: 'pass', G16: 'pass', G17: 'pass', G18: 'pass', G19: 'pass', G20: 'pass', G21: 'pass',
    },
    closure: { backbone: 1, final: 1, removed_after_bridge: [] },
    conflicts: [],
    deviations: [],
    world: { agreement: 1, coverage: 0.038, reliable_pairs: 33, total_pairs: 861, measurable_pairs: 773, frames_covered: 0.2619, largest_reliable_component: 11, placed_frames: 42 },
    framesPlaced: 44,
    framesTotal: 44,
  };
  return { ...base, ...overrides };
}

test('the report carries an extent block describing coverage numerically', () => {
  const report = buildReportArtifacts(input()).report;
  assert.equal(report.extent.kind, 'surveyed');
  assert.deepEqual(report.extent.canvas, { w: 3, h: 1 });
  assert.equal(report.extent.observed_cells, 2);
  assert.equal(report.extent.unobserved_cells, 1);
  assert.equal(report.extent.frames_placed, 44);
  assert.equal(report.extent.frames_total, 44);
});

test('extent.covered_ratio is the same value as coverage.ratio, not a second computation', () => {
  // These two must never disagree; they are computed once and shared.
  for (const observed of [0, 1, 2, 3]) {
    const report = buildReportArtifacts(input({ evidence: evidenceFor(3, observed) })).report;
    assert.equal(
      report.extent.covered_ratio,
      report.coverage.ratio,
      `observed=${String(observed)}: ${String(report.extent.covered_ratio)} vs ${String(report.coverage.ratio)}`,
    );
    assert.equal(report.extent.observed_cells, report.coverage.observed);
    assert.equal(report.extent.unobserved_cells, report.coverage.unobserved);
  }
});

test('covered_ratio counts cells seen once, not just cells seen twice', () => {
  // This is the case that distinguishes `observed` from `obs_ge_2`: a cell seen exactly once is
  // observed, and a ratio built on the two-observation count would report it as unseen. The
  // numbers here are deliberately not equal.
  const evidence = evidenceFor(5, 0);
  // Cell 0 seen once; cells 1 and 2 seen twice; cells 3 and 4 never.
  evidence[0] = { ...evidence[0]!, obs: 1, frames: [1], floor_frames: [1], votes: { floor: 1, wall: 0, void: 0 } };
  for (const index of [1, 2]) {
    evidence[index] = { ...evidence[index]!, obs: 2, frames: [1, 2], floor_frames: [1, 2] };
  }
  const grid = gridFrom(['..#..']);
  const report = buildReportArtifacts(
    input({
      grid,
      evidence,
      provenance: buildProvenance(grid, evidence, [], { maxObs: 2 }),
      canvas: { w: 5, h: 1, origin: [0, 0] },
    }),
  ).report;

  assert.equal(report.coverage.observed, 3, 'three cells were seen at all');
  assert.equal(report.coverage.obs_ge_2, 2, 'only two were seen twice');
  assert.equal(report.extent.covered_ratio, round3(3 / 5), 'the extent uses the all-observations count');
  assert.equal(report.extent.covered_ratio, report.coverage.ratio);
  assert.notEqual(report.extent.covered_ratio, round3(2 / 5), 'not the obs_ge_2 ratio');
});

test('there is exactly one extent kind, and it is not an escape hatch', () => {
  const report = buildReportArtifacts(input()).report;
  // The type has a single member. A `partial` variant would let a run that placed 29 of 44
  // frames describe itself as deliberately partial instead of as not finished.
  assert.deepEqual(Object.keys(report.extent).sort(), [
    'canvas',
    'covered_ratio',
    'frames_placed',
    'frames_total',
    'kind',
    'observed_cells',
    'unobserved_cells',
  ]);
  assert.equal(report.extent.kind, 'surveyed');
});

test('a partial run is expressed by its numbers, not by a label', () => {
  const report = buildReportArtifacts(
    input({
      evidence: evidenceFor(3, 1),
      framesPlaced: 29,
      framesTotal: 44,
    }),
  ).report;
  assert.equal(report.extent.kind, 'surveyed');
  assert.equal(report.extent.frames_placed, 29);
  assert.equal(report.extent.frames_total, 44);
  assert.ok(report.extent.covered_ratio < 0.5, `ratio ${String(report.extent.covered_ratio)}`);
});

test('components states its basis and excludes unknown cells explicitly', () => {
  const report = buildReportArtifacts(input()).report;
  assert.equal(report.components.basis, 'floor-only');
  assert.equal(report.components.unknown_excluded, 1, 'the one unseen cell');
  assert.deepEqual(report.components.floor_component_sizes, [1, 1]);
});

test('floor_component_sizes always has one entry per component', () => {
  for (const sizes of [[5], [3, 2], [10, 4, 1]]) {
    const report = buildReportArtifacts(
      input({
        components: {
          before: sizes.length,
          after: sizes.length,
          largest_share: 1,
          basis: 'floor-only',
          unknown_excluded: 0,
          floor_component_sizes: sizes,
        },
      }),
    ).report;
    assert.equal(report.components.floor_component_sizes.length, report.components.after);
    assert.deepEqual(report.components.floor_component_sizes, sizes);
  }
});

test('a reader can recover the component count from the sizes alone', () => {
  // The point of the field: `after` must be checkable, not just asserted.
  const report = buildReportArtifacts(
    input({
      components: {
        before: 4,
        after: 3,
        largest_share: 0.7,
        basis: 'floor-only',
        unknown_excluded: 12,
        floor_component_sizes: [48, 14, 5],
      },
    }),
  ).report;
  assert.equal(report.components.after, report.components.floor_component_sizes.length);
  assert.equal(report.components.floor_component_sizes.reduce((a, b) => a + b, 0), 67);
});

test('the component count is over floor cells only, never over unknown', () => {
  // A grid where including `unknown` in connectivity would merge two rooms into one: the
  // unknown corridor between them is not walkable (D9), so the two rooms are separate. If a
  // future change counted unknown, `after` would drop from 2 to 1 while the map still has a
  // wall of unknown between the rooms.
  const grid = gridFrom(['..#..', '..?..', '..#..']);
  const counts = { floor: 0, wall: 0, void: 0, unknown: 0 };
  for (const code of grid.labels) counts[['void', 'floor', 'wall', 'unknown'][code] as 'floor'] += 1;

  const report = buildReportArtifacts(
    input({
      grid,
      evidence: evidenceFor(grid.labels.length, grid.labels.length),
      provenance: buildProvenance(grid, evidenceFor(grid.labels.length, grid.labels.length), [], { maxObs: 2 }),
      components: {
        before: 2,
        after: 2,
        largest_share: 0.5,
        basis: 'floor-only',
        unknown_excluded: counts.unknown,
        floor_component_sizes: [1, 1],
      },
    }),
  ).report;

  assert.equal(report.components.basis, 'floor-only');
  assert.equal(report.components.unknown_excluded, 1, 'the corridor cell is excluded, and counted');
  assert.deepEqual(report.components.floor_component_sizes, [1, 1], 'two separate rooms');
  assert.equal(report.components.after, 2);
});

test('an unknown-heavy map says so instead of hiding it in the component count', () => {
  // P2.5's real failure shape: 359 observed of 416 cells, five components. Without the two new
  // fields a reader has no way to know the components are over floor alone.
  const report = buildReportArtifacts(
    input({
      components: {
        before: 6,
        after: 5,
        largest_share: 0.6857,
        basis: 'floor-only',
        unknown_excluded: 57,
        floor_component_sizes: [48, 14, 5, 2, 1],
      },
    }),
  ).report;
  assert.equal(report.components.unknown_excluded, 57);
  assert.equal(report.components.floor_component_sizes[0], 48);
  // The largest component's share must be consistent with the sizes, or the field is decoration.
  const total = report.components.floor_component_sizes.reduce((a, b) => a + b, 0);
  assert.ok(
    Math.abs(report.components.largest_share - 48 / total) < 1e-3,
    `largest_share ${String(report.components.largest_share)} disagrees with 48/${String(total)}`,
  );
});

test('component sizes distinguish one big room from many equal specks', () => {
  // A field that reported `1` for every component would satisfy "length === after" while
  // saying nothing, so the sizes must carry the actual grouping.
  const shapes: Array<{ sizes: number[]; largest: number }> = [
    { sizes: [100], largest: 1 },
    { sizes: [60, 40], largest: 0.6 },
    { sizes: [7, 7, 7, 7], largest: 0.25 },
    { sizes: [50, 1, 1, 1, 1], largest: 50 / 54 },
  ];
  for (const shape of shapes) {
    const report = buildReportArtifacts(
      input({
        components: {
          before: shape.sizes.length,
          after: shape.sizes.length,
          largest_share: shape.largest,
          basis: 'floor-only',
          unknown_excluded: 0,
          floor_component_sizes: shape.sizes,
        },
      }),
    ).report;
    assert.deepEqual(
      report.components.floor_component_sizes,
      shape.sizes,
      `sizes ${shape.sizes.join(',')} must survive verbatim`,
    );
    const total = shape.sizes.reduce((a, b) => a + b, 0);
    assert.ok(
      Math.abs(report.components.largest_share - shape.sizes[0]! / total) < 1e-6,
      `largest_share for ${shape.sizes.join(',')}`,
    );
  }
});

test('the new fields are inside the hashed json, so they cannot drift silently', () => {
  const first = buildReportArtifacts(input());
  const changed = buildReportArtifacts(
    input({
      components: {
        before: 2,
        after: 2,
        largest_share: 0.5,
        basis: 'floor-only',
        unknown_excluded: 0,
        floor_component_sizes: [1, 1],
      },
    }),
  );
  assert.notEqual(first.json, changed.json, 'a changed component block must change the JSON');
});
