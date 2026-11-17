import type { CellLabel } from './types.ts';

/**
 * A classification verdict for one cell.
 *
 * `greenShare` and `brightness` stay continuous so a caller can see *why* a cell was
 * classified, and so a cross-frame vote can weight a 0.9 differently from a 0.56.
 * Collapsing to a label at capture time would throw that away.
 */
export interface CellVerdict {
  /** Semantic label. `unknown` is a real outcome, not a failure. */
  readonly label: CellLabel;
  /** Fraction of the core area that reads as floor, 0..1. */
  readonly greenShare: number;
  /** Mean luminance of the core area, 0..255. */
  readonly brightness: number;
  /** 0..1: distance from the decision band, so 0.9 and 0.56 are not equal. */
  readonly confidence: number;
}

/**
 * The floor test.
 *
 * The obvious rule — "green channel dominates red and blue" — does not work on this
 * capture. Measured on the real frames, the floor is olive `rgb(109,121,90)` and the
 * wall is brick `rgb(132,98,65)`; both are dark and neither is *green* in the saturated
 * sense, so `g > r + 12 && g > b + 12` classified 142 of 180 floor cells as wall and
 * reported a median green share of 0.00.
 *
 * The reliable signal is the red reference: on floor pixels `g - r` has a median of +16
 * and a 10th percentile of +3, while on wall pixels it has a median of -47 and a 90th
 * percentile of +9. The two distributions do not overlap around zero, so a threshold
 * near the middle of the gap separates them with room on both sides.
 *
 * The band between the thresholds is deliberate: a cell whose window is half on the
 * seam genuinely does not support either label, and saying so is what keeps a misplaced
 * window from becoming a wall.
 */
export const FLOOR_G_R = 6;
/** At or below this `g - r` the cell is wall. */
export const WALL_G_R = -6;

/**
 * Classify one cell of the vent-and-brick capture.
 *
 * Only the central 8x8 block is measured. The cell border is where the *next* cell's
 * content bleeds in when the phase is off by a pixel or two, and a colour test is
 * exactly what a mixed edge misleads; the centre is the part that belongs to this cell
 * under any small phase error.
 *
 * @param px - native RGB, three bytes per pixel, `tileSize * tileSize * 3` bytes.
 * @param tileSize - native pixels per side (32 for this capture).
 * @returns the verdict, including the continuous values it was derived from.
 */
export function classifyVentBrick(px: Buffer, tileSize: number): CellVerdict {
  const core = Math.max(2, Math.min(8, Math.floor(tileSize / 4)));
  const inset = Math.max(0, Math.floor((tileSize - core) / 2));
  let floorish = 0;
  let total = 0;
  let brightness = 0;
  let greenRed = 0;

  for (let y = inset; y < inset + core && y < tileSize; y++) {
    for (let x = inset; x < inset + core && x < tileSize; x++) {
      const offset = (y * tileSize + x) * 3;
      const r = px[offset] ?? 0;
      const g = px[offset + 1] ?? 0;
      const b = px[offset + 2] ?? 0;
      if (g - r >= FLOOR_G_R) floorish += 1;
      greenRed += g - r;
      brightness += (r * 299 + g * 587 + b * 114) / 1000;
      total += 1;
    }
  }

  if (total === 0) {
    return { label: 'unknown', greenShare: 0, brightness: 0, confidence: 0 };
  }
  const greenShare = floorish / total;
  const meanBrightness = brightness / total;
  const meanGreenRed = greenRed / total;

  let label: CellLabel;
  let confidence: number;
  if (meanGreenRed >= FLOOR_G_R) {
    label = 'floor';
    // Measured on the real capture: floor `g - r` has a median of 16. Scaling by 16
    // means a typical floor cell reads about 0.6 rather than 0.25, which is what makes
    // the value useful as a cross-frame vote weight.
    confidence = (meanGreenRed - FLOOR_G_R) / 16;
  } else if (meanGreenRed <= WALL_G_R) {
    label = 'wall';
    // Wall `g - r` has a median of -47, so 40 is the natural scale on this side.
    confidence = (WALL_G_R - meanGreenRed) / 40;
  } else {
    // Inside the dead band: the evidence supports neither reading. Reporting `unknown`
    // is what stops a misaligned window from becoming a wall.
    label = 'unknown';
    confidence = 0;
  }

  return {
    label,
    greenShare,
    brightness: meanBrightness,
    confidence: Math.max(0, Math.min(1, confidence)),
  };
}
