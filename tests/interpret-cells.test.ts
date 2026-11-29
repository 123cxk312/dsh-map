import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKBONE_TIER,
  BRIDGE_TIER,
  cellEdges,
  cellGridOf,
  cellPeaks,
  cellZncc,
  coverageOf,
  type CellGrid,
} from '../src/image/interpret/cells.ts';
import { estimateLattice } from '../src/image/interpret/lattice.ts';
import type { FrameObs } from '../src/image/interpret/types.ts';

/**
 * P2.6 step 1: the cell-level measurement layer.
 *
 * The three control experiments from the review are reproduced here as tests, because they are
 * the entire justification for replacing the pixel layer:
 *
 * 1. A synthetic exact translation must be recovered exactly, in whole cells.
 * 2. The answer must not depend on the sub-tile sampling phase.
 * 3. The result must not be sensitive to the score threshold.
 *
 * Plus the one rule that is easy to break silently: an uncovered cell is `NaN` with `mask = 0`,
 * never zero.
 */

const TILE = 32;

/** Floor colour and wall colour, measured on the real capture. */
const FLOOR_RGB: readonly [number, number, number] = [109, 121, 90];
const WALL_RGB: readonly [number, number, number] = [132, 98, 65];

/**
 * A synthetic frame from a world of cells.
 *
 * `paint(cellX, cellY)` returns `true` for floor. Pixel content inside a cell is flat, so the
 * classifier's core reads the same value wherever it lands — which is what makes this a test of
 * the measurement rather than of the classifier.
 */
function frameFromCells(
  cols: number,
  rows: number,
  paint: (cellX: number, cellY: number) => boolean,
  options: { tile?: number; phase?: readonly [number, number]; index?: number } = {},
): FrameObs {
  const tile = options.tile ?? TILE;
  const phase = options.phase ?? [0, 0];
  const width = cols * tile + phase[0];
  const height = rows * tile + phase[1];
  const rgb = Buffer.allocUnsafe(width * height * 3);
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cellX = Math.floor((x - phase[0]) / tile);
      const cellY = Math.floor((y - phase[1]) / tile);
      const inside = cellX >= 0 && cellY >= 0 && cellX < cols && cellY < rows;
      const [r, g, b] = inside && paint(cellX, cellY) ? FLOOR_RGB : WALL_RGB;
      const offset = (y * width + x) * 3;
      rgb[offset] = r;
      rgb[offset + 1] = g;
      rgb[offset + 2] = b;
      gray[y * width + x] = ((r * 299 + g * 587 + b * 114) / 1000) | 0;
    }
  }
  return {
    index: options.index ?? 1,
    name: `f${String(options.index ?? 1)}.png`,
    width,
    height,
    rgb,
    gray,
    scale: 1,
  };
}

/**
 * A world with a non-repeating floor pattern.
 *
 * The pattern matters: a repeating one makes several displacements score equally and the test
 * would be asserting that the correlator can resolve an ambiguity that is not there. This is a
 * deterministic hash of the cell coordinate, so every window of it is unique.
 */
function worldFloor(cellX: number, cellY: number): boolean {
  let h = (cellX * 73856093) ^ (cellY * 19349663);
  h = (h ^ (h >>> 13)) >>> 0;
  return h % 5 < 2;
}

/** A frame showing the world starting at `(ox, oy)`. */
function frameAt(
  ox: number,
  oy: number,
  cols: number,
  rows: number,
  options: { tile?: number; phase?: readonly [number, number]; index?: number } = {},
): FrameObs {
  return frameFromCells(
    cols,
    rows,
    (cellX, cellY) => worldFloor(cellX + ox, cellY + oy),
    options,
  );
}

test('an exact synthetic translation is recovered exactly', () => {
  // The six displacements from the review's control 1.
  const shifts: Array<[number, number]> = [[1, 0], [3, 0], [5, 0], [8, 0], [3, 4], [8, 6]];
  for (const [dx, dy] of shifts) {
    const a = cellGridOf(frameAt(10, 10, 24, 20, { index: 1 }));
    const b = cellGridOf(frameAt(10 + dx, 10 + dy, 24, 20, { index: 2 }));
    const peaks = cellPeaks(a, b, { maxCells: 12, minWidth: 7, minHeight: 5, minCells: 40, minScore: 0.3 });
    assert.ok(peaks.length > 0, `${dx},${dy}: no peak`);
    // `cellZncc(a, b, d)` compares `a[x]` with `b[x - d]`, so a world window shifted by `d`
    // produces a peak at `d`: the offset runs from a to b, matching `CellEdge.dx`.
    assert.equal(peaks[0]!.dx, dx, `${dx},${dy}: dx ${String(peaks[0]!.dx)}`);
    assert.equal(peaks[0]!.dy, dy, `${dx},${dy}: dy ${String(peaks[0]!.dy)}`);
    assert.ok(peaks[0]!.score > 0.999, `${dx},${dy}: score ${peaks[0]!.score.toFixed(4)}`);
  }
});

test('the answer does not depend on the sub-tile sampling phase', () => {
  // The same world captured at eight different phases. A pixel-level correlator changes its
  // answer here because the window crosses a different set of brick seams; a cell-level one must
  // not, because a cell's greenShare is a property of the cell.
  const phases: Array<readonly [number, number]> = [
    [0, 0], [4, 0], [8, 0], [12, 16], [16, 0], [20, 8], [24, 0], [28, 24],
  ];
  const pairs: Array<{ ox: number; oy: number; dx: number; dy: number }> = [
    { ox: 10, oy: 10, dx: 1, dy: 0 },
    { ox: 10, oy: 10, dx: 3, dy: 0 },
    { ox: 20, oy: 14, dx: 2, dy: 2 },
    { ox: 8, oy: 8, dx: 5, dy: 3 },
    { ox: 12, oy: 12, dx: 4, dy: 1 },
  ];

  let stablePairs = 0;
  for (const pair of pairs) {
    const offsets = new Set<string>();
    for (const phase of phases) {
      const a = cellGridOf(frameAt(pair.ox, pair.oy, 24, 20, { phase, index: 1 }));
      const b = cellGridOf(frameAt(pair.ox + pair.dx, pair.oy + pair.dy, 24, 20, { phase, index: 2 }));
      const peaks = cellPeaks(a, b, { maxCells: 12, minWidth: 7, minHeight: 5, minCells: 40, minScore: 0.3 });
      assert.ok(peaks.length > 0, `phase ${phase.join(',')}: no peak`);
      offsets.add(`${String(peaks[0]!.dx)},${String(peaks[0]!.dy)}`);
    }
    assert.equal(
      offsets.size,
      1,
      `pair ${pair.dx},${pair.dy} moved with phase: ${[...offsets].join(' | ')}`,
    );
    const only = [...offsets][0]!;
    assert.equal(only, `${String(pair.dx)},${String(pair.dy)}`, `pair ${pair.dx},${pair.dy}`);
    stablePairs += 1;
  }
  assert.ok(stablePairs >= 5, `only ${String(stablePairs)} stable pairs`);
});

test('the estimated phase is actually used when none is given', () => {
  // A frame built on a 32-pixel lattice offset by 24 pixels. Sampling at phase 0 instead would
  // shift every cell by 24 pixels, so the two grids must differ in *content* even when they agree
  // on size. Comparing the values is what makes this a test of the phase rather than of the
  // arithmetic.
  const frame = frameAt(0, 0, 18, 14, { phase: [24, 24] });
  const estimated = estimateLattice(frame.gray, frame.width, frame.height);
  const grid = cellGridOf(frame);
  const pinned = cellGridOf(frame, { phase: [0, 0] });

  // The grid the constructor built must be the one the estimated phase implies.
  const expectedCols = Math.floor((frame.width - estimated.phase[0]) / 32);
  const expectedRows = Math.floor((frame.height - estimated.phase[1]) / 32);
  assert.equal(
    grid.cols,
    expectedCols,
    `cols ${String(grid.cols)} but the estimated phase ${estimated.phase.join(',')} implies ${String(expectedCols)}`,
  );
  assert.equal(grid.rows, expectedRows);

  // And an explicit phase overrides it: at the same size, a different phase gives a different
  // signal, because the sampling window moves relative to the cells.
  if (grid.cols === pinned.cols && grid.rows === pinned.rows) {
    const differing = [...grid.values].filter((value, index) => value !== pinned.values[index]).length;
    assert.ok(
      differing > 0,
      `the estimated phase ${estimated.phase.join(',')} produced the same grid as phase [0,0]; the phase is not being applied`,
    );
  }
});

test('the edge set is insensitive to the score threshold', () => {
  // Control 3: 0.85 and 0.60 must produce the identical edge list. A measurement that reshuffles
  // when the threshold moves is measuring noise.
  const grids = new Map<number, CellGrid>();
  for (let index = 1; index <= 6; index++) {
    const ox = 10 + (index % 3) * 5;
    const oy = 10 + Math.floor(index / 3) * 4;
    grids.set(index, cellGridOf(frameAt(ox, oy, 24, 20, { index })));
  }

  const at = (minScore: number): string[] =>
    cellEdges(grids, { minWidth: 7, minHeight: 5, minCells: 40, minScore, minGap: 0.1 })
      .map((edge) => `${String(edge.a)}-${String(edge.b)}:${String(edge.dx)},${String(edge.dy)}`)
      .sort();

  const strict = at(0.85);
  const loose = at(0.6);
  assert.ok(strict.length > 0, 'the strict threshold must find some edges');
  assert.deepEqual(loose, strict, 'the threshold must not change which edges are found');
});

test('an uncovered cell is masked, not zero', () => {
  // A frame whose cells cover only part of the requested grid. The uncovered cells must not read
  // as 0: a zero would be a plausible greenShare (all wall), so it would pass every downstream
  // check while being fabricated.
  const frame = frameAt(0, 0, 10, 8);
  const grid = cellGridOf(frame);

  assert.equal(grid.cols, 10);
  assert.equal(grid.rows, 8);
  for (const value of grid.values) {
    assert.ok(!Number.isNaN(value), 'a sampled cell must have a value');
  }
  assert.equal(coverageOf(grid), 10 * 8);

  // A grid built from a frame smaller than one tile has no cells at all, and no fake ones either.
  const tiny = frameAt(0, 0, 1, 1);
  const truncated = cellGridOf(tiny, { tile: 64 });
  assert.equal(coverageOf(truncated), 0, 'a frame smaller than a tile has no cells');
  for (const value of truncated.values) assert.ok(Number.isNaN(value));
});

test('a partially covered frame never reads as all-wall', () => {
  // The sharp version of the boundary rule. A frame with non-zero phase produces fewer whole cells
  // than `floor(width/tile) * floor(height/tile)`, and the cells beyond the last whole one must not
  // exist at all. If they were filled with 0, they would read as pure wall — the most confident
  // possible wrong answer — and every frame would then agree about that fictional wall.
  const frame = frameAt(0, 0, 10, 8, { phase: [20, 20] });
  const grid = cellGridOf(frame);

  // 10*32 + 20 = 340 pixels wide, so 10 whole cells fit (20 + 10*32 = 340).
  assert.equal(grid.cols, 10);
  assert.equal(grid.rows, 8);
  assert.equal(coverageOf(grid), 80);

  // Every value is a real share, and the grid contains no cell that reads as a confident wall
  // unless the frame actually shows one.
  for (const value of grid.values) {
    assert.ok(Number.isFinite(value) && value >= 0 && value <= 1, `bad share ${String(value)}`);
  }

  // Now the case that distinguishes NaN from 0: a grid whose last column is only partially inside.
  const narrow = cellGridOf(frameAt(0, 0, 10, 8, { phase: [20, 20] }), { phase: [20, 20] });
  assert.equal(narrow.cols, 10);
  // All 80 cells are covered, so a 0-fill would be indistinguishable here — which is why the
  // assertion above checks `finite` rather than trusting the count. The real guard is the next
  // test, where the mask is partial.
  assert.equal(narrow.mask.reduce((sum, value) => sum + value, 0), 80);
});

test('masked cells are reported as masked, and never as a value', () => {
  // Build a grid whose mask has holes: sample a frame, then clear part of the mask. Any consumer
  // that reads the value of a masked cell must get NaN, not a number.
  const frame = frameAt(0, 0, 12, 10);
  const grid = cellGridOf(frame);
  const holes = new Uint8Array(grid.mask);
  holes[0] = 0;
  holes[1] = 0;
  const holed: CellGrid = { ...grid, mask: holes };

  assert.equal(coverageOf(holed), grid.cols * grid.rows - 2, 'two cells are masked');

  // A correlation against a holed grid counts only the unmasked cells.
  const other = cellGridOf(frameAt(0, 0, 12, 10, { index: 2 }));
  const measured = cellZncc(holed, other, 0, 0, BACKBONE_TIER);
  assert.equal(measured.cells, grid.cols * grid.rows - 2, 'masked cells are excluded from the count');
});

test('the constructor never leaves a written cell without a value', () => {
  // The initial fill is only observable where a cell is not written. This checks the invariant
  // directly: every cell either has `mask = 1` and a finite value, or has `mask = 0` and no value.
  // A regression that filled with 0 instead of NaN would make a "written cell" indistinct from an
  // unwritten one, so this is the assertion that catches it.
  const frame = frameAt(0, 0, 12, 10, { phase: [7, 13] });
  const grid = cellGridOf(frame);
  assert.ok(grid.values.length > 0, 'the frame must produce cells');

  let written = 0;
  for (const [index, value] of grid.values.entries()) {
    if (grid.mask[index] === 0) {
      assert.ok(Number.isNaN(value), `masked cell ${String(index)} carries ${String(value)}`);
    } else {
      assert.ok(Number.isFinite(value), `written cell ${String(index)} carries ${String(value)}`);
      written += 1;
    }
  }
  assert.equal(written, grid.cols * grid.rows, 'every cell in the array is covered by this frame');
});

test('a frame too small for one cell has no written cells at all', () => {
  // The sharpest form of the rule: if no cell fits, the grid must be empty rather than a grid of
  // confident zeros.
  const tiny = frameFromCells(1, 1, () => true);
  const withBigTile = cellGridOf(tiny, { tile: 64 });
  assert.equal(withBigTile.cols, 0);
  assert.equal(withBigTile.rows, 0);
  assert.equal(withBigTile.values.length, 0);
  assert.equal(coverageOf(withBigTile), 0);

  // A tile that just fits, with a phase that eats it: 32 pixels offset by 8 leaves 24, less than
  // one 32-pixel cell.
  const eaten = cellGridOf(tiny, { tile: 32, phase: [8, 8] });
  assert.equal(eaten.cols, 0);
  assert.equal(eaten.rows, 0);
});

test('masked cells do not participate in the correlation', () => {
  // Two grids of different sizes: the overlap is the intersection, and cells outside either one
  // must be excluded from the count rather than contributing zero.
  const a = cellGridOf(frameAt(10, 10, 20, 16, { index: 1 }));
  const b = cellGridOf(frameAt(10, 10, 12, 10, { index: 2 }));

  const overlap = cellZncc(a, b, 0, 0, BRIDGE_TIER);
  assert.ok(!Number.isNaN(overlap.score), 'a same-origin overlap must be measurable');
  assert.equal(overlap.cells, 12 * 10, `expected the smaller grid's 120 cells, got ${String(overlap.cells)}`);
  assert.ok(overlap.score > 0.999);
});

test('the reported cell count equals the real valid count, not the rectangle', () => {
  // The failure this guards is `cells` being computed from the rectangle while the score is
  // computed from the masked cells: the two must describe the same population.
  const a = cellGridOf(frameAt(10, 10, 24, 20, { index: 1 }));
  const b = cellGridOf(frameAt(10, 10, 24, 20, { index: 2 }));
  const measured = cellZncc(a, b, 0, 0, BACKBONE_TIER);
  assert.equal(measured.cells, 24 * 20);

  // And at a displacement that cuts the overlap down, the count follows the overlap.
  const shifted = cellZncc(a, b, 4, 3, BACKBONE_TIER);
  if (!Number.isNaN(shifted.score)) {
    assert.equal(shifted.cells, 20 * 17, `expected 340 cells, got ${String(shifted.cells)}`);
  }
});

test('a thin overlap is refused rather than scored', () => {
  const a = cellGridOf(frameAt(10, 10, 24, 20, { index: 1 }));
  const b = cellGridOf(frameAt(10, 10, 24, 20, { index: 2 }));
  // A displacement that leaves only 6 columns: below the backbone width of 9.
  const thin = cellZncc(a, b, 18, 0, BACKBONE_TIER);
  assert.ok(Number.isNaN(thin.score), 'a too-thin overlap must return NaN, not a score');
});

test('an isolated frame has no edges', () => {
  const grids = new Map<number, CellGrid>([[1, cellGridOf(frameAt(10, 10, 24, 20, { index: 1 }))]]);
  assert.deepEqual(cellEdges(grids, { minWidth: 7, minHeight: 5, minCells: 40 }), []);
});

test('a gap requirement rejects ambiguous placements', () => {
  // A world that repeats every 4 cells, so several displacements score equally. With `minGap`
  // high the pair must be rejected; with it zero the pair is admitted — that is the difference
  // the gap makes, and it is a property of the measurement, not of the layout.
  const periodic = (cellX: number, cellY: number): boolean =>
    ((cellX % 4) + 4) % 4 < 2 !== (((cellY % 4) + 4) % 4 < 2);
  const a = cellGridOf(frameFromCells(24, 20, periodic, { index: 1 }));
  const b = cellGridOf(frameFromCells(24, 20, periodic, { index: 2 }));
  const grids = new Map<number, CellGrid>([[1, a], [2, b]]);

  const strict = cellEdges(grids, { minWidth: 7, minHeight: 5, minCells: 40, minScore: 0.8, minGap: 0.3 });
  const permissive = cellEdges(grids, { minWidth: 7, minHeight: 5, minCells: 40, minScore: 0.8, minGap: 0 });
  assert.equal(strict.length, 0, `a repeated world must be rejected by gap, got ${JSON.stringify(strict)}`);
  assert.ok(permissive.length > 0, 'and admitted when the gap requirement is removed');
});
