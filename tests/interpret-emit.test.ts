import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  blendRgba,
  blendWeight,
  fuseTextures,
  laplacianVariance,
  toTerrainModel,
  type FusedTextures,
} from '../src/image/interpret/emit.ts';
import { buildVisualAtlas, encodeVisualBinary, decodeVisualBinary } from '../src/image/visual-format.ts';
import { createDefaultSafeFs } from '../src/security/index.ts';
import { interpretFrames } from '../src/image/interpret/pipeline.ts';
import { loadFrames } from '../src/image/interpret/frames.ts';
import type { FrameObs } from '../src/image/interpret/types.ts';
import type { GridSpec } from '../src/image/types.ts';

/**
 * P3: real-pixel texture fusion.
 *
 * The rule that governs every assertion here is R1 — every output pixel must be copied from a frame
 * that actually saw that cell. No upscaling, no inpainting, no interpolation. The tests are written to
 * fail if any of those creep in, which is why several of them reconstruct the expected window from the
 * source frame byte by byte rather than checking a shape or a checksum.
 *
 * The synthetic fixtures use a small tile (8 px) so the arithmetic is readable. The real-capture test
 * at the bottom is the one that matters for the shipped numbers.
 */

const TILE = 8;

/** The shipped capture, or `undefined` when it is not on this machine. */
const REAL_DIR = `${process.env.TEMP ?? ''}\\mapwork\\seq`;
const REAL_AVAILABLE = existsSync(REAL_DIR);

/** A frame from a pixel function. `paint` receives native pixel coordinates. */
function frame(
  index: number,
  width: number,
  height: number,
  paint: (x: number, y: number) => readonly [number, number, number],
): FrameObs {
  const rgb = Buffer.allocUnsafe(width * height * 3);
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      const offset = (y * width + x) * 3;
      rgb[offset] = r;
      rgb[offset + 1] = g;
      rgb[offset + 2] = b;
      gray[y * width + x] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }
  return { index, name: `f${String(index)}.png`, width, height, rgb, gray, scale: 1 };
}

/** A label grid of `cols x rows`, all floor unless a code is given. */
function labels(cols: number, rows: number, code = 1): { cols: number; rows: number; labels: Uint8Array } {
  return { cols, rows, labels: new Uint8Array(cols * rows).fill(code) };
}

/** Read one cell's patch back out of the fused atlas. */
function atlasPatch(fused: FusedTextures, cellIndex: number): Buffer | undefined {
  const cell = fused.cells[cellIndex]!;
  if (cell.atlasIndex === undefined) return undefined;
  const entry = fused.entries[cell.atlasIndex]!;
  const [x, y, width, height] = entry.rect;
  assert.equal(width, TILE);
  assert.equal(height, TILE);
  const out = Buffer.allocUnsafe(TILE * TILE * 4);
  for (let row = 0; row < TILE; row++) {
    const source = ((y + row) * fused.atlas.width + x) * 4;
    fused.atlas.data.copy(out, row * TILE * 4, source, source + TILE * 4);
  }
  return out;
}

/** Read the raw RGB window a frame holds at `(x0, y0)`, as RGBA. */
function windowOf(source: FrameObs, x0: number, y0: number): Buffer {
  const out = Buffer.allocUnsafe(TILE * TILE * 4);
  let write = 0;
  for (let row = 0; row < TILE; row++) {
    let read = ((y0 + row) * source.width + x0) * 3;
    for (let column = 0; column < TILE; column++) {
      out[write] = source.rgb[read]!;
      out[write + 1] = source.rgb[read + 1]!;
      out[write + 2] = source.rgb[read + 2]!;
      out[write + 3] = 255;
      write += 4;
      read += 3;
    }
  }
  return out;
}

/** A checkerboard: maximally sharp at this scale. */
const checker = (x: number, y: number): readonly [number, number, number] => {
  const on = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0;
  const value = on ? 240 : 10;
  return [value, value, value];
};

/** A horizontal ramp: a linear gradient has zero Laplacian response, so this is the dull case. */
const ramp = (x: number, y: number): readonly [number, number, number] => {
  void y;
  const value = Math.round(60 + (x / 32) * 120);
  return [value, value, value];
};

test('laplacianVariance is exactly zero on a flat patch', () => {
  // A constant window has no edges. Returning anything but 0 would mean the kernel is off by a term,
  // and every sharpness ranking downstream would inherit that bias.
  const flat = frame(1, 16, 16, () => [128, 128, 128]);
  assert.equal(laplacianVariance(flat.rgb, flat.width, 0, 0, 16), 0);
});

test('laplacianVariance is large on a checkerboard', () => {
  const sharp = frame(1, 16, 16, checker);
  const variance = laplacianVariance(sharp.rgb, sharp.width, 0, 0, 16);
  assert.ok(variance > 1000, `checkerboard variance ${variance.toFixed(1)} should exceed 1000`);
});

test('sharpness ranks a crisp patch above a smooth one', () => {
  // The ranking is the entire justification for preferring one frame over another. A crisp patch must
  // score strictly higher, not merely differently.
  const sharp = frame(1, 32, 32, checker);
  const dull = frame(2, 32, 32, ramp);
  const sharpScore = laplacianVariance(sharp.rgb, sharp.width, 0, 0, 32);
  const dullScore = laplacianVariance(dull.rgb, dull.width, 0, 0, 32);
  assert.ok(sharpScore > dullScore, `sharp ${sharpScore.toFixed(1)} vs dull ${dullScore.toFixed(1)}`);
});

test('blendWeight puts 0.905 on a patch 3.09x sharper', () => {
  // The measured median ratio on the real capture, plugged into the e=2 weight. 3.09^2 / (3.09^2 + 1).
  const weight = blendWeight(3.09, 1, 2);
  assert.ok(Math.abs(weight - 0.905) < 0.001, `weight ${weight.toFixed(4)}`);
});

test('blend weights are complementary, so brightness is preserved', () => {
  // A pair whose weights did not sum to 1 would brighten or darken the result, which is an invented
  // pixel value. The strongest way to state it: blending a patch with itself must return it unchanged.
  const source = frame(1, 16, 16, checker);
  const patch = windowOf(source, 0, 0);
  for (const weight of [0, 0.25, 0.5, 0.905, 1]) {
    assert.deepEqual(blendRgba(patch, patch, weight), patch, `weight ${String(weight)}`);
  }
  // And the two weights sum to 1 to floating-point precision.
  const a = 17.3;
  const b = 4.1;
  assert.ok(Math.abs(blendWeight(a, b, 2) + blendWeight(b, a, 2) - 1) < 1e-12);
});

test('a cell nobody observed gets no patch and is marked low_sharp', () => {
  // R2, the rule the whole design bends around. The grid is 6x4 but the frames only reach 4x3, so the
  // right column and bottom row are unobserved and must stay that way.
  const sharp = frame(1, 32, 24, checker);
  const poses = new Map<number, readonly [number, number]>([[1, [0, 0]]]);
  const fused = fuseTextures([sharp], poses, labels(6, 4), { tile: TILE });

  const cellCount = 6 * 4;
  assert.equal(fused.cells.length, cellCount);
  let unobserved = 0;
  for (const cell of fused.cells) {
    const cx = cell.cellIndex % 6;
    const cy = Math.floor(cell.cellIndex / 6);
    const reachable = cx <= 3 && cy <= 2;
    if (!reachable) {
      unobserved += 1;
      assert.equal(cell.sourceFrame, undefined, `cell ${String(cell.cellIndex)} must have no source`);
      assert.equal(cell.atlasIndex, undefined, `cell ${String(cell.cellIndex)} must have no atlas entry`);
      assert.equal(cell.lowSharp, true, `cell ${String(cell.cellIndex)} must be low_sharp`);
      assert.equal(atlasPatch(fused, cell.cellIndex), undefined);
    } else {
      assert.notEqual(cell.sourceFrame, undefined, `cell ${String(cell.cellIndex)} should be observed`);
    }
  }
  // The 4x3 reachable region is 12 cells; the remaining 12 are untouched.
  assert.equal(unobserved, 12);
});

test('a single-frame cell is a byte-for-byte copy of that frame', () => {
  // No processing at all: one observation means the frame's pixels are the answer. This is the test
  // that fails first if anyone adds a filter, a scale or a resample.
  const source = frame(7, 24, 16, (x, y) => [x * 8, y * 12, (x + y) * 5]);
  const poses = new Map<number, readonly [number, number]>([[7, [0, 0]]]);
  const fused = fuseTextures([source], poses, labels(3, 2), { tile: TILE });

  for (const cell of fused.cells) {
    const patch = atlasPatch(fused, cell.cellIndex);
    assert.ok(patch !== undefined);
    const cx = cell.cellIndex % 3;
    const cy = Math.floor(cell.cellIndex / 3);
    // The cell window in this frame is exactly (cx*8, cy*8).
    assert.deepEqual(patch, windowOf(source, cx * TILE, cy * TILE), `cell ${String(cell.cellIndex)}`);
    assert.equal(cell.secondFrame, undefined);
  }
});

test('every fused pixel exists in the source frame it names', () => {
  // R1's guard, stated as a search: the patch must appear verbatim somewhere in the frame that the cell
  // claims as its source. An interpolating implementation produces bytes at fractional positions and
  // this search fails.
  const a = frame(1, 32, 24, checker);
  const b = frame(2, 32, 24, (x, y) => [40 + x * 3, 80 + y * 2, 120 - x]);
  const poses = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [TILE, 0]],
  ]);
  const fused = fuseTextures([a, b], poses, labels(4, 3), { tile: TILE });
  const byIndex = new Map([
    [1, a],
    [2, b],
  ]);

  for (const cell of fused.cells) {
    const patch = atlasPatch(fused, cell.cellIndex);
    if (patch === undefined) continue;
    const sources =
      cell.secondFrame === undefined
        ? [cell.sourceFrame!]
        : [cell.sourceFrame!, cell.secondFrame];
    // A blended cell is a mean of two real patches, so it need not appear verbatim. A single-source
    // cell must.
    if (sources.length > 1) continue;
    const source = byIndex.get(sources[0]!)!;
    const hash = createHash('sha256').update(patch).digest('hex');
    let found = false;
    for (let y = 0; y + TILE <= source.height && !found; y++) {
      for (let x = 0; x + TILE <= source.width && !found; x++) {
        if (createHash('sha256').update(windowOf(source, x, y)).digest('hex') === hash) found = true;
      }
    }
    assert.ok(found, `cell ${String(cell.cellIndex)} patch not found in frame ${String(sources[0])}`);
  }
});

test('a two-frame cell prefers the sharper frame', () => {
  // The dull frame is number 1 and the sharp one number 2, so enumeration order would pick the wrong
  // one. Without this ordering the test passes for the wrong reason — the sharp frame would win just by
  // being first.
  const dull = frame(1, 32, 24, ramp);
  const sharp = frame(2, 32, 24, checker);
  const poses = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [0, 0]],
  ]);
  const fused = fuseTextures([dull, sharp], poses, labels(4, 3), { tile: TILE });

  for (const cell of fused.cells) {
    assert.equal(cell.sourceFrame, 2, `cell ${String(cell.cellIndex)} should come from the sharp frame`);
    assert.equal(cell.secondFrame, 1, 'the dull frame is still blended in as the secondary');
    assert.ok(cell.sharpness > 0);
  }
});

test('a dull patch is marked low_sharp even when it was observed', () => {
  // P20 of observed sharpness. With two observed cells of clearly different sharpness the floor lands on
  // the dull one, so it must be flagged; a "low_sharp is always false" implementation fails here rather
  // than only in the unobserved case.
  const dull = frame(1, 16, 8, ramp);
  const sharp = frame(2, 32, 8, checker);
  // Two cells side by side: cell 0 sees only the dull frame, cell 1 sees only the sharp one. The poses
  // are chosen so each frame covers exactly one cell.
  const poses = new Map<number, readonly [number, number]>([
    [1, [0, 0]],
    [2, [TILE, 0]],
  ]);
  const fused = fuseTextures([dull, sharp], poses, labels(2, 1), { tile: TILE });

  // The dull cell is observed but sits at or below the 20th percentile of observed sharpness.
  assert.equal(fused.cells[0]!.sourceFrame, 1);
  assert.equal(fused.cells[0]!.lowSharp, true, 'the dull observed cell must be low_sharp');
  assert.equal(fused.cells[1]!.sourceFrame, 2);
  assert.equal(fused.cells[1]!.lowSharp, false, 'the sharp observed cell must not be low_sharp');
});

test('identical patches collapse to one atlas entry', () => {
  // The same brick tile repeats across a map. Without dedup the atlas would carry byte-identical copies
  // and `visual.bin` would be mostly redundancy.
  const pattern = (x: number, y: number): readonly [number, number, number] => {
    const on = (x % TILE) < TILE / 2 !== (y % TILE) < TILE / 2;
    return on ? [200, 60, 40] : [40, 90, 200];
  };
  const source = frame(1, 32, 24, pattern);
  const poses = new Map<number, readonly [number, number]>([[1, [0, 0]]]);
  const fused = fuseTextures([source], poses, labels(4, 3), { tile: TILE });

  // Every cell has the same 8x8 window of this pattern, so they must share one entry.
  assert.equal(fused.entries.length, 1, `entries ${String(fused.entries.length)}`);
  assert.equal(new Set(fused.cells.map((cell) => cell.atlasIndex)).size, 1);
  // And the atlas holds exactly one tile.
  assert.equal(fused.atlas.width, TILE);
  assert.equal(fused.atlas.height, TILE);
});

test('different patches get distinct atlas entries', () => {
  // The complement of the dedup test: dedup must not merge content that differs, or two different
  // tiles would render as one.
  const source = frame(1, 32, 24, (x, y) => [x * 7, y * 9, 30]);
  const poses = new Map<number, readonly [number, number]>([[1, [0, 0]]]);
  const fused = fuseTextures([source], poses, labels(4, 3), { tile: TILE });
  assert.equal(fused.entries.length, 12, `entries ${String(fused.entries.length)}`);
  // All entries carry a hash and are indexed densely from zero.
  assert.deepEqual(
    fused.entries.map((entry) => entry.index),
    Array.from({ length: 12 }, (_, i) => i),
  );
  for (const entry of fused.entries) assert.match(entry.hash, /^[0-9a-f]{64}$/);
});

test('toTerrainModel produces arrays that agree in length', () => {
  const source = frame(1, 32, 24, checker);
  const poses = new Map<number, readonly [number, number]>([[1, [0, 0]]]);
  const fused = fuseTextures([source], poses, labels(4, 3), { tile: TILE });
  const grid: GridSpec = {
    tileSize: TILE,
    origin: [0, 0],
    cols: 4,
    rows: 3,
    canvas: [32, 24],
  };
  const model = toTerrainModel(fused, grid);

  assert.equal(model.tiles.length, 12);
  assert.equal(model.walkable.length, 12);
  assert.equal(model.kinds.length, 12);
  assert.equal(model.confidence.length, 12);
  assert.equal(model.uniqueTiles, model.entries.length);
  assert.equal(model.rawTiles, 12);
  // `kinds` mirrors the fused classification, and a floor cell is walkable.
  for (let i = 0; i < 12; i++) {
    assert.equal(model.kinds[i], 1, 'the fixture grid is all floor');
    assert.equal(model.walkable[i], 1);
  }
  // Coverage is the observed share, which is all 12 cells here.
  assert.equal(model.coverage, 1);
  assert.equal(model.contentCoverage, 1);
});

test('buildVisualAtlas and encodeVisualBinary accept the model', () => {
  // The format is a contract, not an implementation detail: if this round trip broke, `visual.bin` from
  // P4 would be unreadable by the code that already ships.
  const source = frame(1, 32, 24, checker);
  const poses = new Map<number, readonly [number, number]>([[1, [0, 0]]]);
  const fused = fuseTextures([source], poses, labels(4, 3), { tile: TILE });
  const model = toTerrainModel(fused, {
    tileSize: TILE,
    origin: [0, 0],
    cols: 4,
    rows: 3,
    canvas: [32, 24],
  });

  const built = buildVisualAtlas(model, []);
  assert.equal(built.entries.length, model.entries.length);
  assert.ok(built.atlas.width > 0 && built.atlas.height > 0);

  const bytes = encodeVisualBinary({
    grid: model.grid,
    terrain: model.tiles,
    terrainCount: model.entries.length,
    characters: [],
  });
  const decoded = decodeVisualBinary(bytes);
  assert.equal(decoded.tileSize, TILE);
  assert.equal(decoded.cols, 4);
  assert.equal(decoded.rows, 3);
  assert.equal(decoded.terrainCount, model.entries.length);
  assert.deepEqual([...decoded.terrain], [...model.tiles]);
});

test('the real capture fuses the documented cell counts', { skip: !REAL_AVAILABLE }, async () => {
  // §0.1, measured: 2427 cells have at least one patch, 1588 have none, 1844 are seen twice or more.
  // Those three numbers are the reason the design is "select, and be honest about gaps" rather than
  // "reconstruct".
  const { fused, grid } = await realFusion();
  const cellCount = grid.cols * grid.rows;
  assert.equal(cellCount, 4015);

  let observed = 0;
  let twoOrMore = 0;
  let none = 0;
  let lowSharp = 0;
  for (const cell of fused.cells) {
    if (cell.sourceFrame === undefined) none += 1;
    else observed += 1;
    if (cell.secondFrame !== undefined) twoOrMore += 1;
    if (cell.lowSharp) lowSharp += 1;
  }
  assert.equal(observed, 2427, `observed ${String(observed)}`);
  assert.equal(none, 1588, `unobserved ${String(none)}`);
  assert.equal(twoOrMore, 1844, `blended ${String(twoOrMore)}`);
  // Unobserved cells are a subset of low_sharp; the percentile adds more.
  assert.ok(lowSharp >= 1588, `low_sharp ${String(lowSharp)} must at least cover the unobserved cells`);
  assert.ok(lowSharp <= 2400, `low_sharp ${String(lowSharp)} is implausibly large`);
});

test('the real capture keeps every patch traceable to its frame', { skip: !REAL_AVAILABLE }, async () => {
  // Stop condition 2: no patch may be untraceable. Every texturable cell names a frame, and a
  // single-source cell's patch is that frame's window verbatim.
  const REAL_TILE = 32;
  const { fused, frames, poses, grid, origin } = await realFusion();
  const byIndex = new Map(frames.map((entry) => [entry.index, entry]));
  const { TILE: _unused, ...rest } = { TILE };
  void _unused;
  void rest;
  let checked = 0;

  for (const cell of fused.cells) {
    if (cell.sourceFrame === undefined) continue;
    assert.ok(byIndex.has(cell.sourceFrame), `frame ${String(cell.sourceFrame)} must exist`);
    if (cell.secondFrame !== undefined) {
      assert.ok(byIndex.has(cell.secondFrame));
      continue;
    }
    const source = byIndex.get(cell.sourceFrame)!;
    const pose = poses.get(cell.sourceFrame)!;
    const cx = cell.cellIndex % grid.cols;
    const cy = Math.floor(cell.cellIndex / grid.cols);
    const x0 = cx * REAL_TILE - (pose[0] - origin[0]);
    const y0 = cy * REAL_TILE - (pose[1] - origin[1]);
    // Only check when the window is fully inside the frame; that is the condition for a candidate.
    if (x0 < 0 || y0 < 0 || x0 + REAL_TILE > source.width || y0 + REAL_TILE > source.height) continue;
    assert.deepEqual(
      realAtlasPatch(fused, cell.cellIndex, REAL_TILE),
      realWindowOf(source, x0, y0, REAL_TILE),
      `cell ${String(cell.cellIndex)} from frame ${String(cell.sourceFrame)}`,
    );
    checked += 1;
  }
  assert.ok(checked > 0, 'at least one single-source patch must have been compared');
});

/** Read one cell's patch out of the real atlas at the real tile size. */
function realAtlasPatch(fused: FusedTextures, cellIndex: number, tile: number): Buffer | undefined {
  const cell = fused.cells[cellIndex]!;
  if (cell.atlasIndex === undefined) return undefined;
  const entry = fused.entries[cell.atlasIndex]!;
  const [x, y] = entry.rect;
  const out = Buffer.allocUnsafe(tile * tile * 4);
  for (let row = 0; row < tile; row++) {
    const source = ((y + row) * fused.atlas.width + x) * 4;
    fused.atlas.data.copy(out, row * tile * 4, source, source + tile * 4);
  }
  return out;
}

/** Read a raw RGB window as RGBA at an arbitrary tile size. */
function realWindowOf(source: FrameObs, x0: number, y0: number, tile: number): Buffer {
  const out = Buffer.allocUnsafe(tile * tile * 4);
  let write = 0;
  for (let row = 0; row < tile; row++) {
    let read = ((y0 + row) * source.width + x0) * 3;
    for (let column = 0; column < tile; column++) {
      out[write] = source.rgb[read]!;
      out[write + 1] = source.rgb[read + 1]!;
      out[write + 2] = source.rgb[read + 2]!;
      out[write + 3] = 255;
      write += 4;
      read += 3;
    }
  }
  return out;
}

// --- real-capture helpers, shared so the two tests above fuse once ---

let cachedReal: Promise<{
  fused: FusedTextures;
  frames: FrameObs[];
  poses: ReadonlyMap<number, readonly [number, number]>;
  grid: { cols: number; rows: number };
  origin: readonly [number, number];
}> | undefined;

async function realFusion(): Promise<{
  fused: FusedTextures;
  frames: FrameObs[];
  poses: ReadonlyMap<number, readonly [number, number]>;
  grid: { cols: number; rows: number };
  origin: readonly [number, number];
}> {
  cachedReal ??= (async () => {
    const dir = REAL_DIR;
    const run = await interpretFrames({
      inputDir: dir,
      tile: 32,
      dedupe: true,
      repairBudget: 0.02,
      safeFs: createDefaultSafeFs(dir),
    });
    const frames = await loadFrames(dir, { safeFs: createDefaultSafeFs(dir) });
    const placed = frames.filter((entry) => run.poses.has(entry.index));
    const fused = fuseTextures(placed, run.poses, {
      cols: run.grid.width,
      rows: run.grid.height,
      labels: run.grid.labels,
    }, { tile: 32, phase: [0, 0] });
    return {
      fused,
      frames: placed,
      poses: run.poses,
      grid: { cols: run.grid.width, rows: run.grid.height },
      origin: run.canvasOrigin,
    };
  })();
  return cachedReal;
}
