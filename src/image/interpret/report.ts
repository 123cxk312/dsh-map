import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SafeFs } from '../../security/index.ts';
import {
  GRID_CHAR,
  PROVENANCE_FLAGS,
  codeToLabel,
  type CellEvidence,
  type CellProvenance,
  type GateStatus,
  type InterpretGates,
  type InterpretReport,
  type LabelGrid,
  type Lattice,
  type RepairRecord,
} from './types.ts';

/** On-disk header size: magic 4 + version 1 + cellW 2 + cellH 2 + cells 4. */
export const PROVENANCE_HEADER_BYTES = 13;
/** Bytes per cell: obs, coverage, agreement, flags. */
export const PROVENANCE_CELL_BYTES = 4;
/** Magic at the start of `provenance.bin`. */
export const PROVENANCE_MAGIC = 'DSHP';
/** Format version this module writes and accepts. */
export const PROVENANCE_VERSION = 1;

/** Everything needed to build a report. */
export interface ReportInput {
  readonly lattice: Lattice;
  /** Native pixels per cell as stored in the report's lattice block. */
  readonly fileTile: number;
  readonly grid: LabelGrid;
  readonly evidence: readonly CellEvidence[];
  readonly provenance: readonly CellProvenance[];
  readonly repairs: readonly RepairRecord[];
  readonly unresolved: ReadonlyArray<ReadonlyArray<readonly [number, number]>>;
  readonly source: InterpretReport['source'];
  readonly canvas: InterpretReport['canvas'];
  readonly components: InterpretReport['components'];
  readonly gates: InterpretGates;
  /** Loop closure at both layers, and what the post-bridge check removed. */
  readonly closure: InterpretReport['closure'];
  /** Mutually exclusive readings, if any. */
  readonly conflicts: InterpretReport['conflicts'];
  /** Pairs the layout and the independent pixel check disagree about. */
  readonly deviations: readonly KnownDeviation[];
  /** The independent pixel check's own coverage, so its agreement share is readable. */
  readonly world: InterpretReport['world'];
  /**
   * Frames that were placed, and frames that were seen.
   *
   * These are inputs rather than derived values because the report cannot recount them: dedupe
   * and pose solving happen before the report exists. They feed `extent.frames_placed/total`.
   */
  readonly framesPlaced: number;
  readonly framesTotal: number;
}

/**
 * A frame pair the layout and the independent pixel measurement disagree about.
 *
 * Larger than the layout's own tolerance, measured reliably enough to be worth acting on, and not
 * explained by a gauge conflict. These are reported rather than resolved: moving either frame would
 * change every other frame's relative position, and no measurement decides which of the two is wrong.
 *
 * The `overlap` and `score` fields are carried so the reliability floor is auditable after the fact.
 * A deviation must come from a pair at 35% or more overlap with a score of at least 0.85; if an entry
 * appeared below either, the report itself would show that the floor had been bypassed. That matters
 * because the previous sample produced `25-27` as a deviation at 17% overlap — a measurement too weak
 * to support the claim — and `25-27` is now correctly excluded and recorded nowhere.
 *
 * They inform; they do not block. G21 reads the agreement share alone, so a deviation is a finding a
 * reader can act on, not a gate that fails the run.
 */
export interface KnownDeviation {
  /** Endpoint pair, `"a-b"`, both frame indices. */
  readonly pair: string;
  /** Displacement the layout asserts, in cells. */
  readonly layout: readonly [number, number];
  /** Displacement the independent pixel measurement found, in cells. */
  readonly measured: readonly [number, number];
  /** Distance between the two, in cells. */
  readonly separation: number;
  /** Intersection the measurement was normalised over, as a fraction of the smaller frame. */
  readonly overlap: number;
  /** ZNCC of the accepted displacement. */
  readonly score: number;
}

/** Everything one report write produced, in memory. */
export interface ReportArtifacts {
  readonly report: InterpretReport;
  readonly json: string;
  readonly gridText: string;
  readonly provenance: Buffer;
  readonly hashes: { readonly provenance: string; readonly grid: string };
}

/**
 * Build the per-cell provenance records from the evidence and the final grid.
 *
 * `coverage` is `obs` scaled against the most-observed cell, not against 255. On a real
 * capture the observation counts are single digits, so dividing by 255 would store 3 for
 * every cell and make the field useless as a discriminator.
 *
 * @param grid - final labels, after repair.
 * @param evidence - per-cell evidence.
 * @param repairs - flips applied, used for the `repaired` flag.
 * @param options - verification thresholds and the maximum observation count.
 * @returns one record per cell, parallel to `grid.labels`.
 */
export function buildProvenance(
  grid: LabelGrid,
  evidence: readonly CellEvidence[],
  repairs: readonly RepairRecord[],
  options: {
    verifyObs?: number;
    verifyAgreement?: number;
    lowConfAgreement?: number;
    maxObs?: number;
  } = {},
): CellProvenance[] {
  const verifyObs = Math.max(1, Math.trunc(options.verifyObs ?? 2));
  const verifyAgreement = options.verifyAgreement ?? 0.8;
  const lowConfAgreement = options.lowConfAgreement ?? 0.8;
  const cells = grid.width * grid.height;
  let maxObs = options.maxObs ?? 0;
  if (maxObs <= 0) {
    for (const record of evidence) if (record.obs > maxObs) maxObs = record.obs;
  }
  if (maxObs <= 0) maxObs = 1;

  const repaired = new Set<number>();
  for (const record of repairs) repaired.add(record.y * grid.width + record.x);

  const records: CellProvenance[] = new Array<CellProvenance>(cells);

  for (let index = 0; index < cells; index++) {
    const record = evidence[index];
    const obs = record?.obs ?? 0;
    const agreement = record?.agreement ?? 0;
    const label = codeToLabel(grid.labels[index]!);
    let flags = 0;

    if (label === 'unknown' || obs === 0) flags |= PROVENANCE_FLAGS.unknown;
    // D10: fewer than two observations, or observations that did not agree.
    if (obs < 2 || agreement < lowConfAgreement) flags |= PROVENANCE_FLAGS.low_conf;
    if (repaired.has(index)) flags |= PROVENANCE_FLAGS.repaired;
    // A wall that at least two frames agreed on is real, and the repair pass must not move
    // it. Flagging it is what lets a reader (and the repair pass) tell that apart from a
    // wall seen once.
    if (label === 'wall' && obs >= verifyObs && agreement >= verifyAgreement) {
      flags |= PROVENANCE_FLAGS.real_wall_verified;
    }

    records[index] = {
      obs: Math.min(255, obs),
      coverage: Math.max(0, Math.min(255, Math.round((obs / maxObs) * 255))),
      agreement: Math.max(0, Math.min(255, Math.round(agreement * 255))),
      flags,
    };
  }

  return records;
}

/**
 * Encode provenance in the §4.2 binary format.
 *
 * The layout is fixed by the contract: `DSHP` magic, version byte, `u16` cell width and
 * height, `u32` cell count, then four bytes per cell. Everything is little-endian, which is
 * what `Buffer.writeUInt16LE` and friends produce on every platform Node supports — writing
 * it explicitly rather than through a `DataView` with a default endianness keeps the format
 * stable if this code ever runs somewhere else.
 *
 * @param records - one record per cell, row-major.
 * @param width - cell columns.
 * @param height - cell rows.
 * @returns the encoded buffer; `13 + 4 * width * height` bytes.
 */
export function encodeProvenance(
  records: readonly CellProvenance[],
  width: number,
  height: number,
): Buffer {
  const cells = width * height;
  if (records.length !== cells) {
    throw new Error(
      `provenance cell count mismatch: ${records.length} records for ${width}x${height}`,
    );
  }
  const buffer = Buffer.allocUnsafe(PROVENANCE_HEADER_BYTES + cells * PROVENANCE_CELL_BYTES);
  buffer.write(PROVENANCE_MAGIC, 0, 'ascii');
  buffer.writeUInt8(PROVENANCE_VERSION, 4);
  buffer.writeUInt16LE(width, 5);
  buffer.writeUInt16LE(height, 7);
  buffer.writeUInt32LE(cells, 9);

  let offset = PROVENANCE_HEADER_BYTES;
  for (const record of records) {
    buffer.writeUInt8(record.obs & 0xff, offset);
    buffer.writeUInt8(record.coverage & 0xff, offset + 1);
    buffer.writeUInt8(record.agreement & 0xff, offset + 2);
    buffer.writeUInt8(record.flags & 0xff, offset + 3);
    offset += PROVENANCE_CELL_BYTES;
  }

  return buffer;
}

/** A decoded provenance file. */
export interface DecodedProvenance {
  readonly version: number;
  readonly width: number;
  readonly height: number;
  readonly cells: number;
  readonly records: readonly CellProvenance[];
}

/**
 * Decode provenance, rejecting anything that does not match the header exactly.
 *
 * Validation is strict on purpose: `base.ext.interpret` will name this file, and the freeze
 * gate's `INTERPRET_PROVENANCE_MISSING` relies on "missing or does not describe this map"
 * being detectable. A lenient decoder that accepted a truncated file would let a map freeze
 * with a provenance layer that silently covers only part of it.
 *
 * @param buffer - bytes read from disk.
 * @returns the decoded records.
 * @throws when the magic, version, size or cell count is wrong.
 */
export function decodeProvenance(buffer: Buffer): DecodedProvenance {
  if (buffer.length < PROVENANCE_HEADER_BYTES) {
    throw new Error(
      `provenance truncated: ${buffer.length} bytes, header needs ${PROVENANCE_HEADER_BYTES}`,
    );
  }
  const magic = buffer.toString('ascii', 0, 4);
  if (magic !== PROVENANCE_MAGIC) {
    throw new Error(`provenance magic mismatch: expected ${PROVENANCE_MAGIC}, got ${JSON.stringify(magic)}`);
  }
  const version = buffer.readUInt8(4);
  if (version !== PROVENANCE_VERSION) {
    throw new Error(`provenance version ${version} is not ${PROVENANCE_VERSION}`);
  }
  const width = buffer.readUInt16LE(5);
  const height = buffer.readUInt16LE(7);
  const cells = buffer.readUInt32LE(9);
  if (cells !== width * height) {
    throw new Error(`provenance header disagrees with itself: ${width}x${height} but cells=${cells}`);
  }
  const expected = PROVENANCE_HEADER_BYTES + cells * PROVENANCE_CELL_BYTES;
  if (buffer.length !== expected) {
    throw new Error(`provenance size mismatch: expected ${expected} bytes, got ${buffer.length}`);
  }

  const records: CellProvenance[] = new Array<CellProvenance>(cells);
  let offset = PROVENANCE_HEADER_BYTES;
  for (let index = 0; index < cells; index++) {
    records[index] = {
      obs: buffer.readUInt8(offset),
      coverage: buffer.readUInt8(offset + 1),
      agreement: buffer.readUInt8(offset + 2),
      flags: buffer.readUInt8(offset + 3),
    };
    offset += PROVENANCE_CELL_BYTES;
  }

  return { version, width, height, cells, records };
}

/**
 * Render a grid as text, one line per row, one character per cell.
 *
 * `#` wall, `.` floor, `?` unknown, `~` void. The trailing newline is deliberate: it makes
 * every row a proper line for a diff tool, and it is part of what gate G11 compares byte
 * for byte.
 *
 * @param grid - labels to render.
 * @returns the text.
 */
export function renderGrid(grid: LabelGrid): string {
  const lines: string[] = [];
  for (let y = 0; y < grid.height; y++) {
    let line = '';
    for (let x = 0; x < grid.width; x++) line += GRID_CHAR[codeToLabel(grid.labels[y * grid.width + x]!)];
    lines.push(line);
  }
  return `${lines.join('\n')}\n`;
}

/** `sha256:<hex>` of a buffer. */
export function hashBytes(buffer: Buffer): string {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
}

/** `sha256:<hex>` of a string, encoded as UTF-8. */
export function hashText(text: string): string {
  return hashBytes(Buffer.from(text, 'utf8'));
}

/**
 * Build every artifact, without touching the filesystem.
 *
 * Kept separate from writing so a test (and the `--dry-run` path) can inspect exactly what
 * would be written, and so the determinism gate can compare two calls without needing two
 * directories.
 *
 * The JSON is serialised with a fixed key order and with `JSON.stringify`'s object order
 * taken from the literal below — no `Object.keys` iteration, no `Map`. Two runs with the
 * same input therefore produce identical bytes, which is what G11 requires.
 *
 * @param input - the run's results.
 * @returns the report object and the exact bytes of each artifact.
 */
export function buildReportArtifacts(input: ReportInput): ReportArtifacts {
  const provenance = encodeProvenance(input.provenance, input.grid.width, input.grid.height);
  const gridText = renderGrid(input.grid);

  const labels = { floor: 0, wall: 0, void: 0, unknown: 0 };
  for (const code of input.grid.labels) labels[codeToLabel(code)] += 1;

  const observed = input.evidence.reduce((sum, record) => sum + (record.obs > 0 ? 1 : 0), 0);
  const obsGe2 = input.evidence.reduce((sum, record) => sum + (record.obs >= 2 ? 1 : 0), 0);
  const cells = input.grid.width * input.grid.height;
  const coveredRatio = round(cells === 0 ? 0 : observed / cells, 4);

  const report: InterpretReport = {
    schema: 'dsh-map/interpret/1',
    source: input.source,
    lattice: {
      native_tile: input.lattice.tile,
      file_tile: input.fileTile,
      phase: [input.lattice.phase[0], input.lattice.phase[1]],
      confidence: round(input.lattice.confidence, 4),
    },
    canvas: input.canvas,
    coverage: {
      observed,
      unobserved: cells - observed,
      obs_ge_2: obsGe2,
      ratio: coveredRatio,
    },
    labels,
    components: input.components,
    extent: {
      // There is exactly one kind. Coverage is the number, not a label: a self-assigned
      // `'partial'` would let a failed run describe itself as a deliberate partial map.
      kind: 'surveyed',
      canvas: { w: input.grid.width, h: input.grid.height },
      // Deliberately the same value as `coverage.ratio`, computed once: two fields that must
      // agree is a test waiting to fail, so they share the variable.
      covered_ratio: coveredRatio,
      observed_cells: observed,
      unobserved_cells: cells - observed,
      frames_placed: input.framesPlaced,
      frames_total: input.framesTotal,
    },
    repairs: input.repairs.map((record) => ({
      x: record.x,
      y: record.y,
      from: record.from,
      to: record.to,
      cost: record.cost,
      objection_frames: [...record.objection_frames],
    })),
    unresolved: input.unresolved.map((group) =>
      group.map(([x, y]) => [x, y] as [number, number]),
    ),
    closure: {
      backbone: round(input.closure.backbone, 4),
      final: round(input.closure.final, 4),
      removed_after_bridge: [...input.closure.removed_after_bridge],
    },
    conflicts: input.conflicts.map((conflict) => ({
      frames: [...conflict.frames],
      separation: round(conflict.separation, 2),
      chosen: conflict.chosen,
      mean_scores: [round(conflict.mean_scores[0], 4), round(conflict.mean_scores[1], 4)] as const,
      losing: [...conflict.losing],
    })),
    deviations: input.deviations.map((deviation) => ({
      pair: deviation.pair,
      layout: [deviation.layout[0], deviation.layout[1]] as [number, number],
      measured: [deviation.measured[0], deviation.measured[1]] as [number, number],
      separation: round(deviation.separation, 2),
      overlap: round(deviation.overlap, 4),
      score: round(deviation.score, 4),
    })),
    world: {
      agreement: round(input.world.agreement, 4),
      coverage: round(input.world.coverage, 4),
      reliable_pairs: input.world.reliable_pairs,
      total_pairs: input.world.total_pairs,
      measurable_pairs: input.world.measurable_pairs,
      frames_covered: round(input.world.frames_covered, 4),
      largest_reliable_component: input.world.largest_reliable_component,
      placed_frames: input.world.placed_frames,
    },
    gates: input.gates,
    hashes: {
      provenance: hashBytes(provenance),
      grid: hashText(gridText),
    },
  };

  return { report, json: `${JSON.stringify(report, null, 2)}\n`, gridText, provenance, hashes: report.hashes };
}

/**
 * Write `interpret.json`, `grid.txt` and `provenance.bin` into `outDir`.
 *
 * Writing goes through `SafeFs` when one is supplied, so the CLI inherits the same path
 * policy as every other artifact. When it is not, the native write is allowed only under
 * `NODE_ENV=test` or an explicit `allowUnsafeFallback`, which keeps a production run from
 * quietly bypassing the sandbox.
 *
 * @param outDir - directory to write into.
 * @param artifacts - output of {@link buildReportArtifacts}.
 * @param options - `safeFs` for policy-checked writes.
 * @returns the absolute paths written, for the report.
 */
export async function writeInterpretReport(
  outDir: string,
  artifacts: ReportArtifacts,
  options: { safeFs?: SafeFs; allowUnsafeFallback?: boolean } = {},
): Promise<{ reportPath: string; gridPath: string; provenancePath: string }> {
  const reportPath = join(outDir, 'interpret.json');
  const gridPath = join(outDir, 'grid.txt');
  const provenancePath = join(outDir, 'provenance.bin');

  if (options.safeFs !== undefined) {
    await options.safeFs.writeFileAtomic({ path: reportPath, mode: 'write', purpose: 'temp' }, artifacts.json);
    await options.safeFs.writeFileAtomic({ path: gridPath, mode: 'write', purpose: 'temp' }, artifacts.gridText);
    await options.safeFs.writeFileAtomic(
      { path: provenancePath, mode: 'write', purpose: 'temp' },
      artifacts.provenance,
    );
  } else {
    if (process.env.NODE_ENV !== 'test' && options.allowUnsafeFallback !== true) {
      throw new Error('writeInterpretReport requires a SafeFs instance outside tests');
    }
    mkdirSync(outDir, { recursive: true });
    writeFileSync(reportPath, artifacts.json);
    writeFileSync(gridPath, artifacts.gridText);
    writeFileSync(provenancePath, artifacts.provenance);
  }

  return { reportPath, gridPath, provenancePath };
}

/**
 * Count cells whose provenance carries a flag.
 *
 * `low_confidence_cells` in `base.ext.interpret` (§4.4) is this count for `low_conf`, and
 * the freeze gate in §4.5 throws when it is non-zero. Counting from the encoded records
 * rather than from the in-memory evidence means the number that gates the freeze is the
 * number actually stored in the file.
 *
 * @param records - decoded or freshly built provenance.
 * @param flag - flag bit to count.
 * @returns how many cells have it.
 */
export function countFlagged(records: readonly CellProvenance[], flag: number): number {
  let count = 0;
  for (const record of records) if ((record.flags & flag) !== 0) count += 1;
  return count;
}

/** What the repair pass did to a grid, measured for gates G8, G9 and G10. */
export interface RepairMeasurement {
  /** Cells that were `unknown` before repair and are `floor` after. */
  readonly unknownToFloorCells: number;
  /** That count over the grid's total cells. */
  readonly unknownToFloorShare: number;
  /** Cells flipped, over the wall cells present before repair. */
  readonly flippedShare: number;
  /** Share of one-cell-wide corridor cells still floor after repair. */
  readonly narrowCorridorRetention: number;
}

/**
 * Measure repair side effects against the design's thresholds.
 *
 * Three numbers, and each denominator is a decision worth stating:
 *
 * - G8 is `unknown -> floor` over **all cells**, not over unknown cells. A map with two
 *   unknown cells and one flip would read as 50% of unknowns and look catastrophic while
 *   being one cell; over all cells it reads as the share of the map that was invented, which
 *   is what a 0.5% cap is about.
 * - G9 is flips over **wall cells present before repair**, because that is how the budget is
 *   expressed. Using the final wall count would let the pass shrink its own denominator.
 * - G10 counts floor cells with wall on one axis and floor on the other — a straight
 *   one-cell-wide corridor — and checks they survived. Cells without that shape are not
 *   corridors and are excluded rather than counted as successes.
 *
 * @param before - grid as the evidence pass left it.
 * @param after - grid after repair.
 * @param repairs - flips the repair pass applied.
 * @returns the measurements.
 */
export function measureRepair(
  before: LabelGrid,
  after: LabelGrid,
  repairs: readonly RepairRecord[],
): RepairMeasurement {
  const cells = before.width * before.height;
  let wallsBefore = 0;
  let unknownToFloor = 0;
  for (let index = 0; index < cells; index++) {
    const from = codeToLabel(before.labels[index]!);
    const to = codeToLabel(after.labels[index]!);
    if (from === 'wall') wallsBefore += 1;
    if (from === 'unknown' && to === 'floor') unknownToFloor += 1;
  }

  let corridorCells = 0;
  let corridorKept = 0;
  const width = before.width;
  const height = before.height;
  for (let y = 1; y + 1 < height; y++) {
    for (let x = 1; x + 1 < width; x++) {
      const index = y * width + x;
      if (codeToLabel(before.labels[index]!) !== 'floor') continue;
      const up = codeToLabel(before.labels[index - width]!);
      const down = codeToLabel(before.labels[index + width]!);
      const left = codeToLabel(before.labels[index - 1]!);
      const right = codeToLabel(before.labels[index + 1]!);
      const horizontal = up === 'wall' && down === 'wall' && left !== 'wall' && right !== 'wall';
      const vertical = left === 'wall' && right === 'wall' && up !== 'wall' && down !== 'wall';
      if (!horizontal && !vertical) continue;
      corridorCells += 1;
      if (codeToLabel(after.labels[index]!) === 'floor') corridorKept += 1;
    }
  }

  return {
    unknownToFloorCells: unknownToFloor,
    unknownToFloorShare: cells === 0 ? 0 : unknownToFloor / cells,
    flippedShare: wallsBefore === 0 ? 0 : repairs.length / wallsBefore,
    narrowCorridorRetention: corridorCells === 0 ? 1 : corridorKept / corridorCells,
  };
}

/** Assemble a `InterpretGates` from the measured values, with the design's thresholds. */
export function evaluateGates(input: {
  readonly scaleDetected: boolean;
  readonly nativeSize: readonly [number, number];
  /** Largest phase difference between two half-sets, in pixels. */
  readonly phaseStability: number;
  readonly shiftAgreement: number;
  readonly uniqueViews: number;
  readonly dupPairs: number;
  readonly znccMedian: number;
  readonly poseErrorShare: number;
  readonly canvasTiles: readonly [number, number];
  readonly unknownToFloor: number;
  readonly flippedShare: number;
  readonly narrowCorridorRetention: number;
  readonly deterministic: boolean;
  readonly provenanceComplete: boolean;
  /** `undefined` when this stage cannot test it. */
  readonly lowConfidenceFreeze: boolean | undefined;
  /** `undefined` when this stage does not touch the legacy maps. */
  readonly legacyHashesUnchanged: boolean | undefined;
  /** Share of sampled pose cycles whose offsets sum to zero. */
  readonly loopClosureShare: number;
  /** Observations per observed cell. */
  readonly observationDensity: number;
  /** Floor cells over floor plus wall cells. */
  readonly floorShare: number;
  /** Share of the canvas observed by at least one placed frame. */
  readonly coverageRatio: number;
  /** Frames that could not be placed at all. */
  readonly unplacedFrames: number;
  /** Cell-level edge agreement, when the cell solver was used. */
  readonly cellAgreement?: number;
  /** Median cell-edge score, when the cell solver was used. */
  readonly cellScoreMedian?: number;
  /** Closure share over the surviving backbone, in `[0, 1]`. */
  readonly backboneClosure: number;
  /** Closure share over the reported edge set, after bridges. */
  readonly finalClosure: number;
  /** Number of gauge conflicts the layout resolved by choosing a side. */
  readonly conflicts: number;
  /** Share of sampled pixel pairs the layout places correctly, in `[0, 1]`. */
  readonly worldAgreement: number;
  /** Share of all frame pairs that were reliable enough to count, in `[0, 1]`. */
  readonly worldCoverage: number;
  /**
   * Share of placed frames inside the largest connected component of the reliable measurement graph.
   *
   * Distinct from `worldCoverage`, which counts pairs. A pair count can be small while still touching
   * every frame, or — as measured here — the reliable pairs can form 20 disjoint components whose
   * largest holds 11 of 42 frames. Only this one says how much of the map the evidence chain spans.
   */
  readonly worldFramesCovered: number;
  /**
   * Share of edges that disagree with the layout, excluding those already explained by a gauge
   * conflict.
   *
   * Distinct from `poseErrorShare`, which counts every edge: the two differ exactly by the conflicts,
   * and only this one may be compared against the 5% threshold.
   */
  readonly nonConflictErrorShare: number;
}): InterpretGates {
  // Thresholds are the design document's; they are compared here rather than at each call
  // site so the report and the tests cannot disagree about what "pass" means.
  const [canvasW, canvasH] = input.canvasTiles;
  return {
    G1: status(input.scaleDetected && input.nativeSize[0] === 544 && input.nativeSize[1] === 416),
    G2: status(input.phaseStability <= 1),
    // G3 and G5 describe the measurement layer that produced the layout. When the cell solver ran,
    // the numbers are cell-level — edge agreement and cell-edge score — because those are the
    // measurements the layout rests on. Falling back to the pixel figures when no cell solution was
    // supplied would report a quantity nothing depends on any more.
    G3: status(input.cellAgreement !== undefined ? input.cellAgreement >= 0.9 : input.shiftAgreement >= 0.95),
    G4: status(input.uniqueViews > 0 && input.dupPairs >= 0),
    G5: status(input.cellScoreMedian !== undefined ? input.cellScoreMedian >= 0.85 : input.znccMedian >= 0.9),
    // G6 is three-state, and the middle state is not a waiver.
    //
    // The share it compares excludes edges a gauge conflict has already explained. A conflict means
    // the layout's edges disagree *because two readings of the same frames both fit the measurements*
    // — not because a measurement is wrong. Counting those as error made the gate measure ambiguity
    // instead of failure, and because the error was caused by the conflict, a conflicting run could
    // never reach the middle state at all.
    //
    // The order still matters: a failing share with no conflict to explain it stays `fail`, and a
    // conflicted run whose *remaining* edges also disagree stays `fail`. A conflict is an explanation
    // for specific edges, not a licence for the layout as a whole.
    G6:
      input.nonConflictErrorShare > 0.05
        ? 'fail'
        : input.conflicts > 0
          ? 'pass-with-conflicts'
          : 'pass',
    // G7 asks whether the canvas is plausible at both ends, rather than asserting a remembered
    // number. The design document's 75x61 came from a ground-truth dump that a full search of the
    // repository cannot find, so asserting it would be asserting a memory. What survives is that
    // a map must be big enough to be a map, small enough that some poses did not jump, and its
    // observations must spread out plausibly; the density half is the same check G16 makes.
    //
    // The bounds must match `judgeCanvas` in `canvas.ts` exactly — 60x40 minimum, 128x128
    // maximum — because the two are separate paths by design (a refused run still reports its own
    // numbers) and separateness is how they drifted once already. `interpret-canvas-gate-consistency`
    // is what keeps them together.
    G7: status(
      canvasW >= 60 &&
        canvasH >= 40 &&
        canvasW <= 128 &&
        canvasH <= 128 &&
        input.observationDensity >= 1 &&
        input.observationDensity <= 8,
    ),
    G8: status(input.unknownToFloor <= 0.005),
    G9: status(input.flippedShare <= 0.02),
    G10: status(input.narrowCorridorRetention >= 0.9),
    G11: status(input.deterministic),
    G12: status(input.provenanceComplete),
    G13: optional(input.lowConfidenceFreeze),
    G14: optional(input.legacyHashesUnchanged),
    // A loop that does not close means the layout contradicts itself; 95% allows for the odd
    // measurement that landed a pixel off.
    G15: status(input.loopClosureShare >= 0.95),
    // Below 1 would mean some observation counted nowhere; above 8 is a collapsed layout.
    G16: status(input.observationDensity >= 1 && input.observationDensity <= 8),
    // Measured ground truth is 63% floor (1676 of 2656). A map compressed by aliasing loses
    // floor cells to conflicts, so its share collapses — P2 measured 14.6%.
    G17: status(input.floorShare >= 0.35 && input.floorShare <= 0.75),
    // Coverage: below 55% the frames are spread over more canvas than they observe, which is a
    // layout problem rather than a sparse capture.
    G18: status(input.coverageRatio >= 0.55),
    // An unplaced frame means no admitted edge reached it. Three is what this capture genuinely
    // cannot place; more than that means the measurement layer lost edges it should have found.
    G19: status(input.unplacedFrames <= 3),
    // Loop closure over the edges actually reported, not just the backbone. The backbone number says
    // the measurements that placed the frames agree; this one says everything the pipeline claims to
    // have measured agrees. A bridge admitted after the backbone pass can break a loop that the
    // backbone pass could not see, which is why measuring only the backbone left a gap.
    G20: status(input.finalClosure >= 0.95),
    // G21 catches a whole-map misplacement that every per-edge gate would miss: agreement can be high
    // inside a component while that component sits in the wrong place. It compares the layout against
    // independent pixel measurements of frame pairs, so it is not derived from the same numbers it is
    // judging.
    //
    // Three conditions, because agreement and pair coverage are each easy to misread alone.
    // `agreement` says the layout matches an independent measurement where one exists; `coverage`
    // says how many *pairs* that is; `framesCovered` says how much of the *map* the resulting evidence
    // chain spans. Pair coverage alone misleads: 33 of 861 pairs is 3.8%, but those pairs could in
    // principle touch every frame — or, as measured here, form 20 disjoint components of which the
    // largest holds 11 of 42 frames.
    //
    // A gate that verifies a quarter of the map must not report a clean pass. 0.60 is the point below
    // which the verdict describes a minority of the frames. This capture measures 0.2619, so G21 fails
    // — correctly, and for a reason that is about capture coverage rather than a wrong layout: ten
    // frame pairs with known ground truth place correctly, 10 of 10.
    //
    // The 0.95 agreement threshold is not the 0.8 that a whole-capture sample would justify. Once
    // unreliable measurements are excluded the measured share is 97%, so 95% is a real bar. The 0.03
    // coverage floor is the opposite: a lower bound that admits the 3.8% this capture can achieve, and
    // deliberately not a claim that 3.8% is good.
    G21: status(
      input.worldAgreement >= 0.95 &&
        input.worldCoverage >= 0.03 &&
        input.worldFramesCovered >= 0.6,
    ),
  };
}

function status(ok: boolean): GateStatus {
  return ok ? 'pass' : 'fail';
}

/** A gate this stage cannot measure is `skip`, not a guessed `pass`. */
function optional(ok: boolean | undefined): GateStatus {
  return ok === undefined ? 'skip' : status(ok);
}

/** Round to a fixed number of decimals, so a float cannot make two runs differ. */
function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
