import { codeToLabel, labelToCode, type CellEvidence, type LabelGrid, type RepairRecord, type RepairOutcome } from './types.ts';

/** Cost of crossing one cell that is already floor. */
const COST_FLOOR = 0;
/** Cost of crossing one cell that has to be flipped. */
const COST_FLIP = 1;
/** Distance used for "unreachable". */
const INF = 0x3fffffff;

/** Options for {@link repairConnectivity}. */
export interface RepairOptions {
  /** Maximum number of cells that may be flipped. */
  readonly budget: number;
  /** Frames that must have argued for floor before a cell may be flipped. Default 2. */
  readonly minObjectionVotes?: number;
  /** Observations needed before a wall counts as verified. Default 2. */
  readonly verifyObs?: number;
  /** Agreement at or above which a wall counts as verified. Default 0.8. */
  readonly verifyAgreement?: number;
}

/**
 * Compute the default repair budget for a grid.
 *
 * The design document's rule is `max(4, 0.02 * wallCells)`. The floor of 4 exists so a
 * small grid can still be repaired at all; the 2% term is what keeps the pass from carving
 * a new layout. They disagree on grids with fewer than 200 walls, where 4 is more than 2%
 * — gate G9 then measures the actual ratio, and this function is deliberately not the
 * place that hides the difference.
 *
 * @param grid - the grid whose wall cells are counted.
 * @returns the number of cells that may be flipped.
 */
export function defaultBudget(grid: LabelGrid): number {
  let walls = 0;
  for (const code of grid.labels) if (codeToLabel(code) === 'wall') walls += 1;
  return Math.max(4, Math.round(walls * 0.02));
}

/**
 * Join floor components by flipping cells that have weak evidence, under a budget.
 *
 * The pass exists because the original import produced four floor components whose
 * separation was *not* a design: measured on the source capture, 43 isolated tiles were
 * 100% unanimous walls, so some disconnection is real. The rule that distinguishes them
 * from an artefact is evidence: a cell may only be flipped when at least two frames
 * independently argued that it is floor, and when the aggregate never reached the
 * D10 confidence that marks a wall as verified. Everything else stays a wall.
 *
 * Algorithm, as the design document specifies:
 *
 * 1. Components are 4-connected floor cells.
 * 2. A cell may be crossed if it is floor (cost 0) or flippable (cost 1). Anything else is
 *    impassable, which is how a verified wall blocks a shortcut.
 * 3. Each round runs one 0-1 BFS from *every* cell of the growing main component at once.
 *    That yields, in a single pass, the cheapest connection to every other component — the
 *    same edges Prim's algorithm would consider — instead of measuring all pairs.
 * 4. The cheapest affordable component is joined, its connector recounted against the
 *    budget, and the round repeats.
 * 5. Components still unjoined when the budget runs out are reported in `unresolved`
 *    rather than forced.
 *
 * Three properties are deliberate:
 *
 * - The result is deterministic. Ties are broken by component size then by cell order, and
 *   the traversal order is fixed, so the same input produces the same grid byte for byte.
 * - `unknown` cells may be crossed but never become `void`, and `void` cells are never
 *   crossed. Turning unknown into floor is capped by gate G8 precisely because it is the
 *   easy wrong answer.
 * - Flipping does not touch `evidence`. The evidence records what was observed; the repair
 *   is recorded separately, so a reader can always recover the original verdict.
 *
 * @param grid - the label grid to repair; not mutated.
 * @param evidence - per-cell evidence, parallel to `grid.labels`.
 * @param options - budget and the objection threshold.
 * @returns the repaired grid, the flips, and the components that remain separate.
 */
export function repairConnectivity(
  grid: LabelGrid,
  evidence: readonly CellEvidence[],
  options: RepairOptions,
): RepairOutcome {
  const width = grid.width;
  const height = grid.height;
  const cells = width * height;
  const budget = Math.max(0, Math.trunc(options.budget));
  const minObjection = Math.max(1, Math.trunc(options.minObjectionVotes ?? 2));
  const verifyObs = Math.max(1, Math.trunc(options.verifyObs ?? 2));
  const verifyAgreement = options.verifyAgreement ?? 0.8;

  const labels = Uint8Array.from(grid.labels);
  const before = componentsOf(labels, width, height);
  const repairs: RepairRecord[] = [];
  let spent = 0;

  const initial = before.groups.length;
  if (initial > 1 && budget > 0) {
    // Flippability is decided once, from the evidence, and does not change during the run.
    // Re-deciding after a flip would let the pass reason from its own output.
    const flippable = new Uint8Array(cells);
    for (let index = 0; index < cells; index++) {
      const label = codeToLabel(labels[index]!);
      if (label === 'floor' || label === 'void') continue;
      const record = evidence[index];
      if (record === undefined) continue;
      // A wall that two or more frames agreed on, at D10 confidence, is real. Flipping it
      // would be exactly the invented door the design forbids.
      if (label === 'wall' && record.obs >= verifyObs && record.agreement >= verifyAgreement) continue;
      // At least two distinct frames must have argued for floor here.
      if (record.floor_frames.length < minObjection) continue;
      flippable[index] = 1;
    }

    let round = 0;
    // Each round joins one component, so the loop is bounded by the component count. The
    // extra guard is for a pathological grid where a round makes no progress.
    while (round <= initial && spent < budget) {
      round += 1;
      const current = componentsOf(labels, width, height);
      if (current.groups.length <= 1) break;

      // The main component is the largest one; every other component is a candidate. A
      // smaller component joining the largest is what a corridor repair looks like.
      const main = current.groups[0]!;
      const reach = connectFrom(labels, flippable, width, height, main.cells);
      const candidate = cheapestConnection(current.groups, reach, labels, width);
      if (candidate === undefined) break;
      if (spent + candidate.path.length > budget) break;

      for (const index of candidate.path) {
        const x = index % width;
        const y = Math.floor(index / width);
        const from = codeToLabel(labels[index]!);
        if (from !== 'wall' && from !== 'unknown') continue;
        const record = evidence[index];
        labels[index] = labelToCode('floor');
        repairs.push({
          x,
          y,
          from,
          to: 'floor',
          cost: 1,
          objection_frames: record === undefined ? [] : [...record.floor_frames],
        });
        spent += 1;
      }
    }
  }

  const after = componentsOf(labels, width, height);
  const floorTotal = after.groups.reduce((sum, group) => sum + group.cells.length, 0);
  const largest = after.groups[0]?.cells.length ?? 0;
  // Component sizes are reported so a reader can tell "six real rooms" from "one room plus five
  // specks". Without them `after: 6` is unreadable, and D8's "keep real walls" rule cannot be
  // checked by anyone outside this module.
  const componentSizes = after.groups.map((group) => group.cells.length);

  // Every component beyond the largest is unresolved, with its cells listed so a reader can
  // see *where* the map is disconnected rather than only that it is.
  const unresolved: Array<Array<[number, number]>> = [];
  for (const group of after.groups.slice(1)) {
    unresolved.push(
      [...group.cells]
        .sort((a, b) => a - b)
        .map((index) => [index % width, Math.floor(index / width)] as [number, number]),
    );
  }

  return {
    grid: { width, height, labels },
    repairs,
    unresolved,
    componentsBefore: initial,
    componentsAfter: after.groups.length,
    largestShare: floorTotal === 0 ? 0 : largest / floorTotal,
    componentSizes,
    budgetLeft: Math.max(0, budget - spent),
  };
}

/** One connected group of floor cells. */
interface Component {
  readonly cells: number[];
}

/** Result of a component labelling pass. */
interface ComponentSet {
  /** Largest first, so `groups[0]` is always the main region. */
  readonly groups: Component[];
  readonly labelOf: Int32Array;
}

/**
 * Label the 4-connected floor components, largest first.
 *
 * Only `floor` counts. `unknown` is not walkable under D9 (walkable=0 + terrain=void), so
 * treating it as part of a component would report a connectivity the map does not have.
 */
function componentsOf(labels: Uint8Array, width: number, height: number): ComponentSet {
  const cells = width * height;
  const labelOf = new Int32Array(cells).fill(-1);
  const groups: Component[] = [];
  const stack: number[] = [];

  for (let start = 0; start < cells; start++) {
    if (labelOf[start] !== -1) continue;
    if (codeToLabel(labels[start]!) !== 'floor') continue;
    const id = groups.length;
    const members: number[] = [];
    stack.length = 0;
    stack.push(start);
    labelOf[start] = id;

    while (stack.length > 0) {
      const index = stack.pop()!;
      members.push(index);
      const x = index % width;
      const y = (index - x) / width;
      if (x > 0) visit(index - 1);
      if (x + 1 < width) visit(index + 1);
      if (y > 0) visit(index - width);
      if (y + 1 < height) visit(index + width);
    }

    function visit(next: number): void {
      if (labelOf[next] !== -1) return;
      if (codeToLabel(labels[next]!) !== 'floor') return;
      labelOf[next] = id;
      stack.push(next);
    }

    groups.push({ cells: members });
  }

  // Largest first; ties by lowest cell index so the order never depends on traversal.
  groups.sort((a, b) => {
    if (b.cells.length !== a.cells.length) return b.cells.length - a.cells.length;
    return (a.cells[0] ?? 0) - (b.cells[0] ?? 0);
  });

  // The sort moved groups, so the per-cell labels no longer match. Rebuild them.
  const remapped = new Int32Array(cells).fill(-1);
  for (const [id, group] of groups.entries()) {
    for (const index of group.cells) remapped[index] = id;
  }

  return { groups, labelOf: remapped };
}

/** Result of a 0-1 BFS from the main component. */
interface Reach {
  readonly dist: Int32Array;
  readonly prev: Int32Array;
}

/**
 * 0-1 BFS from every cell of the main component.
 *
 * Floor cells cost 0 and flippable cells cost 1, so `dist[i]` is the number of cells that
 * must be flipped to reach cell `i` from the main component. Because components are maximal
 * floor regions, a 0-cost edge can never leave the main component — every useful step costs
 * 1 — but the general form is kept: it stays correct if a future grid allows a cheaper
 * crossing.
 *
 * The deque is a pair of typed arrays with head and tail pointers. `Array.prototype.shift`
 * on a 4575-entry queue is O(n) per pop and would make the pass quadratic for no reason.
 */
function connectFrom(
  labels: Uint8Array,
  flippable: Uint8Array,
  width: number,
  height: number,
  sources: readonly number[],
): Reach {
  const cells = width * height;
  const dist = new Int32Array(cells).fill(INF);
  const prev = new Int32Array(cells).fill(-1);
  const capacity = Math.max(16, cells * 4);
  const queue = new Int32Array(capacity);
  let head = 0;
  let tail = 0;

  const pushBack = (value: number): void => {
    if (tail >= capacity) return;
    queue[tail] = value;
    tail += 1;
  };
  const pushFront = (value: number): void => {
    if (head <= 0) {
      // No room in front: shift the window. Happens at most a few times per pass.
      queue.copyWithin(1, head, tail);
      tail += 1 - head;
      head = 1;
    }
    head -= 1;
    queue[head] = value;
  };

  for (const source of sources) {
    if (dist[source] === 0) continue;
    dist[source] = 0;
    pushBack(source);
  }

  while (head < tail) {
    const index = queue[head]!;
    head += 1;
    const x = index % width;
    const y = (index - x) / width;
    const base = dist[index]!;

    for (let k = 0; k < 4; k++) {
      let next: number;
      if (k === 0) {
        if (x === 0) continue;
        next = index - 1;
      } else if (k === 1) {
        if (x + 1 >= width) continue;
        next = index + 1;
      } else if (k === 2) {
        if (y === 0) continue;
        next = index - width;
      } else {
        if (y + 1 >= height) continue;
        next = index + width;
      }

      const label = codeToLabel(labels[next]!);
      let weight: number;
      if (label === 'floor') weight = COST_FLOOR;
      else if (flippable[next] === 1) weight = COST_FLIP;
      else continue;

      const candidate = base + weight;
      if (candidate >= dist[next]!) continue;
      dist[next] = candidate;
      prev[next] = index;
      if (weight === 0) pushFront(next);
      else pushBack(next);
    }
  }

  return { dist, prev };
}

/** The cheapest other component reachable from the main component. */
interface Connection {
  /** Components joined by this connector, other than the main one. */
  readonly joined: number;
  /** Cells to flip, in traversal order from the main component outwards. */
  readonly path: number[];
  readonly cost: number;
}

/**
 * Pick the cheapest component to join, and the cells that connecting it flips.
 *
 * Ties are broken by component size then by the first cell index. Without a fixed rule the
 * pass would depend on Map iteration order, and gate G11 requires two runs to produce
 * byte-identical output.
 *
 * A connector can run *through* a third component on its way. That component is then
 * joined for free, which is why `joined` is a list rather than a single id: reporting only
 * one would leave `unresolved` claiming a separation that no longer exists.
 */
function cheapestConnection(
  groups: readonly Component[],
  reach: Reach,
  labels: Uint8Array,
  width: number,
): Connection | undefined {
  let best: { group: number; cost: number; cell: number } | undefined;

  for (let id = 1; id < groups.length; id++) {
    const group = groups[id]!;
    let groupCost = INF;
    let groupCell = -1;
    for (const index of group.cells) {
      const value = reach.dist[index]!;
      if (value < groupCost) {
        groupCost = value;
        groupCell = index;
      }
    }
    if (groupCost >= INF || groupCell < 0) continue;
    if (
      best === undefined ||
      groupCost < best.cost ||
      (groupCost === best.cost && group.cells.length > groups[best.group]!.cells.length) ||
      (groupCost === best.cost &&
        group.cells.length === groups[best.group]!.cells.length &&
        groupCell < best.cell)
    ) {
      best = { group: id, cost: groupCost, cell: groupCell };
    }
  }

  if (best === undefined) return undefined;

  // Walk back to the main component, then reverse: the path must be applied from the main
  // component outwards so `from` is read off the pre-repair grid.
  const path: number[] = [];
  let cursor = best.cell;
  const guard = labels.length + 1;
  let steps = 0;
  while (cursor !== -1 && steps < guard) {
    steps += 1;
    const label = codeToLabel(labels[cursor]!);
    if (label !== 'floor') path.push(cursor);
    const parent = reach.prev[cursor]!;
    if (parent === -1) break;
    cursor = parent;
  }
  path.reverse();

  return { joined: best.group, path, cost: path.length };
}
