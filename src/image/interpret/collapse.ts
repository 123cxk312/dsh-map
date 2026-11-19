import { codeToLabel, labelToCode, type CellEvidence, type CellLabel, type LabelGrid } from './types.ts';

/** Weighted votes for one cell, as they arrive from the evidence pass. */
export interface VoteTally {
  readonly floor: number;
  readonly wall: number;
  readonly void: number;
  /** Observations whose verdict fell in the dead band and supported no label. */
  readonly abstain: number;
}

/** The decision a tally supports. */
export interface VoteDecision {
  readonly label: CellLabel;
  /** Winning weight over total weight, abstentions included. */
  readonly agreement: number;
}

/**
 * Decide a cell's label from its weighted votes.
 *
 * Three rules, all of which the data forced:
 *
 * - The heaviest bucket wins. Weight, not count, because a frame with a clean pose is
 *   worth more than one that had to be snapped half a tile.
 * - Abstentions are a bucket. Without that, two frames that both found the window
 *   ambiguous would be silently outvoted by a single frame that guessed.
 * - A tie leaves the cell `unknown`. Picking the alphabetically first bucket would turn a
 *   50/50 cell into a confident wall and then into a repair target.
 *
 * @param tally - weighted votes.
 * @returns the label and the agreement that supports it.
 */
export function weightedVote(tally: VoteTally): VoteDecision {
  const total = tally.floor + tally.wall + tally.void + tally.abstain;
  if (total <= 0) return { label: 'unknown', agreement: 0 };

  const buckets: Array<{ label: Exclude<CellLabel, 'unknown'>; weight: number }> = [
    { label: 'floor', weight: tally.floor },
    { label: 'wall', weight: tally.wall },
    { label: 'void', weight: tally.void },
  ];
  buckets.sort((a, b) => b.weight - a.weight);
  const winner = buckets[0]!;
  const runnerUp = Math.max(buckets[1]?.weight ?? 0, tally.abstain);
  const agreement = winner.weight / total;

  // A winner that does not beat the runner-up is a tie, not a decision. `>` rather than
  // `>=` so an exact tie stays unknown.
  if (winner.weight <= 0 || winner.weight <= runnerUp) {
    return { label: 'unknown', agreement };
  }
  return { label: winner.label, agreement };
}

/** Options for the narrow-band smoothing pass. */
export interface SmoothOptions {
  /** Lower edge of the band, exclusive. Default 0.3. */
  readonly minAgreement?: number;
  /** Upper edge of the band, exclusive. Default 0.7. */
  readonly maxAgreement?: number;
}

/** Report of what smoothing changed. */
export interface SmoothResult {
  readonly grid: LabelGrid;
  readonly changed: number;
  /** Cells inside the band that were examined. */
  readonly examined: number;
}

/**
 * Break ties using neighbours, but only for cells whose evidence is genuinely marginal.
 *
 * A cell that four frames call floor and one calls wall has agreement 0.8 and needs no
 * help. A cell that one frame calls floor and one calls wall has agreement 0.5 — the
 * evidence stated no preference, but a corridor is usually surrounded by floor, and that
 * context is real information about a dungeon rather than a guess about pixels.
 *
 * The band is `0.3 < agreement < 0.7`, from the design document. Outs it:
 *
 * - `agreement <= 0.3` is a cell where several frames disagreed outright. Neighbours
 *   cannot settle that; it belongs to the repair/unresolved path, which records what it
 *   did.
 * - `agreement >= 0.7` is already decided, and letting neighbours overrule a 0.7 would
 *   make the pass able to erase evidence.
 *
 * Smoothing only ever swaps `floor` and `wall`. It never produces `unknown` and never
 * consumes it: a cell the classifier could not decide stays undecided, because turning it
 * into floor is precisely the "invented floor" that gate G8 caps at 0.5%.
 *
 * **A cell may only become a label it has at least one vote for.** Without that rule the
 * pass manufactures walls: measured on the real capture, plain neighbour-majority flipped
 * 23 cells and moved the floor count *down* by 15, i.e. most of its work was inventing
 * walls in corridors. A frame that saw floor and never saw brick is evidence that brick is
 * not there, and a neighbour majority must not overrule it.
 *
 * Reads are taken from the *input* grid and written to a copy, so a cell's new label cannot
 * influence its neighbour's decision within the same pass. That is what makes the result
 * independent of iteration order and therefore byte-reproducible.
 *
 * @param grid - labels before smoothing.
 * @param evidence - per-cell evidence, parallel to `grid.labels`.
 * @param options - band edges.
 * @returns the smoothed grid and how many cells changed.
 */
export function smoothBand(
  grid: LabelGrid,
  evidence: readonly CellEvidence[],
  options: SmoothOptions = {},
): SmoothResult {
  const minAgreement = options.minAgreement ?? 0.3;
  const maxAgreement = options.maxAgreement ?? 0.7;
  const width = grid.width;
  const height = grid.height;
  const labels = Uint8Array.from(grid.labels);
  let changed = 0;
  let examined = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const current = codeToLabel(grid.labels[index]!);
      if (current !== 'floor' && current !== 'wall') continue;
      const record = evidence[index];
      if (record === undefined) continue;
      if (!(record.agreement > minAgreement && record.agreement < maxAgreement)) continue;
      examined += 1;

      let floorNeighbours = 0;
      let wallNeighbours = 0;
      for (const [nx, ny] of [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ] as const) {
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const label = codeToLabel(grid.labels[ny * width + nx]!);
        if (label === 'floor') floorNeighbours += 1;
        else if (label === 'wall') wallNeighbours += 1;
      }

      // A strict majority of the *classified* neighbours, not of all four: a cell beside a
      // void should not need three floor neighbours to be called floor.
      const total = floorNeighbours + wallNeighbours;
      if (total < 2) continue;
      if (floorNeighbours === wallNeighbours) continue;
      const winner: 'floor' | 'wall' = floorNeighbours > wallNeighbours ? 'floor' : 'wall';
      if (winner === current) continue;
      // The cell must have heard this label from at least one frame. A frame that reported
      // clean floor is positive evidence that brick is absent; a neighbour count is not
      // enough to overrule it.
      if (!hasVoteFor(record, winner)) continue;
      labels[index] = labelToCode(winner);
      changed += 1;
    }
  }

  return { grid: { width, height, labels }, changed, examined };
}

/** Whether a cell's own evidence contains at least one vote for `label`. */
function hasVoteFor(record: CellEvidence, label: 'floor' | 'wall'): boolean {
  if (label === 'floor') return record.floor_frames.length > 0 || record.votes.floor > 0;
  return record.wall_frames.length > 0 || record.votes.wall > 0;
}

/** Copy a grid, so a caller can compare before and after without aliasing. */
export function cloneGrid(grid: LabelGrid): LabelGrid {
  return { width: grid.width, height: grid.height, labels: Uint8Array.from(grid.labels) };
}
