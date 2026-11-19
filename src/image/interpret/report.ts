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
}

/** The artifacts one report write produced, in memory. */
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
      ratio: round(cells === 0 ? 0 : observed / cells, 4),
    },
    labels,
    components: input.components,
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
}): InterpretGates {
  // Thresholds are the design document's; they are compared here rather than at each call
  // site so the report and the tests cannot disagree about what "pass" means.
  const [canvasW, canvasH] = input.canvasTiles;
  return {
    G1: status(input.scaleDetected && input.nativeSize[0] === 544 && input.nativeSize[1] === 416),
    G2: status(input.phaseStability <= 1),
    G3: status(input.shiftAgreement >= 0.95),
    G4: status(input.uniqueViews > 0 && input.dupPairs >= 0),
    G5: status(input.znccMedian >= 0.9),
    G6: status(input.poseErrorShare <= 0.05),
    G7: status(Math.abs(canvasW - 75) <= 2 && Math.abs(canvasH - 61) <= 2),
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
