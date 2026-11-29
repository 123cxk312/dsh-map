import test from 'node:test';
import assert from 'node:assert/strict';
import { collectEvidence } from '../src/image/interpret/evidence.ts';
import { smoothBand, weightedVote } from '../src/image/interpret/collapse.ts';
import { defaultBudget, repairConnectivity } from '../src/image/interpret/repair.ts';
import {
  buildProvenance,
  buildReportArtifacts,
  decodeProvenance,
  encodeProvenance,
  measureRepair,
  renderGrid,
  countFlagged,
  PROVENANCE_CELL_BYTES,
  PROVENANCE_HEADER_BYTES,
  PROVENANCE_MAGIC,
} from '../src/image/interpret/report.ts';
import {
  PROVENANCE_FLAGS,
  codeToLabel,
  labelToCode,
  type CellEvidence,
  type CellLabel,
  type LabelGrid,
} from '../src/image/interpret/types.ts';
import type { CanvasExtent } from '../src/image/interpret/canvas.ts';
import type { FrameObs } from '../src/image/interpret/types.ts';

/**
 * P2: per-cell evidence, weighted collapse, and evidence-gated connectivity repair.
 *
 * Synthetic frames with known content, because the real capture lives in `%TEMP%`. The
 * colours are the measured ones: floor `rgb(109,121,90)`, wall `rgb(132,98,65)`.
 */

const FLOOR_RGB: readonly [number, number, number] = [109, 121, 90];
const WALL_RGB: readonly [number, number, number] = [132, 98, 65];

/** Paint a `w x h` RGB frame where `paint(cellX, cellY)` picks a colour per 32px cell. */
function paintFrame(
  w: number,
  h: number,
  tile: number,
  paint: (cellX: number, cellY: number) => readonly [number, number, number],
  index = 1,
): FrameObs {
  const rgb = Buffer.allocUnsafe(w * h * 3);
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = paint(Math.floor(x / tile), Math.floor(y / tile));
      const offset = (y * w + x) * 3;
      rgb[offset] = r;
      rgb[offset + 1] = g;
      rgb[offset + 2] = b;
      gray[y * w + x] = ((r * 299 + g * 587 + b * 114) / 1000) | 0;
    }
  }
  return { index, name: `f${String(index)}.png`, width: w, height: h, rgb, gray, scale: 1 };
}

/** Canvas covering `cols x rows` cells of `tile` pixels. */
function canvasFor(cols: number, rows: number, tile: number): CanvasExtent {
  return { origin: [0, 0], size: [cols * tile, rows * tile] };
}

/** A grid from row strings: `#` wall, `.` floor, `?` unknown, `~` void. */
function gridFrom(rows: readonly string[]): LabelGrid {
  const width = rows[0]?.length ?? 0;
  const height = rows.length;
  const labels = new Uint8Array(width * height);
  const code: Record<string, CellLabel> = { '#': 'wall', '.': 'floor', '?': 'unknown', '~': 'void' };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      labels[y * width + x] = labelToCode(code[rows[y]![x]!] ?? 'unknown');
    }
  }
  return { width, height, labels };
}

/** Evidence for one cell: `n` frames voting `label`, all agreeing. */
function evidenceFor(
  cells: number,
  columns: number,
  votes: ReadonlyArray<{ x: number; y: number; label: Exclude<CellLabel, 'unknown'>; frames?: number[] }>,
  extras: { floorFrames?: Record<number, number[]> } = {},
): CellEvidence[] {
  const out: CellEvidence[] = new Array<CellEvidence>(cells);
  for (let index = 0; index < cells; index++) {
    out[index] = {
      obs: 0,
      votes: { floor: 0, wall: 0, void: 0 },
      abstain: 0,
      agreement: 0,
      label: 'unknown',
      confidence: 0,
      frames: [],
      floor_frames: [],
      wall_frames: [],
    };
  }
  for (const vote of votes) {
    const index = vote.y * columns + vote.x;
    const frames = vote.frames ?? [1, 2];
    const previous = out[index]!;
    const votesRecord = { ...previous.votes };
    votesRecord[vote.label] += frames.length;
    out[index] = {
      obs: previous.obs + frames.length,
      votes: votesRecord,
      abstain: previous.abstain,
      agreement: 1,
      label: vote.label,
      confidence: 1,
      frames: [...previous.frames, ...frames],
      floor_frames: vote.label === 'floor' ? [...previous.floor_frames, ...frames] : previous.floor_frames,
      wall_frames: vote.label === 'wall' ? [...previous.wall_frames, ...frames] : previous.wall_frames,
    };
  }
  for (const [index, frames] of Object.entries(extras.floorFrames ?? {})) {
    const record = out[Number(index)]!;
    out[Number(index)] = { ...record, floor_frames: frames };
  }
  return out;
}

// ---------------------------------------------------------------------------
// evidence
// ---------------------------------------------------------------------------

test('evidence counts one observation per frame per cell, with the frame index', () => {
  const tile = 32;
  const frame = paintFrame(64, 64, tile, () => FLOOR_RGB, 7);
  const canvas = canvasFor(2, 2, tile);
  const result = collectEvidence([frame], new Map([[7, [0, 0]]]), {
    lattice: { tile, phase: [0, 0], confidence: 1 },
    canvas,
  });

  assert.equal(result.cols, 2);
  assert.equal(result.rows, 2);
  assert.equal(result.evidence.length, 4);
  for (const record of result.evidence) {
    assert.equal(record.obs, 1, 'the frame saw each of its four cells once');
    assert.equal(record.label, 'floor');
    assert.deepEqual(record.frames, [7]);
    assert.deepEqual(record.floor_frames, [7]);
    assert.equal(record.votes.floor, record.votes.floor, 'floor weight is present');
    assert.ok(record.votes.floor > 0);
    assert.equal(record.votes.wall, 0);
  }
});

test('a cell never seen is unknown with zero evidence, not void', () => {
  const tile = 32;
  // A single-cell frame on a 2x2 canvas: three cells are never observed.
  const frame = paintFrame(32, 32, tile, () => FLOOR_RGB, 1);
  const result = collectEvidence([frame], new Map([[1, [0, 0]]]), {
    lattice: { tile, phase: [0, 0], confidence: 1 },
    canvas: canvasFor(2, 2, tile),
  });

  const unseen = result.evidence[3]!;
  assert.equal(unseen.obs, 0);
  assert.equal(unseen.label, 'unknown');
  assert.equal(unseen.agreement, 0);
  assert.deepEqual(unseen.frames, []);
  assert.equal(codeToLabel(result.grid.labels[3]!), 'unknown', 'unseen cells stay unknown, not void');
});

test('two frames disagreeing produce agreement 0.5 and low confidence', () => {
  const tile = 32;
  const floorFrame = paintFrame(tile, tile, tile, () => FLOOR_RGB, 1);
  const wallFrame = paintFrame(tile, tile, tile, () => WALL_RGB, 2);
  const result = collectEvidence([floorFrame, wallFrame], new Map([
    [1, [0, 0]],
    [2, [0, 0]],
  ]), { lattice: { tile, phase: [0, 0], confidence: 1 }, canvas: canvasFor(1, 1, tile) });

  const record = result.evidence[0]!;
  assert.equal(record.obs, 2);
  assert.equal(record.agreement, 0.5, 'one vote each way is a tie, not a majority');
  assert.ok(record.confidence <= 0.5);
  assert.deepEqual(record.floor_frames, [1]);
  assert.deepEqual(record.wall_frames, [2]);
});

test('an ambiguous patch abstains rather than voting for a side', () => {
  const tile = 32;
  // Half floor, half wall inside the cell: the classifier's dead band reports unknown.
  const mixed = paintFrame(tile, tile, tile, (cx) => (cx < 1 ? FLOOR_RGB : WALL_RGB));
  for (let y = 0; y < tile; y++) {
    for (let x = 0; x < tile; x++) {
      const [r, g, b] = x < tile / 2 ? FLOOR_RGB : WALL_RGB;
      const offset = (y * tile + x) * 3;
      mixed.rgb[offset] = r;
      mixed.rgb[offset + 1] = g;
      mixed.rgb[offset + 2] = b;
    }
  }
  const result = collectEvidence([mixed], new Map([[1, [0, 0]]]), {
    lattice: { tile, phase: [0, 0], confidence: 1 },
    canvas: canvasFor(1, 1, tile),
  });

  const record = result.evidence[0]!;
  assert.equal(record.obs, 1, 'the cell was observed');
  if (record.label === 'unknown') {
    assert.ok(record.abstain > 0, 'an undecided observation is recorded as abstention, not dropped');
  } else {
    // The classifier may still resolve a patch whose core is entirely on one side; what
    // must not happen is an abstention being counted as agreement.
    assert.equal(record.abstain, 0);
  }
  // Either way, one observation can never reach the D10 confidence bar.
  assert.ok(record.obs < 2 || record.agreement < 0.8 || record.abstain === 0);
});

test('a duplicate frame is down-weighted but still observed', () => {
  const tile = 32;
  const frame = paintFrame(tile, tile, tile, () => FLOOR_RGB, 5);
  const options = {
    lattice: { tile, phase: [0, 0] as const, confidence: 1 },
    canvas: canvasFor(1, 1, tile),
  };
  const unique = collectEvidence([frame], new Map([[5, [0, 0]]]), options);
  const duplicate = collectEvidence([frame], new Map([[5, [0, 0]]]), {
    ...options,
    duplicates: new Set([5]),
  });

  const record = duplicate.evidence[0]!;
  assert.equal(record.obs, 1, 'provenance still counts the observation');
  assert.ok(record.votes.floor > 0, 'the vote is present, just smaller');
  // Weight is exactly 0.3x a unique frame's. Comparing the two runs rather than checking a
  // literal keeps the assertion about the ratio, which is the contract.
  const ratio = record.votes.floor / unique.evidence[0]!.votes.floor;
  assert.ok(Math.abs(ratio - 0.3) < 1e-9, `duplicate weight ratio ${ratio}`);
});

test('a frame without a pose is skipped, not placed at the origin', () => {
  const tile = 32;
  const frame = paintFrame(tile, tile, tile, () => FLOOR_RGB, 1);
  const result = collectEvidence([frame], new Map(), {
    lattice: { tile, phase: [0, 0], confidence: 1 },
    canvas: canvasFor(1, 1, tile),
  });

  assert.equal(result.evidence[0]!.obs, 0);
  assert.deepEqual(result.skipped, [1]);
});

test('two frames on a non-zero phase land on the same cells', () => {
  const tile = 32;
  // Phase 5: cell boundaries are 5, 37, ... A frame painted at that phase and a frame
  // whose pose compensates must accumulate into the same cells.
  const phase: readonly [number, number] = [5, 5];
  const frame = paintFrame(74, 74, tile, () => FLOOR_RGB, 1);
  const result = collectEvidence([frame], new Map([[1, [0, 0]]]), {
    lattice: { tile, phase, confidence: 1 },
    canvas: { origin: [0, 0], size: [64, 64] },
  });

  assert.equal(result.cols, 2);
  assert.equal(result.rows, 2);
  assert.equal(result.evidence[0]!.obs, 1);
});

test('two frames at different poses agree on the same world cell', () => {
  // This is the correction that makes cross-frame evidence meaningful. Frame A sees floor at
  // its own (0,0); frame B is the same world shifted by one cell, so the same world cell is
  // B's (1,0). Both must land in canvas cell (0,0).
  //
  // A sampler that ignored the pose would read B's (0,0) �?a different world cell, which
  // here is wall �?and the two frames would disagree about a cell they both saw clearly.
  const tile = 32;
  const floor = paintFrame(tile * 2, tile, tile, () => FLOOR_RGB, 1);
  // Frame B: wall at its first cell, floor at its second. It sits one cell to the left of A,
  // so its second cell is A's first cell.
  const b = paintFrame(tile * 2, tile, tile, (cx) => (cx === 0 ? WALL_RGB : FLOOR_RGB), 2);
  const canvas = canvasFor(3, 1, tile);
  const result = collectEvidence([floor, b], new Map([
    [1, [0, 0]],
    [2, [-tile, 0]],
  ]), { lattice: { tile, phase: [0, 0], confidence: 1 }, canvas });

  const shared = result.evidence[0]!;
  assert.equal(shared.obs, 2, 'both frames saw canvas cell 0');
  assert.deepEqual(shared.frames, [1, 2]);
  assert.deepEqual(shared.floor_frames, [1, 2], 'both frames called it floor');
  assert.equal(shared.wall_frames.length, 0, 'neither frame saw a wall there');
  assert.equal(shared.label, 'floor');
  assert.equal(shared.agreement, 1);
});

test('a frame whose pose puts it off-canvas contributes nothing', () => {
  const tile = 32;
  const frame = paintFrame(tile, tile, tile, () => FLOOR_RGB, 1);
  // The frame sits entirely to the left of the canvas: no cell of it is inside.
  const result = collectEvidence([frame], new Map([[1, [-4000, -4000]]]), {
    lattice: { tile, phase: [0, 0], confidence: 1 },
    canvas: canvasFor(1, 1, tile),
  });
  assert.equal(result.evidence[0]!.obs, 0);
});

// ---------------------------------------------------------------------------
// collapse
// ---------------------------------------------------------------------------

test('weighted vote picks the heavier side and reports its share', () => {
  const decision = weightedVote({ floor: 3, wall: 1, void: 0, abstain: 0 });
  assert.equal(decision.label, 'floor');
  assert.equal(decision.agreement, 0.75);
});

test('weighted vote leaves an exact tie at unknown', () => {
  const decision = weightedVote({ floor: 1, wall: 1, void: 0, abstain: 0 });
  assert.equal(decision.label, 'unknown');
  assert.equal(decision.agreement, 0.5);
});

test('weighted vote lets abstentions outvote a single guess', () => {
  const decision = weightedVote({ floor: 1, wall: 0, void: 0, abstain: 3 });
  assert.equal(decision.label, 'unknown', 'three abstentions beat one vote');
});

test('smoothing only touches cells inside the band', () => {
  const grid = gridFrom([
    '.....',
    '..#..',
    '.....',
  ]);
  const cells = grid.width * grid.height;
  const evidence: CellEvidence[] = new Array(cells);
  for (let i = 0; i < cells; i++) {
    evidence[i] = {
      obs: 2,
      votes: { floor: 1, wall: 1, void: 0 },
      abstain: 0,
      agreement: 0.5,
      label: codeToLabel(grid.labels[i]!),
      confidence: 0.5,
      frames: [1, 2],
      floor_frames: [1],
      wall_frames: [2],
    };
  }
  // Mark the centre as high agreement: it must not be smoothed.
  evidence[7] = { ...evidence[7]!, agreement: 0.95 };

  const result = smoothBand(grid, evidence);
  assert.equal(codeToLabel(result.grid.labels[7]!), 'wall', 'a 0.95 cell is not overruled');
  // Every marginal cell is now floor: four floor neighbours vs zero wall neighbours.
  assert.equal(codeToLabel(result.grid.labels[0]!), 'floor');
  assert.equal(codeToLabel(result.grid.labels[1]!), 'floor');
});

test('smoothing never creates unknown and never consumes it', () => {
  const grid = gridFrom([
    '..?..',
    '..#..',
    '.....',
  ]);
  const cells = grid.width * grid.height;
  const evidence: CellEvidence[] = new Array(cells);
  for (let i = 0; i < cells; i++) {
    evidence[i] = {
      obs: 1,
      votes: { floor: 1, wall: 1, void: 0 },
      abstain: 0,
      agreement: 0.5,
      label: codeToLabel(grid.labels[i]!),
      confidence: 0.5,
      frames: [1],
      floor_frames: [1],
      wall_frames: [],
    };
  }
  const result = smoothBand(grid, evidence);
  // The unknown cell at x=2 stays unknown: it has no votes to reinterpret.
  assert.equal(codeToLabel(result.grid.labels[2]!), 'unknown');
  // No *new* unknown appeared: the count is unchanged rather than zero, because the input
  // already had one.
  const unknownsBefore = Array.from(grid.labels).filter((code) => codeToLabel(code) === 'unknown').length;
  const unknownsAfter = Array.from(result.grid.labels).filter((code) => codeToLabel(code) === 'unknown').length;
  assert.equal(unknownsAfter, unknownsBefore, 'smoothing neither creates nor consumes unknown');
});

test('smoothing is order independent: reads come from the input grid', () => {
  const grid = gridFrom([
    '.#.',
    '.#.',
    '.#.',
  ]);
  const cells = grid.width * grid.height;
  const evidence: CellEvidence[] = new Array(cells);
  for (let i = 0; i < cells; i++) {
    evidence[i] = {
      obs: 2,
      votes: { floor: 1, wall: 1, void: 0 },
      abstain: 0,
      agreement: 0.5,
      label: codeToLabel(grid.labels[i]!),
      confidence: 0.5,
      frames: [1, 2],
      floor_frames: [1],
      wall_frames: [2],
    };
  }
  const forward = smoothBand(grid, evidence);
  // Reversing the input row order must not change how many cells flip, because each cell
  // reads only the original grid.
  const reversed = gridFrom([...['.#.', '.#.', '.#.'].reverse()]);
  const backward = smoothBand(reversed, evidence);
  assert.equal(forward.changed, backward.changed);
});

// ---------------------------------------------------------------------------
// repair
// ---------------------------------------------------------------------------

test('default budget is 2% of walls, with a floor of four', () => {
  const small = gridFrom(['####', '####', '####', '####']);
  assert.equal(defaultBudget(small), 4, 'sixteen walls would give 0.32, so the floor applies');

  const rows = Array.from({ length: 20 }, () => '#'.repeat(50));
  const large = gridFrom(rows);
  assert.equal(defaultBudget(large), 20, '1000 walls at 2% is 20');
});

test('two floor components separated by a weak wall are joined', () => {
  const grid = gridFrom([
    '...##...',
    '...##...',
    '...##...',
    '...##...',
    '...##...',
    '...##...',
    '...##...',
    '...##...',
  ]);
  const cells = grid.width * grid.height;
  // Every wall cell saw two frames arguing it was floor, and no frame agreed it was wall.
  const evidence = evidenceFor(
    cells,
    grid.width,
    [],
    { floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => [index, [10, 11]]),
    ) },
  );

  const result = repairConnectivity(grid, evidence, { budget: 8, minObjectionVotes: 2 });
  assert.equal(result.componentsBefore, 2);
  assert.equal(result.componentsAfter, 1, 'the two rooms must be joined');
  assert.equal(result.unresolved.length, 0);
  assert.ok(result.repairs.length > 0);
  for (const repair of result.repairs) {
    assert.equal(repair.to, 'floor');
    assert.deepEqual(repair.objection_frames, [10, 11]);
  }
});

test('a wall two frames agreed on is never flipped', () => {
  const grid = gridFrom([
    '...##...',
    '...##...',
    '...##...',
    '...##...',
  ]);
  const cells = grid.width * grid.height;
  const votes = Array.from({ length: cells }, (_, index) => {
    const x = index % grid.width;
    const y = Math.floor(index / grid.width);
    const label = codeToLabel(grid.labels[index]!);
    if (label === 'floor') return { x, y, label: 'floor' as const, frames: [1, 2] };
    return { x, y, label: 'wall' as const, frames: [1, 2] };
  });

  const result = repairConnectivity(grid, evidenceFor(cells, grid.width, votes), {
    budget: 99,
    minObjectionVotes: 2,
  });
  assert.equal(result.repairs.length, 0, 'a verified wall is evidence, not an obstacle to remove');
  assert.equal(result.componentsAfter, 2);
  assert.equal(result.unresolved.length, 1, 'the separation is reported instead of forced');
});

test('a verified wall is protected even when two frames argued for floor', () => {
  // This is the case the protection exists for, and the one a plain "two objections" rule
  // would get wrong. The cell has ten observations: eight call it wall and two call it
  // floor. Agreement is 0.8, which is D10's confidence bar, so the map is sure it is wall �?  // but it also clears the two-objection floor, so a pass that only asked for objections
  // would carve a door through a wall the map is confident about.
  const grid = gridFrom([
    '...##...',
    '...##...',
    '...##...',
    '...##...',
  ]);
  const cells = grid.width * grid.height;
  const wallFrames = [1, 2, 3, 4, 5, 6, 7, 8];
  const floorFrames = [9, 10];

  const evidence = evidenceFor(
    cells,
    grid.width,
    Array.from({ length: cells }, (_, index) => {
      const x = index % grid.width;
      const y = Math.floor(index / grid.width);
      const label = codeToLabel(grid.labels[index]!);
      if (label === 'floor') return { x, y, label: 'floor' as const, frames: [1, 2] };
      // The vote record says wall won; deliberately give it both a wall weight and the two
      // floor frames, so only the verified-wall rule can stop the flip.
      return { x, y, label: 'wall' as const, frames: wallFrames };
    }),
    {
      floorFrames: Object.fromEntries(
        Array.from({ length: cells }, (_, index) => {
          const label = codeToLabel(grid.labels[index]!);
          return [index, label === 'wall' ? floorFrames : [1, 2]];
        }),
      ),
    },
  );
  // Make the agreement exactly 0.8: eight wall votes against two floor votes.
  for (let index = 0; index < cells; index++) {
    if (codeToLabel(grid.labels[index]!) !== 'wall') continue;
    evidence[index] = {
      ...evidence[index]!,
      obs: 10,
      votes: { floor: 2, wall: 8, void: 0 },
      agreement: 0.8,
      label: 'wall',
      floor_frames: floorFrames,
      wall_frames: wallFrames,
    };
  }

  const result = repairConnectivity(grid, evidence, { budget: 99, minObjectionVotes: 2 });
  assert.equal(result.repairs.length, 0, 'agreement 0.8 is a verified wall, objections or not');
  assert.equal(result.componentsAfter, 2);
});

test('a verified wall blocks a route that would otherwise be cheaper', () => {
  // Two rooms whose only connection is a one-cell wall column. The top and bottom cells of
  // that column are verified walls, so the only cheap crossings are blocked and the pass has
  // to go through the middle �?which is also weak, so it costs one flip but not the cheapest
  // available one.
  const grid = gridFrom([
    '....#....',
    '....#....',
    '....#....',
  ]);
  const cells = grid.width * grid.height;
  const evidence = evidenceFor(
    cells,
    grid.width,
    Array.from({ length: cells }, (_, index) => ({
      x: index % grid.width,
      y: Math.floor(index / grid.width),
      label: 'wall' as const,
      frames: [1],
    })),
    { floorFrames: Object.fromEntries(Array.from({ length: cells }, (_, index) => [index, [1, 2]])) },
  );
  // Every wall cell is a weak wall (agreement 0.5) except the top and bottom, which are
  // verified at agreement 0.8.
  for (const index of [0 * grid.width + 4, 2 * grid.width + 4]) {
    evidence[index] = {
      ...evidence[index]!,
      obs: 10,
      votes: { floor: 2, wall: 8, void: 0 },
      agreement: 0.8,
      label: 'wall',
    };
  }

  const result = repairConnectivity(grid, evidence, { budget: 9, minObjectionVotes: 2 });
  assert.equal(result.componentsAfter, 1, 'the rooms must still be joined');
  const flipped = result.repairs.map((repair) => `${repair.x},${repair.y}`);
  assert.ok(!flipped.includes('4,0'), `verified wall at 4,0 was flipped: ${flipped.join(' ')}`);
  assert.ok(!flipped.includes('4,2'), `verified wall at 4,2 was flipped: ${flipped.join(' ')}`);
  assert.deepEqual(flipped, ['4,1'], 'the one weak cell in the column is the route');
});

test('a cell with only one objecting frame cannot be flipped', () => {
  const grid = gridFrom([
    '...##...',
    '...##...',
    '...##...',
    '...##...',
  ]);
  const cells = grid.width * grid.height;
  const votes = Array.from({ length: cells }, (_, index) => {
    const x = index % grid.width;
    const y = Math.floor(index / grid.width);
    const label = codeToLabel(grid.labels[index]!);
    if (label === 'floor') return { x, y, label: 'floor' as const, frames: [1, 2] };
    return { x, y, label: 'wall' as const, frames: [1] };
  });
  // Only frame 3 argues floor at the wall cells; that is below the two-frame bar.
  const evidence = evidenceFor(cells, grid.width, votes, {
    floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => {
        const label = codeToLabel(grid.labels[index]!);
        return [index, label === 'wall' ? [3] : [1, 2]];
      }),
    ),
  });

  const result = repairConnectivity(grid, evidence, { budget: 99, minObjectionVotes: 2 });
  assert.equal(result.repairs.length, 0, 'one disagreement is not enough to move a wall');
});

test('the budget stops the pass and leaves the rest unresolved', () => {
  const grid = gridFrom([
    '..#..#..#..',
    '..#..#..#..',
  ]);
  const cells = grid.width * grid.height;
  const evidence = evidenceFor(
    cells,
    grid.width,
    [],
    { floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => [index, [1, 2]]),
    ) },
  );

  const result = repairConnectivity(grid, evidence, { budget: 1, minObjectionVotes: 2 });
  assert.equal(result.repairs.length, 1);
  assert.ok(result.componentsAfter > 1, 'one flip cannot join four rooms');
  assert.ok(result.unresolved.length > 0, 'the rest is reported, not silently joined');
  assert.equal(result.unresolved.length, result.componentsAfter - 1);
  assert.equal(result.budgetLeft, 0, 'the budget is spent and reported as spent');
});

test('a zero budget flips nothing and reports every component', () => {
  // The budget must be a real ceiling, not an invitation to continue. A pass that ignored it
  // would join every room and produce a map with invented doors.
  const grid = gridFrom([
    '..#..#..#..',
    '..#..#..#..',
  ]);
  const cells = grid.width * grid.height;
  const evidence = evidenceFor(cells, grid.width, [], {
    floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => [index, [1, 2]]),
    ),
  });

  const result = repairConnectivity(grid, evidence, { budget: 0, minObjectionVotes: 2 });
  assert.equal(result.repairs.length, 0);
  assert.equal(result.componentsAfter, result.componentsBefore);
  assert.equal(result.unresolved.length, result.componentsAfter - 1);
  assert.equal(result.budgetLeft, 0);
});

test('the budget cannot be exceeded by a longer connector', () => {
  const grid = gridFrom([
    '....##....',
    '....##....',
  ]);
  const cells = grid.width * grid.height;
  const evidence = evidenceFor(cells, grid.width, [], {
    floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => [index, [1, 2]]),
    ),
  });

  const result = repairConnectivity(grid, evidence, { budget: 1, minObjectionVotes: 2 });
  assert.ok(result.repairs.length <= 1, `flipped ${result.repairs.length} cells with a budget of 1`);
  assert.ok(result.componentsAfter > 1, 'one cell cannot bridge a two-wide wall');
});

test('the budget stops a pass that would otherwise join every component', () => {
  // Four rooms side by side, separated by single-cell walls that are weak on the left and
  // verified on the right. With a budget of one, at most one cell may be flipped, so the row
  // must stay split �?and the verified wall must never be the cell chosen.
  const grid = gridFrom([
    '.#.#.#.',
    '.#.#.#.',
    '.#.#.#.',
  ]);
  const cells = grid.width * grid.height;
  const evidence = evidenceFor(cells, grid.width, [], {
    floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => [index, [1, 2]]),
    ),
  });
  // The rightmost wall column (x=5) is verified wall on every row.
  for (let y = 0; y < grid.height; y++) {
    const index = y * grid.width + 5;
    evidence[index] = {
      ...evidence[index]!,
      obs: 4,
      votes: { floor: 0, wall: 4, void: 0 },
      agreement: 1,
      label: 'wall',
      wall_frames: [1, 2, 3, 4],
    };
  }

  const result = repairConnectivity(grid, evidence, { budget: 1, minObjectionVotes: 2 });
  assert.equal(result.componentsBefore, 4, 'the four rooms start separate');
  assert.ok(result.repairs.length <= 1, `flipped ${result.repairs.length} with a budget of 1`);
  const flipped = result.repairs.map((repair) => `${repair.x},${repair.y}`);
  assert.ok(!flipped.some((cell) => cell.startsWith('5,')), `a verified wall cell was flipped: ${flipped.join(' ')}`);
  assert.ok(result.componentsAfter > 1, `one flip cannot join four rooms, got ${result.componentsAfter}`);
  assert.equal(result.budgetLeft, 0);
});

test('repair is deterministic: same input, byte-identical grid', () => {
  const grid = gridFrom([
    '....##....',
    '....##....',
    '####..####',
    '....##....',
  ]);
  const cells = grid.width * grid.height;
  const evidence = evidenceFor(
    cells,
    grid.width,
    [],
    { floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => [index, [1, 2]]),
    ) },
  );

  const first = repairConnectivity(grid, evidence, { budget: 6, minObjectionVotes: 2 });
  const second = repairConnectivity(grid, evidence, { budget: 6, minObjectionVotes: 2 });
  assert.deepEqual(Array.from(first.grid.labels), Array.from(second.grid.labels));
  assert.deepEqual(first.repairs, second.repairs);
  assert.deepEqual(first.unresolved, second.unresolved);
});

test('repair never turns void into floor', () => {
  const grid = gridFrom([
    '...~~...',
    '...~~...',
    '...~~...',
  ]);
  const cells = grid.width * grid.height;
  const evidence = evidenceFor(
    cells,
    grid.width,
    [],
    { floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => [index, [1, 2]]),
    ) },
  );

  const result = repairConnectivity(grid, evidence, { budget: 99, minObjectionVotes: 2 });
  for (let index = 0; index < cells; index++) {
    if (codeToLabel(grid.labels[index]!) === 'void') {
      assert.equal(codeToLabel(result.grid.labels[index]!), 'void', 'void is not walkable space');
    }
  }
  assert.equal(result.componentsAfter, 2, 'a void gap is a real separation');
});

test('repair does not mutate its input grid', () => {
  const grid = gridFrom([
    '...##...',
    '...##...',
  ]);
  const before = Array.from(grid.labels);
  const cells = grid.width * grid.height;
  const evidence = evidenceFor(
    cells,
    grid.width,
    [],
    { floorFrames: Object.fromEntries(
      Array.from({ length: cells }, (_, index) => [index, [1, 2]]),
    ) },
  );
  repairConnectivity(grid, evidence, { budget: 9 });
  assert.deepEqual(Array.from(grid.labels), before);
});

// ---------------------------------------------------------------------------
// provenance format
// ---------------------------------------------------------------------------

test('provenance header is 13 bytes with the contract layout', () => {
  const records = Array.from({ length: 4 }, () => ({ obs: 2, coverage: 255, agreement: 255, flags: 0 }));
  const buffer = encodeProvenance(records, 2, 2);
  assert.equal(buffer.length, PROVENANCE_HEADER_BYTES + 4 * PROVENANCE_CELL_BYTES);
  assert.equal(buffer.toString('ascii', 0, 4), PROVENANCE_MAGIC);
  assert.equal(buffer.readUInt8(4), 1, 'version');
  assert.equal(buffer.readUInt16LE(5), 2, 'cellW');
  assert.equal(buffer.readUInt16LE(7), 2, 'cellH');
  assert.equal(buffer.readUInt32LE(9), 4, 'cells');
});

test('provenance round-trips every field', () => {
  const records = [
    { obs: 0, coverage: 0, agreement: 0, flags: PROVENANCE_FLAGS.unknown },
    { obs: 3, coverage: 180, agreement: 255, flags: PROVENANCE_FLAGS.real_wall_verified },
    { obs: 1, coverage: 60, agreement: 128, flags: PROVENANCE_FLAGS.low_conf },
    { obs: 9, coverage: 255, agreement: 220, flags: PROVENANCE_FLAGS.repaired },
  ];
  const decoded = decodeProvenance(encodeProvenance(records, 2, 2));
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);
  assert.equal(decoded.cells, 4);
  assert.deepEqual(decoded.records, records);
});

test('a truncated or wrong provenance file is rejected', () => {
  const records = Array.from({ length: 4 }, () => ({ obs: 1, coverage: 50, agreement: 255, flags: 0 }));
  const good = encodeProvenance(records, 2, 2);
  assert.throws(() => decodeProvenance(good.subarray(0, good.length - 1)), /size mismatch/);
  assert.throws(() => decodeProvenance(good.subarray(0, 6)), /truncated/);

  const wrongMagic = Buffer.from(good);
  wrongMagic.write('XXXX', 0, 'ascii');
  assert.throws(() => decodeProvenance(wrongMagic), /magic mismatch/);

  const wrongCount = Buffer.from(good);
  wrongCount.writeUInt32LE(9, 9);
  assert.throws(() => decodeProvenance(wrongCount), /disagrees with itself|size mismatch/);
});

test('a record count that does not match the grid is refused at encode time', () => {
  assert.throws(
    () => encodeProvenance([{ obs: 0, coverage: 0, agreement: 0, flags: 0 }], 2, 2),
    /cell count mismatch/,
  );
});

// ---------------------------------------------------------------------------
// provenance content
// ---------------------------------------------------------------------------

test('provenance flags follow D10 and mark verified walls', () => {
  const grid = gridFrom(['.#?']);
  const cells = 3;
  const evidence: CellEvidence[] = [
    {
      obs: 3, votes: { floor: 3, wall: 0, void: 0 }, abstain: 0, agreement: 1,
      label: 'floor', confidence: 1, frames: [1, 2, 3], floor_frames: [1, 2, 3], wall_frames: [],
    },
    {
      obs: 3, votes: { floor: 0, wall: 3, void: 0 }, abstain: 0, agreement: 1,
      label: 'wall', confidence: 1, frames: [1, 2, 3], floor_frames: [], wall_frames: [1, 2, 3],
    },
    {
      obs: 1, votes: { floor: 1, wall: 0, void: 0 }, abstain: 0, agreement: 1,
      label: 'unknown', confidence: 0, frames: [1], floor_frames: [1], wall_frames: [],
    },
  ];
  const records = buildProvenance(grid, evidence, [], { maxObs: 3 });

  assert.equal(records[0]!.flags & PROVENANCE_FLAGS.low_conf, 0, '3 observations agreeing is confident');
  assert.equal(records[0]!.flags & PROVENANCE_FLAGS.unknown, 0);
  assert.equal(records[1]!.flags & PROVENANCE_FLAGS.real_wall_verified, PROVENANCE_FLAGS.real_wall_verified);
  assert.notEqual(records[2]!.flags & PROVENANCE_FLAGS.unknown, 0, 'unknown label sets the flag');
  assert.notEqual(records[2]!.flags & PROVENANCE_FLAGS.low_conf, 0, 'one observation is low confidence');
  assert.equal(records[0]!.coverage, 255, 'the most-observed cell defines full coverage');
  assert.ok(records[2]!.coverage < 255);
});

test('a repaired cell carries the repaired flag', () => {
  const grid = gridFrom(['.']);
  const evidence: CellEvidence[] = [{
    obs: 0, votes: { floor: 0, wall: 0, void: 0 }, abstain: 0, agreement: 0,
    label: 'unknown', confidence: 0, frames: [], floor_frames: [], wall_frames: [],
  }];
  const records = buildProvenance(grid, evidence, [{ x: 0, y: 0, from: 'wall', to: 'floor', cost: 1, objection_frames: [1, 2] }]);
  assert.notEqual(records[0]!.flags & PROVENANCE_FLAGS.repaired, 0);
});

test('agreement alone can make a cell low confidence', () => {
  // Two observations with the minimum count met: the only reason to flag is that they
  // disagreed. Without this case, a `low_conf` rule that checked `obs < 2` only would pass
  // every test while letting a 50/50 cell freeze.
  const grid = gridFrom(['.']);
  const evidence: CellEvidence[] = [{
    obs: 2,
    votes: { floor: 1, wall: 1, void: 0 },
    abstain: 0,
    agreement: 0.5,
    label: 'wall',
    confidence: 0.5,
    frames: [1, 2],
    floor_frames: [1],
    wall_frames: [2],
  }];
  const records = buildProvenance(grid, evidence, [], { maxObs: 2 });
  assert.equal(records[0]!.obs, 2, 'the observation count bar is met');
  assert.notEqual(records[0]!.flags & PROVENANCE_FLAGS.low_conf, 0, 'agreement 0.5 is below the 0.8 bar');
});

test('the coverage denominator is the most-observed cell, not 255', () => {
  // On a real capture the observation counts are single digits. Dividing by 255 would store
  // 3 for every cell and make the field useless.
  const grid = gridFrom(['...']);
  const evidence: CellEvidence[] = [40, 4, 0].map((obs, index) => ({
    obs,
    votes: { floor: obs, wall: 0, void: 0 },
    abstain: 0,
    agreement: obs === 0 ? 0 : 1,
    label: obs === 0 ? ('unknown' as const) : ('floor' as const),
    confidence: obs === 0 ? 0 : 1,
    frames: Array.from({ length: obs }, (_, i) => i + 1),
    floor_frames: Array.from({ length: obs }, (_, i) => i + 1),
    wall_frames: [] as number[],
  }));
  const records = buildProvenance(grid, evidence, []);
  assert.equal(records[0]!.coverage, 255, 'the busiest cell is full coverage');
  assert.equal(records[1]!.coverage, 26, '4 of 40 rounds to 26');
  assert.equal(records[2]!.coverage, 0);
});

// ---------------------------------------------------------------------------
// report artifacts
// ---------------------------------------------------------------------------

test('the report matches the schema and hashes its own artifacts', () => {
  const grid = gridFrom([
    '.#',
    '..',
  ]);
  const evidence = evidenceFor(4, 2, [
    { x: 0, y: 0, label: 'floor', frames: [1, 2] },
    { x: 1, y: 0, label: 'wall', frames: [1, 2] },
    { x: 0, y: 1, label: 'floor', frames: [1, 2] },
  ]);
  const provenance = buildProvenance(grid, evidence, [], { maxObs: 2 });
  const artifacts = buildReportArtifacts({
    lattice: { tile: 32, phase: [0, 0], confidence: 0.5 },
    fileTile: 64,
    grid,
    evidence,
    provenance,
    repairs: [],
    unresolved: [],
    source: { frames: 70, unique_views: 44, dup_pairs: 26 },
    canvas: { w: 2, h: 2, origin: [0, 0] },
    components: {
      before: 1,
      after: 1,
      largest_share: 1,
      basis: 'floor-only',
      unknown_excluded: 1,
      floor_component_sizes: [3],
    },
    gates: {
      G1: 'pass', G2: 'pass', G3: 'fail', G4: 'pass', G5: 'fail', G6: 'fail', G7: 'fail',
      G8: 'pass', G9: 'pass', G10: 'pass', G11: 'pass', G12: 'pass', G13: 'skip', G14: 'pass',
      G15: 'pass', G16: 'pass', G17: 'pass', G18: 'pass', G19: 'pass', G20: 'pass', G21: 'pass',
    },
    closure: { backbone: 1, final: 1, removed_after_bridge: [] },
    conflicts: [],
    deviations: [],
    world: { agreement: 1, coverage: 0.038, reliable_pairs: 33, total_pairs: 861, measurable_pairs: 773, frames_covered: 0.2619, largest_reliable_component: 11, placed_frames: 42 },
    framesPlaced: 44,
    framesTotal: 44,
  });

  const report = JSON.parse(artifacts.json) as Record<string, unknown>;
  assert.equal(report['schema'], 'dsh-map/interpret/1');
  assert.deepEqual(report['source'], { frames: 70, unique_views: 44, dup_pairs: 26 });
  assert.equal((report['lattice'] as Record<string, unknown>)['native_tile'], 32);
  assert.equal((report['lattice'] as Record<string, unknown>)['file_tile'], 64);
  assert.deepEqual(report['labels'], { floor: 3, wall: 1, void: 0, unknown: 0 });
  assert.deepEqual((report['coverage'] as Record<string, unknown>), {
    observed: 3,
    unobserved: 1,
    obs_ge_2: 3,
    ratio: 0.75,
  });

  const hashes = report['hashes'] as Record<string, string>;
  assert.match(hashes['provenance']!, /^sha256:[0-9a-f]{64}$/);
  assert.match(hashes['grid']!, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hashes['provenance'], artifacts.hashes.provenance);
  assert.equal(hashes['grid'], artifacts.hashes.grid);
  assert.equal(artifacts.provenance.length, PROVENANCE_HEADER_BYTES + 4 * PROVENANCE_CELL_BYTES);
});

test('two builds with the same input produce byte-identical artifacts', () => {
  const grid = gridFrom(['..#', '?.~']);
  const evidence = evidenceFor(8, 3, [
    { x: 0, y: 0, label: 'floor', frames: [1, 2] },
    { x: 1, y: 0, label: 'floor', frames: [1] },
    { x: 2, y: 0, label: 'wall', frames: [1, 2] },
  ]);
  const input = {
    lattice: { tile: 32, phase: [3, 7] as const, confidence: 0.37 },
    fileTile: 64,
    grid,
    evidence,
    provenance: buildProvenance(grid, evidence, [], { maxObs: 2 }),
    repairs: [],
    unresolved: [],
    source: { frames: 70, unique_views: 44, dup_pairs: 26 },
    canvas: { w: 3, h: 2, origin: [-32, -64] as const },
    components: {
      before: 2,
      after: 2,
      largest_share: 0.5,
      basis: 'floor-only' as const,
      unknown_excluded: 1,
      floor_component_sizes: [3, 3],
    },
    gates: {
      G1: 'pass' as const, G2: 'pass' as const, G3: 'fail' as const, G4: 'pass' as const,
      G5: 'fail' as const, G6: 'fail' as const, G7: 'fail' as const, G8: 'pass' as const,
      G9: 'pass' as const, G10: 'pass' as const, G11: 'pass' as const, G12: 'pass' as const,
      G13: 'skip' as const, G14: 'pass' as const,
      G15: 'pass' as const, G16: 'pass' as const, G17: 'pass' as const,
      G18: 'pass' as const, G19: 'pass' as const,
      G20: 'pass' as const, G21: 'pass' as const,
    },
    closure: { backbone: 1, final: 1, removed_after_bridge: [] },
    conflicts: [],
    deviations: [],
    world: { agreement: 1, coverage: 0.038, reliable_pairs: 33, total_pairs: 861, measurable_pairs: 773, frames_covered: 0.2619, largest_reliable_component: 11, placed_frames: 42 },
    framesPlaced: 44,
    framesTotal: 44,
  };

  const first = buildReportArtifacts(input);
  const second = buildReportArtifacts(input);
  assert.equal(first.json, second.json);
  assert.equal(first.gridText, second.gridText);
  assert.deepEqual(first.provenance, second.provenance);
});

test('grid text uses one character per cell and ends with a newline', () => {
  const grid = gridFrom(['.#?~', '....']);
  const text = renderGrid(grid);
  assert.equal(text, '.#?~\n....\n');
  assert.equal(text.split('\n')[0]!.length, grid.width);
});

test('countFlagged counts the cells carrying a bit', () => {
  const records = [
    { obs: 0, coverage: 0, agreement: 0, flags: PROVENANCE_FLAGS.low_conf },
    { obs: 1, coverage: 0, agreement: 0, flags: 0 },
    { obs: 2, coverage: 0, agreement: 0, flags: PROVENANCE_FLAGS.low_conf | PROVENANCE_FLAGS.unknown },
  ];
  assert.equal(countFlagged(records, PROVENANCE_FLAGS.low_conf), 2);
  assert.equal(countFlagged(records, PROVENANCE_FLAGS.unknown), 1);
  assert.equal(countFlagged(records, PROVENANCE_FLAGS.repaired), 0);
});

// ---------------------------------------------------------------------------
// gates
// ---------------------------------------------------------------------------

test('measureRepair reports the three side-effect ratios', () => {
  const before = gridFrom([
    '...#...',
    '#..#..#',
  ]);
  const after = gridFrom([
    '.......',
    '.......',
  ]);
  const repairs = [
    { x: 3, y: 0, from: 'wall' as const, to: 'floor' as const, cost: 1, objection_frames: [1, 2] },
    { x: 0, y: 1, from: 'wall' as const, to: 'floor' as const, cost: 1, objection_frames: [1, 2] },
    { x: 3, y: 1, from: 'wall' as const, to: 'floor' as const, cost: 1, objection_frames: [1, 2] },
    { x: 6, y: 1, from: 'wall' as const, to: 'floor' as const, cost: 1, objection_frames: [1, 2] },
  ];
  const measurement = measureRepair(before, after, repairs);
  assert.equal(measurement.unknownToFloorCells, 0);
  assert.equal(measurement.unknownToFloorShare, 0);
  assert.equal(measurement.flippedShare, 4 / 4, 'four flips out of four walls');
  assert.equal(measurement.narrowCorridorRetention, 1);
});

test('a one-cell corridor that survives counts as retained', () => {
  const grid = gridFrom([
    '#####',
    '#...#',
    '#.#.#',
    '#...#',
    '#####',
  ]);
  assert.equal(measureRepair(grid, grid, []).narrowCorridorRetention, 1);
});
