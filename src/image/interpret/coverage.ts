/**
 * Coverage arithmetic for a placed layout.
 *
 * These numbers exist because the layout's *shape* can be wrong while every individual measurement
 * is satisfied. A compressed layout puts many frames over few cells, which shows up as an
 * implausible observation density even when the agreement rate looks fine; a layout that spread the
 * frames too far apart shows up as a coverage ratio too low to be a survey. Neither is visible in
 * the edge residuals, which is why they are measured separately.
 */

/** How much of the canvas the placed frames actually see. */
export interface CoverageEstimate {
  /** Cells observed by at least one placed frame. */
  readonly covered: number;
  /** Canvas area in cells. */
  readonly area: number;
  /** `covered / area`. */
  readonly ratio: number;
  /** Total observations: placed frames times cells per frame. */
  readonly observations: number;
  /**
   * Observations per covered cell.
   *
   * The denominator is `covered`, not `area`. Using the canvas area would make the number shrink as
   * unobserved space grows, so a layout that pushed frames apart — exactly the failure this is
   * meant to catch — would look *better*. The review's ground truth is 3.66 on this measure; a
   * collapsed layout reads 15 or more.
   */
  readonly density: number;
}

/** Thrown when the coverage numbers cannot describe a real capture. */
export class InterpretCoverageError extends Error {
  readonly code: 'INTERPRET_COVERAGE_TOO_LOW' | 'INTERPRET_COVERAGE_DENSITY';
  readonly estimate: CoverageEstimate;

  constructor(
    code: 'INTERPRET_COVERAGE_TOO_LOW' | 'INTERPRET_COVERAGE_DENSITY',
    message: string,
    estimate: CoverageEstimate,
  ) {
    super(message);
    this.name = 'InterpretCoverageError';
    this.code = code;
    this.estimate = estimate;
  }
}

/**
 * Estimate how much of the canvas the placed frames cover.
 *
 * The footprint of a frame is its cell grid (`cols x rows`), not its pixel size, so the arithmetic
 * is in the same units as the poses. Frames are assumed not to overlap themselves, which is what
 * `cells` describes.
 *
 * @param poses - frame origins in whole cells.
 * @param cells - one frame's grid size in cells.
 * @param extent - canvas size in cells.
 * @returns the coverage estimate.
 */
export function estimateCoverage(
  poses: ReadonlyMap<number, readonly [number, number]>,
  cells: { cols: number; rows: number },
  extent: { w: number; h: number },
): CoverageEstimate {
  const area = Math.max(0, extent.w) * Math.max(0, extent.h);
  const seen = new Uint8Array(area);
  let observations = 0;

  for (const [x, y] of poses.values()) {
    for (let row = 0; row < cells.rows; row++) {
      const canvasY = y + row;
      if (canvasY < 0 || canvasY >= extent.h) continue;
      for (let col = 0; col < cells.cols; col++) {
        const canvasX = x + col;
        if (canvasX < 0 || canvasX >= extent.w) continue;
        const index = canvasY * extent.w + canvasX;
        seen[index] = 1;
        observations += 1;
      }
    }
  }

  let covered = 0;
  for (const value of seen) if (value !== 0) covered += 1;

  return {
    covered,
    area,
    ratio: area === 0 ? 0 : covered / area,
    observations,
    density: covered === 0 ? 0 : observations / covered,
  };
}

/**
 * Reject coverage numbers that cannot describe a real survey.
 *
 * The bounds are the design's: at least 55% of the canvas observed, and between 1 and 8
 * observations per observed cell. Both are deliberately loose — the ground truth is 58% coverage at
 * 3.66 density — because their job is to catch a layout that is structurally wrong, not to grade a
 * good one.
 *
 * @param estimate - the measured coverage.
 * @param options - threshold overrides.
 * @throws {InterpretCoverageError} when a bound is violated.
 */
export function assertCoverage(
  estimate: CoverageEstimate,
  options: { readonly minRatio?: number; readonly minDensity?: number; readonly maxDensity?: number } = {},
): void {
  const minRatio = options.minRatio ?? 0.55;
  const minDensity = options.minDensity ?? 1;
  const maxDensity = options.maxDensity ?? 8;

  if (estimate.ratio < minRatio) {
    throw new InterpretCoverageError(
      'INTERPRET_COVERAGE_TOO_LOW',
      `covered ${(estimate.ratio * 100).toFixed(1)}% of the canvas, below the ${(minRatio * 100).toFixed(0)}% minimum; a layout that observes less than this is spread out, not surveyed`,
      estimate,
    );
  }
  if (estimate.density < minDensity || estimate.density > maxDensity) {
    throw new InterpretCoverageError(
      'INTERPRET_COVERAGE_DENSITY',
      `${estimate.density.toFixed(2)} observations per observed cell is outside [${String(minDensity)}, ${String(maxDensity)}]; too high means the frames piled up, too low means they barely overlap`,
      estimate,
    );
  }
}
