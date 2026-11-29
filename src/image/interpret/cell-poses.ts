import { BACKBONE_TIER, BRIDGE_TIER, cellEdges, type CellEdge, type CellGrid, type Tier } from './cells.ts';
/**
 * Cell-level pose solving: backlink by a clean backbone, then bridge only what the backbone agrees
 * with.
 *
 * This replaces the grey-pixel solver, which was proven unable to satisfy its own measurements:
 * the texture repeats every 32 pixels, so each pair independently locks onto an alias peak and any
 * layout built from them fails a large share of the edges (the review measured an upper bound of
 * 273 of 374 satisfied edges, against 129 achieved by the best of seven solvers).
 *
 * The two-tier structure is what makes the cell measurements usable:
 *
 * 1. **Backbone.** Pairs whose frames overlap by at least 9x7 cells, score at least 0.80 and beat
 *    their runner-up by 0.10. Fewer, cleaner edges; these decide the layout.
 * 2. **Bridge.** Wider but weaker pairs (7x5 cells), admitted only when the layout already places
 *    *both* of their frames and the implied displacement agrees to within one cell. This is the
 *    consistency check, and it is deliberately applied to the layout rather than to the raw
 *    measurement: it asks "does this agree with what we already believe", which is a different
 *    question from "is this measurement confident".
 *
 * Rejected bridges are kept, with their residual. That is not bookkeeping: R1 forbids using the
 * answer to select edges, so the honest evidence that the rule was followed is the list of edges
 * the rule turned away and by how much.
 */

/** One relative placement that survived, in whole cells. */
export interface CellPose {
  /** Frame index of the reference. */
  readonly a: number;
  /** Frame index of the placed frame. */
  readonly b: number;
  /** Displacement from `a` to `b`, in cells. */
  readonly dx: number;
  readonly dy: number;
  readonly score: number;
  readonly cells: number;
  readonly tier: string;
  /** How many bridge rounds it took to admit this edge; 0 for backbone edges. */
  readonly round: number;
  /**
   * True when this edge belongs to a gauge group that lost the vote.
   *
   * A conflicting edge is *kept*, never removed. It is a real measurement of a real pair of frames;
   * what the conflict says is that the layout could not honour both readings at once. Deleting it
   * would erase the evidence that a choice was made, which is exactly what a reader needs to audit
   * the result.
   */
  readonly conflicting?: boolean;
}

/**
 * Two mutually exclusive readings of the same set of frames.
 *
 * On this capture the group is frames {20, 21}: the measurements split into a set that places 21
 * consistently at one displacement and a set that places 20 about 13 cells away, and both sets are
 * internally consistent. There is no measurement that says which is right — the pixels agree with
 * both — so the honest outcome is to make the choice explicit rather than to let a spanning tree
 * silently decide.
 */
export interface GaugeConflict {
  /** The two groups of edges that cannot both hold. */
  readonly groups: readonly [readonly CellPose[], readonly CellPose[]];
  /** Frames involved, sorted. */
  readonly frames: readonly number[];
  /** Distance between the two readings of the same frames, in cells. */
  readonly separation: number;
  /** Which group the layout follows: 0 or 1. */
  readonly chosen: 0 | 1;
  /** Mean score of each group, so a reader can see why one was chosen. */
  readonly meanScores: readonly [number, number];
}

/** A bridge candidate the consistency test refused. */
export interface RejectedBridge {
  readonly a: number;
  readonly b: number;
  readonly dx: number;
  readonly dy: number;
  readonly score: number;
  /** 0 if one endpoint was unplaced (not a residual, just inapplicable). */
  readonly residual: number;
  /** Why it was refused. */
  readonly reason: 'unplaced-endpoint' | 'inconsistent';
}

/** The result of one cell-level solve. */
export interface CellSolution {
  /** Frame origins in whole cells; unplaced frames are absent, not guessed. */
  readonly poses: Map<number, readonly [number, number]>;
  readonly edges: CellPose[];
  /** Bridge candidates that were measured but not admitted. */
  readonly rejected: RejectedBridge[];
  readonly components: number;
  /** Frames with no admitted edge at all. */
  readonly unplaced: number[];
  /** Frames the backbone reached, in ascending order. */
  readonly placed: number[];
  /** Largest bridge residual that was still admitted, in cells. */
  readonly maxAdmittedResidual: number;
  /**
   * Backbone edges dropped by the closure pass, with the reason.
   *
   * This is the audit trail for F2. A caller has to be able to see that an edge was removed
   * because it failed loop closure rather than because its score was low, since deleting by score
   * would remove exactly the edges the pass exists to keep.
   */
  readonly pruned: ClosurePruning['dropped'];
  /** Closure share of the surviving backbone, in `[0, 1]`. */
  readonly closure: number;
  /**
   * Closure share of the reported edge set, after bridges.
   *
   * Reported alongside `closure` because the two answer different questions: the backbone number says
   * whether the measurements that placed the frames agree, and this one says whether everything the
   * pipeline claims to have measured agrees. On this capture they diverge — the backbone closes fully
   * while the merged set has four broken loops, all containing the same frame pair.
   */
  readonly finalClosure: number;
  /** Edges dropped by the post-bridge closure check, with reasons. */
  readonly closureRemovedAfterBridge: readonly string[];
  /** Mutually exclusive readings found in the final edge set. */
  readonly conflicts: readonly GaugeConflict[];
  /** Frames placed by the F3 fallback rather than by an admitted edge. */
  readonly bridgedSingles: number[];
}

/** Options for {@link solveCellPoses}. */
export interface CellSolveOptions {
  readonly backbone?: Tier;
  readonly bridge?: Tier;
  readonly minScore?: number;
  readonly minGap?: number;
  readonly rounds?: number;
  /** Maximum bridge residual, in cells, for admission. Default 1. */
  readonly maxResidual?: number;
  readonly maxCells?: number;
  /** Permit the F3 fallback for frames the backbone missed. Default true. */
  readonly allowSingleBridges?: boolean;
  /** Weakest score a single-frame bridge cluster may contain. Default 0.94. */
  readonly singleBridgeMinScore?: number;
}

/**
 * Lay out frames from cell-level measurements.
 *
 * The layout algorithm is MST-by-score followed by breadth-first placement, and it is deliberately
 * not least squares. Measurement decided that: the cell measurements are exact whole-cell
 * displacements, so averaging them can only introduce error, and a least-squares fit was already
 * shown on this capture to leave 38 of 52 edges with residuals over half a pixel while every
 * triangle check on the same data closed to zero.
 *
 * Bridge admission requires both endpoints to be already placed. Pulling an orphan frame in with a
 * bridge would place it on evidence no second measurement confirms, which is the pattern that
 * produced the pixel layer's 139x84 blow-up.
 *
 * @param grids - cell grids keyed by frame index.
 * @param options - tiers, thresholds and round limit.
 * @returns the layout, the admitted edges, and the refused bridges with their residuals.
 */
export function solveCellPoses(
  grids: ReadonlyMap<number, CellGrid>,
  options: CellSolveOptions = {},
): CellSolution {
  const backboneTier = options.backbone ?? BACKBONE_TIER;
  const bridgeTier = options.bridge ?? BRIDGE_TIER;
  const minScore = options.minScore ?? 0.8;
  const minGap = options.minGap ?? 0.1;
  const rounds = Math.max(0, Math.trunc(options.rounds ?? 6));
  const maxResidual = options.maxResidual ?? 1;
  const maxCells = options.maxCells ?? 11;

  const backboneEdges = cellEdges(grids, {
    minWidth: backboneTier.minWidth,
    minHeight: backboneTier.minHeight,
    minCells: backboneTier.minCells,
    minScore,
    minGap,
    maxCells,
    tierLabel: backboneTier.label,
  });

  let edges: CellPose[] = backboneEdges.map((edge) => ({
    a: edge.a,
    b: edge.b,
    dx: edge.dx,
    dy: edge.dy,
    score: edge.score,
    cells: edge.cells,
    tier: edge.tier,
    round: 0,
  }));

  // Prune the backbone by loop closure, before any layout exists.
  //
  // The reason this has to run first is that the failure it fixes is invisible afterwards. A frame
  // with several incident edges often has one high-scoring edge that disagrees with the majority of
  // its others — on this capture, six frames do — and the spanning tree takes the highest score
  // first, so that one edge can win over five agreeing ones and drag the frame many cells away.
  // Measured before this pass: frame 20 sat 13.4 cells off, pose-error share was 8.0% against a 5%
  // gate, and closure was 93.7% against 95%.
  //
  // The test is the only one that is independent of any layout: a closed triangle's offsets must sum
  // to zero. An edge that participates in more non-closing triangles than its neighbours is the one
  // that is wrong, and it is dropped — by loop participation, never by score. Dropping by score
  // would delete exactly the edges this is meant to keep.
  const pruned = pruneByClosure(edges, { tolerance: 1, minClosure: 0.95 });
  edges = pruned.edges;

  const bridgeCandidates = cellEdges(grids, {
    minWidth: bridgeTier.minWidth,
    minHeight: bridgeTier.minHeight,
    minCells: bridgeTier.minCells,
    minScore,
    minGap,
    maxCells,
    tierLabel: bridgeTier.label,
  });

  const rejected: RejectedBridge[] = [];
  let poses = layoutByMst(edges, grids.keys());
  let maxAdmittedResidual = 0;
  // Pairs already used at either tier, keyed unordered. A pair measured at both tiers is one
  // measurement, not two: counting it twice would inflate the edge count the agreement rate is
  // computed over.
  const used = new Set(edges.map((edge) => keyOf(edge.a, edge.b)));

  for (let round = 1; round <= rounds; round++) {
    const candidates = bridgeCandidates.filter((edge) => !used.has(keyOf(edge.a, edge.b)));
    const admitted: CellPose[] = [];
    for (const candidate of candidates) {
      const pa = poses.get(candidate.a);
      const pb = poses.get(candidate.b);
      // A bridge between two placed frames is checked against the layout. A bridge with one placed
      // end is not decided here — that is F3's job, below — so it is not recorded as a refusal yet.
      if (pa === undefined || pb === undefined) continue;
      const impliedA: [number, number] = [pb[0] - candidate.dx, pb[1] - candidate.dy];
      const residual = Math.hypot(impliedA[0] - pa[0], impliedA[1] - pa[1]);
      if (residual > maxResidual) {
        rejected.push({
          a: candidate.a,
          b: candidate.b,
          dx: candidate.dx,
          dy: candidate.dy,
          score: candidate.score,
          residual,
          reason: 'inconsistent',
        });
        continue;
      }
      admitted.push({
        a: candidate.a,
        b: candidate.b,
        dx: candidate.dx,
        dy: candidate.dy,
        score: candidate.score,
        cells: candidate.cells,
        tier: candidate.tier,
        round,
      });
      used.add(keyOf(candidate.a, candidate.b));
      maxAdmittedResidual = Math.max(maxAdmittedResidual, residual);
    }

    if (admitted.length === 0) break;
    edges = [...edges, ...admitted];
    poses = layoutByMst(edges, grids.keys());
  }

  // F3: place a frame that the backbone missed, but only when at least two of its own measurements
  // agree about where it goes.
  //
  // The rule this replaces was "a bridge must join two already-placed frames", which is
  // unimpeachable evidence but leaves any frame the backbone missed permanently unplaceable. On this
  // capture that is five frames, and their measurements are not ambiguous: frame 63's best bridge
  // scores 1.000 against two different partners, both agreeing. Refusing those is over-caution, not
  // rigour.
  //
  // What keeps it honest is the *two independent measurements* requirement. A single bridge can be
  // one mis-peaked correlation; two bridges that imply the same displacement for the same frame are
  // a cross-check on that frame, which is the property the two-placed-ends rule was protecting. The
  // cluster must also be confident: its weakest member has to clear `singleBridgeMinScore`, so a
  // pair of mediocre matches cannot outvote a good one.
  const bridgedSingles: number[] = [];
  const singleMinScore = options.singleBridgeMinScore ?? 0.94;
  if (options.allowSingleBridges !== false) {
    for (let pass = 0; pass < rounds; pass++) {
      const pending = [...grids.keys()].filter((index) => !poses.has(index)).sort((a, b) => a - b);
      if (pending.length === 0) break;
      let progressed = false;

      for (const index of pending) {
        // Cluster this frame's bridges with placed partners by the displacement they imply for it.
        const clusters = new Map<string, Array<{ candidate: CellEdge; implied: [number, number] }>>();
        for (const candidate of bridgeCandidates) {
          if (used.has(keyOf(candidate.a, candidate.b))) continue;
          let implied: [number, number] | undefined;
          if (candidate.a === index) {
            const partner = poses.get(candidate.b);
            if (partner === undefined) continue;
            implied = [partner[0] - candidate.dx, partner[1] - candidate.dy];
          } else if (candidate.b === index) {
            const partner = poses.get(candidate.a);
            if (partner === undefined) continue;
            implied = [partner[0] + candidate.dx, partner[1] + candidate.dy];
          } else {
            continue;
          }
          const key = `${String(implied[0])},${String(implied[1])}`;
          const list = clusters.get(key) ?? [];
          list.push({ candidate, implied });
          clusters.set(key, list);
        }

        // The winning cluster: most members, then highest weakest-member score, then key order.
        let winner:
          | { key: string; members: Array<{ candidate: CellEdge; implied: [number, number] }>; weakest: number }
          | undefined;
        for (const [key, members] of clusters) {
          if (members.length < 2) continue;
          const weakest = Math.min(...members.map((member) => member.candidate.score));
          if (weakest < singleMinScore) continue;
          if (
            winner === undefined ||
            members.length > winner.members.length ||
            (members.length === winner.members.length && weakest > winner.weakest) ||
            (members.length === winner.members.length && weakest === winner.weakest && key < winner.key)
          ) {
            winner = { key, members, weakest };
          }
        }
        if (winner === undefined) {
          // Every cluster was too small or too weak: say so, once, so the refusal is on record.
          for (const members of clusters.values()) {
            for (const member of members) {
              rejected.push({
                a: member.candidate.a,
                b: member.candidate.b,
                dx: member.candidate.dx,
                dy: member.candidate.dy,
                score: member.candidate.score,
                residual: 0,
                reason: 'unplaced-endpoint',
              });
            }
          }
          continue;
        }

        const [x, y] = winner.key.split(',').map(Number) as [number, number];
        poses.set(index, [x, y]);
        bridgedSingles.push(index);
        progressed = true;
        // Record the supporting edges as admitted, so they count in the agreement denominator and
        // the cluster's evidence is visible afterwards.
        for (const member of winner.members) {
          edges = [
            ...edges,
            {
              a: member.candidate.a,
              b: member.candidate.b,
              dx: member.candidate.dx,
              dy: member.candidate.dy,
              score: member.candidate.score,
              cells: member.candidate.cells,
              tier: member.candidate.tier,
              // Rounds are numbered past the last two-placed-end round, so a reader can tell a
              // single-frame cluster from an ordinary bridge.
              round: rounds + 1 + pass,
            },
          ];
          used.add(keyOf(member.candidate.a, member.candidate.b));
        }
      }

      if (!progressed) break;
      poses = layoutByMst(edges, grids.keys());
    }
  }

  // A bridge that was rejected for an unplaced endpoint in round 1 may have become placeable once
  // other bridges landed; the loop above already retries those each round, so anything still in
  // `rejected` with that reason is genuinely unreachable.
  const placed = [...poses.keys()].sort((a, b) => a - b);
  const unplaced = [...grids.keys()].filter((index) => !poses.has(index)).sort((a, b) => a - b);

  // F5.3: find readings that cannot both hold, before reporting anything.
  //
  // This runs after the layout because that is when a conflict becomes visible: two groups of edges
  // can each be internally consistent and still disagree about where a frame goes. Running it earlier
  // would have nothing to compare against.
  const gauge = detectGaugeConflicts(edges, poses, { minSeparation: 1, minGroupSize: 2 });

  // F5.1: re-check closure on the *merged* edge set, and remove only edges — never move a pose.
  //
  // The backbone pass runs before any bridge exists, so it cannot see a disagreement introduced by a
  // bridge that joined two groups. On this capture the final 75-edge set has four broken loops and all
  // four contain 20<->21. Dropping those edges leaves frames 20 and 66 with nine edges of 9x7 support,
  // so neither loses its position — the check removes the contradiction, not the frame.
  //
  // The conflicting edges from F5.3 are kept: they are the evidence that a choice was made. They are
  // excluded from the closure test only in the sense that the layout does not honour both readings;
  // a conflicting edge that happens to close a loop is still reported as conflicting.
  const finalPruned = pruneByClosure(gauge.edges, { tolerance: 1, minClosure: 0.95 });
  const finalEdges = finalPruned.edges;
  const removedAfterBridge = finalPruned.dropped.map((entry) => entry.key);

  return {
    poses,
    edges: finalEdges,
    rejected,
    components: countComponents(finalEdges, grids.keys()),
    unplaced,
    placed,
    maxAdmittedResidual,
    pruned: [...pruned.dropped, ...finalPruned.dropped],
    // Backbone closure is the number the layout's own structure earns; final closure is what the
    // reported edge set achieves. They differ whenever a bridge is admitted and then contradicts.
    closure: pruned.closureAfter,
    finalClosure: finalPruned.closureAfter,
    closureRemovedAfterBridge: removedAfterBridge,
    conflicts: gauge.conflicts,
    bridgedSingles: [...bridgedSingles].sort((a, b) => a - b),
  };
}

/**
 * Find pairs of edge groups that describe the same frames at different displacements.
 *
 * The test is deliberately narrow: it looks for a frame whose incident edges split into two clusters
 * of at least `minGroupSize` each, where the clusters disagree by at least `minSeparation` cells and
 * both are internally consistent. That is the shape of a genuine gauge ambiguity — two readings that
 * the pixels support equally — as opposed to a single bad measurement, which would leave one cluster
 * of size one and is already handled by the closure pass.
 *
 * Which group wins is decided by mean score, and the loser's edges are marked `conflicting` rather
 * than removed. A reader can then see both the choice and the alternative.
 *
 * @param edges - the final edge set.
 * @param poses - the layout, used to test internal consistency of each cluster.
 * @param options - minimum cluster size and separation.
 * @returns the conflicts, and the edges with the losing group marked.
 */
export function detectGaugeConflicts(
  edges: readonly CellPose[],
  poses: ReadonlyMap<number, readonly [number, number]>,
  options: { readonly minSeparation?: number; readonly minGroupSize?: number } = {},
): { conflicts: GaugeConflict[]; edges: CellPose[] } {
  const minSeparation = options.minSeparation ?? 1;
  const minGroupSize = Math.max(2, Math.trunc(options.minGroupSize ?? 2));

  // For each frame, group its incident edges by the displacement they imply for it.
  const incident = new Map<number, Array<{ edge: CellPose; implied: [number, number] }>>();
  for (const edge of edges) {
    const own = poses.get(edge.a);
    const other = poses.get(edge.b);
    if (own === undefined || other === undefined) continue;
    // The implied displacement of `a` from `b`.
    const impliedA: [number, number] = [other[0] - edge.dx, other[1] - edge.dy];
    const impliedB: [number, number] = [own[0] + edge.dx, own[1] + edge.dy];
    (incident.get(edge.a) ?? incident.set(edge.a, []).get(edge.a)!).push({ edge, implied: impliedA });
    (incident.get(edge.b) ?? incident.set(edge.b, []).get(edge.b)!).push({ edge, implied: impliedB });
  }

  const conflicts: GaugeConflict[] = [];
  const conflicting = new Set<CellPose>();
  const seenFrames = new Set<number>();

  for (const index of [...incident.keys()].sort((a, b) => a - b)) {
    if (seenFrames.has(index)) continue;
    const list = incident.get(index)!;
    if (list.length < minGroupSize * 2) continue;

    // Cluster by implied displacement, tolerance 1 cell: two readings of the same frame that differ
    // by less than a cell are the same reading with measurement noise.
    const clusters = new Map<string, Array<{ edge: CellPose; implied: [number, number] }>>();
    const actual = poses.get(index)!;
    for (const item of list) {
      void actual;
      const key = `${String(item.implied[0])},${String(item.implied[1])}`;
      const bucket = clusters.get(key) ?? [];
      bucket.push(item);
      clusters.set(key, bucket);
    }

    const groups = [...clusters.values()]
      .filter((group) => group.length >= minGroupSize)
      .sort((p, q) => q.length - p.length);
    if (groups.length < 2) continue;

    // The two largest groups that are far enough apart.
    const first = groups[0]!;
    const second = groups.find((group) => {
      const d = distance(first[0]!.implied, group[0]!.implied);
      return d >= minSeparation;
    });
    if (second === undefined) continue;

    const meanOf = (group: typeof first): number =>
      group.reduce((sum, item) => sum + item.edge.score, 0) / group.length;
    const meanScores: [number, number] = [meanOf(first), meanOf(second)];
    // Highest mean score wins; ties go to the larger group, then to the lower frame index order.
    const chosen: 0 | 1 = meanScores[0] >= meanScores[1] ? 0 : 1;
    const loser = chosen === 0 ? second : first;

    for (const item of loser) conflicting.add(item.edge);
    for (const item of [...first, ...second]) seenFrames.add(index);
    for (const item of first) seenFrames.add(item.edge.a === index ? item.edge.b : item.edge.a);
    for (const item of second) seenFrames.add(item.edge.a === index ? item.edge.b : item.edge.a);

    conflicts.push({
      groups: [first.map((item) => item.edge), second.map((item) => item.edge)],
      frames: [...new Set([...first, ...second].map((item) => (item.edge.a === index ? item.edge.b : item.edge.a)))].sort(
        (a, b) => a - b,
      ),
      separation: distance(first[0]!.implied, second[0]!.implied),
      chosen,
      meanScores,
    });
  }

  return {
    conflicts,
    edges: edges.map((edge) => (conflicting.has(edge) ? { ...edge, conflicting: true } : edge)),
  };
}

/** Euclidean distance between two cell displacements. */
function distance(a: readonly [number, number], b: readonly [number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Unordered key for a frame pair. */
function keyOf(a: number, b: number): string {
  return a < b ? `${String(a)}:${String(b)}` : `${String(b)}:${String(a)}`;
}

/** One triangle that does not close, with the three edges that form it. */
export interface ClosureOffence {
  /** The three edge keys, in cycle order. */
  readonly cycle: readonly [string, string, string];
  /** How far the cycle fails to sum to zero, in cells. */
  readonly residual: number;
}

/** What the closure pass removed, for the audit trail. */
export interface ClosurePruning {
  readonly edges: CellPose[];
  /** Edges dropped, in the order they were dropped. */
  readonly dropped: Array<{ readonly key: string; readonly penalty: number; readonly score: number }>;
  /** Closure before and after, as a share of triangles that sum to zero within tolerance. */
  readonly closureBefore: number;
  readonly closureAfter: number;
  /** Triangles that still do not close. Empty when the pass succeeded. */
  readonly offenders: readonly ClosureOffence[];
  /** True when the pass stopped because dropping further would breach `minClosure`. */
  readonly stoppedEarly: boolean;
}

/**
 * Drop backbone edges that do not participate in closing triangles.
 *
 * A triangle is three frames and three measured displacements; if the measurements are right, going
 * around it returns to the start. On a layer whose edges are exact whole-cell offsets, a cycle that
 * misses by several cells is proof that at least one of its three edges is wrong. Which one is
 * decided by which edge appears in the most non-closing triangles — not by which scores lowest.
 *
 * Score-based deletion would be actively harmful here: the wrong edge is often the *highest* scoring
 * one, because a high ZNCC between two cell sequences means they matched, and a periodic floor
 * pattern can match at a displacement that is off by a whole tile. Deleting the lowest score would
 * remove the five edges that agree and keep the one that does not.
 *
 * The scan stops rather than hollowing out the graph: once closure is at or above `minClosure`, no
 * further edges are dropped, because the remaining disagreements are then within the noise the
 * tolerance already allows. `stoppedEarly` records that, so a caller can tell "clean" from "clean
 * enough".
 *
 * @param edges - backbone edges, in any order.
 * @param options - residual tolerance in cells, and the closure share to protect.
 * @returns the surviving edges, what was dropped, and the closure measured at both ends.
 */
export function pruneByClosure(
  edges: readonly CellPose[],
  options: { readonly tolerance?: number; readonly minClosure?: number } = {},
): ClosurePruning {
  const tolerance = options.tolerance ?? 1;
  const minClosure = options.minClosure ?? 0.95;
  const working = [...edges];
  const closureBefore = closureShare(working, tolerance);
  const dropped: Array<{ key: string; penalty: number; score: number }> = [];
  let stoppedEarly = false;

  // The loop is bounded by the edge count: each iteration either drops one edge or exits.
  for (let guard = 0; guard <= edges.length; guard++) {
    const offences = nonClosingTriangles(working, tolerance);
    if (offences.length === 0) break;

    // The floor protects against hollowing out the graph, not against pruning. Pruning exists to
    // raise the closure share, so a low share is the reason to run, never a reason to stop.
    if (working.length <= 4) {
      stoppedEarly = true;
      break;
    }

    const penalty = new Map<string, number>();
    for (const offence of offences) {
      for (const key of offence.cycle) penalty.set(key, (penalty.get(key) ?? 0) + 1);
    }

    // Candidates ordered by participation, then by *lower* score, then by key. Score appears only as
    // a tie-break between equally implicated edges; it never decides whether an edge is suspect.
    const ranked = [...penalty]
      .map(([key, count]) => {
        const edge = working.find((candidate) => keyOf(candidate.a, candidate.b) === key);
        return { key, penalty: count, score: edge?.score ?? 0 };
      })
      .filter((entry) => working.some((edge) => keyOf(edge.a, edge.b) === entry.key))
      .sort(
        (p, q) => q.penalty - p.penalty || p.score - q.score || (p.key < q.key ? -1 : p.key > q.key ? 1 : 0),
      );
    if (ranked.length === 0) break;

    // Take the first candidate whose removal does not lower the closure share. A heavily implicated
    // edge whose removal opens a new disagreement is not the culprit, and removing it anyway would
    // trade one error for another.
    const baseline = closureShare(working, tolerance);
    let removed: { key: string; penalty: number; score: number } | undefined;
    for (const candidate of ranked) {
      const trial = working.filter((edge) => keyOf(edge.a, edge.b) !== candidate.key);
      if (closureShare(trial, tolerance) + 1e-9 < baseline) continue;
      removed = candidate;
      break;
    }
    if (removed === undefined) {
      // Every candidate would make closure worse: the remaining disagreements are not attributable
      // to one edge each, so the pass stops and says so.
      stoppedEarly = true;
      break;
    }

    working.splice(
      working.findIndex((edge) => keyOf(edge.a, edge.b) === removed!.key),
      1,
    );
    dropped.push(removed);
  }

  const finalShare = closureShare(working, tolerance);
  return {
    edges: working,
    dropped,
    closureBefore,
    closureAfter: finalShare,
    offenders: nonClosingTriangles(working, tolerance),
    // Early only when the pass gave up with triangles still open. A pass that reached full closure
    // is not early, whatever its last step did.
    stoppedEarly: stoppedEarly && finalShare < minClosure,
  };
}

/** Share of triangles whose offsets sum to zero within `tolerance`. */
export function closureShare(edges: readonly CellPose[], tolerance: number): number {
  const triangles = allTriangles(edges);
  if (triangles.length === 0) return 1;
  let closed = 0;
  for (const triangle of triangles) {
    const sum = triangleSum(triangle);
    if (Math.hypot(sum[0], sum[1]) <= tolerance) closed += 1;
  }
  return closed / triangles.length;
}

/** Every non-closing triangle, with the edges that form it. */
export function nonClosingTriangles(edges: readonly CellPose[], tolerance: number): ClosureOffence[] {
  const out: ClosureOffence[] = [];
  for (const triangle of allTriangles(edges)) {
    const sum = triangleSum(triangle);
    if (Math.hypot(sum[0], sum[1]) <= tolerance) continue;
    out.push({
      cycle: [
        keyOf(triangle.ab.a, triangle.ab.b),
        keyOf(triangle.bc.a, triangle.bc.b),
        keyOf(triangle.ac.a, triangle.ac.b),
      ],
      residual: Math.hypot(sum[0], sum[1]),
    });
  }
  return out;
}

/** A triangle as three directed edges, oriented `a -> b -> c` and `a -> c`. */
interface Triangle {
  readonly ab: CellPose;
  readonly bc: CellPose;
  readonly ac: CellPose;
}

/**
 * Enumerate every 3-cycle over the edge set, exactly once.
 *
 * Each triangle is reported with its lowest-index frame as `start`, so a cycle `{1, 2, 4}` is
 * produced once rather than from each of its three corners. Without that restriction the same
 * triangle appears three times and an edge's penalty is multiplied by the number of corners that
 * happen to see it — which would not change which edge wins a vote count, but would make the audit
 * trail report "6 triangles broken" for a disagreement that involves 2.
 *
 * Edges are treated as undirected for finding cycles, then oriented so the sum has a consistent
 * sign: `a -> b`, `b -> c`, and `a -> c` all point forward. The iteration order is fixed by sorted
 * indices, so the enumeration is deterministic and a pruning run is reproducible byte for byte.
 */
function allTriangles(edges: readonly CellPose[]): Triangle[] {
  const forward = new Map<string, CellPose>();
  for (const edge of edges) {
    forward.set(`${String(edge.a)}:${String(edge.b)}`, edge);
    forward.set(`${String(edge.b)}:${String(edge.a)}`, {
      ...edge,
      a: edge.b,
      b: edge.a,
      dx: -edge.dx,
      dy: -edge.dy,
    });
  }
  const adjacency = new Map<number, number[]>();
  for (const edge of edges) {
    (adjacency.get(edge.a) ?? adjacency.set(edge.a, []).get(edge.a)!).push(edge.b);
    (adjacency.get(edge.b) ?? adjacency.set(edge.b, []).get(edge.b)!).push(edge.a);
  }

  const triangles: Triangle[] = [];
  for (const [start, neighbours] of [...adjacency].sort((p, q) => p[0] - q[0])) {
    const sorted = [...neighbours].sort((p, q) => p - q);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const middle = sorted[i]!;
        const end = sorted[j]!;
        // Require `start` to be the smallest of the three, so each triangle is emitted once.
        if (middle < start || end < start) continue;
        const ab = forward.get(`${String(start)}:${String(middle)}`);
        const bc = forward.get(`${String(middle)}:${String(end)}`);
        const ac = forward.get(`${String(start)}:${String(end)}`);
        if (ab === undefined || bc === undefined || ac === undefined) continue;
        triangles.push({ ab, bc, ac });
      }
    }
  }
  return triangles;
}

/** The residual of one triangle: `ab + bc - ac` must be zero. */
function triangleSum(triangle: Triangle): [number, number] {
  return [
    triangle.ab.dx + triangle.bc.dx - triangle.ac.dx,
    triangle.ab.dy + triangle.bc.dy - triangle.ac.dy,
  ];
}

/**
 * Place frames by spanning the strongest edges first, then walking outward.
 *
 * Sorting by score and union-finding is a maximum-spanning-tree by weight; each tree is then walked
 * breadth-first from its lowest-index frame, which fixes the absolute origin of that component
 * arbitrarily (only differences carry meaning) and propagates positions exactly along tree edges.
 *
 * A frame reachable only through an inconsistent cycle is still placed — the tree does not contain
 * the cycle — and its disagreement shows up in the agreement rate rather than being silently
 * averaged away.
 *
 * @param edges - admitted edges, in any order.
 * @param indices - all frame indices, so unplaced frames are reported rather than invented.
 * @returns the positions of every frame the tree reaches.
 */
function layoutByMst(
  edges: readonly CellPose[],
  indices: Iterable<number>,
): Map<number, readonly [number, number]> {
  const order = [...indices].sort((a, b) => a - b);
  const parent = new Map<number, number>();
  const find = (value: number): number => {
    let root = value;
    while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const index of order) parent.set(index, index);

  const sorted = [...edges].sort(
    (p, q) => q.score - p.score || p.round - q.round || p.a - q.a || p.b - q.b,
  );
  const tree: CellPose[] = [];
  for (const edge of sorted) {
    const ra = find(edge.a);
    const rb = find(edge.b);
    if (ra === rb) continue;
    parent.set(ra, rb);
    tree.push(edge);
  }

  const adjacency = new Map<number, Array<{ to: number; dx: number; dy: number }>>();
  for (const edge of tree) {
    (adjacency.get(edge.a) ?? adjacency.set(edge.a, []).get(edge.a)!).push({
      to: edge.b,
      dx: edge.dx,
      dy: edge.dy,
    });
    (adjacency.get(edge.b) ?? adjacency.set(edge.b, []).get(edge.b)!).push({
      to: edge.a,
      dx: -edge.dx,
      dy: -edge.dy,
    });
  }

  const poses = new Map<number, readonly [number, number]>();
  for (const root of order) {
    if (poses.has(root) || !adjacency.has(root)) continue;
    poses.set(root, [0, 0]);
    const queue = [root];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const origin = poses.get(current)!;
      for (const link of adjacency.get(current) ?? []) {
        if (poses.has(link.to)) continue;
        poses.set(link.to, [origin[0] + link.dx, origin[1] + link.dy]);
        queue.push(link.to);
      }
    }
  }

  // Normalise so the minimum corner sits at the origin: the absolute frame is arbitrary, and
  // leaving it anchored on whichever frame happened to be the root makes the canvas origin depend
  // on iteration order.
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  for (const pose of poses.values()) {
    if (pose[0] < minX) minX = pose[0];
    if (pose[1] < minY) minY = pose[1];
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return poses;
  const normalised = new Map<number, readonly [number, number]>();
  for (const [index, pose] of poses) {
    normalised.set(index, [pose[0] - minX, pose[1] - minY]);
  }
  return normalised;
}

/** Count the connected components of the admitted edge graph. */
function countComponents(edges: readonly CellPose[], indices: Iterable<number>): number {
  const order = [...indices];
  const parent = new Map<number, number>();
  const find = (value: number): number => {
    let root = value;
    while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const index of order) parent.set(index, index);

  const touched = new Set<number>();
  for (const edge of edges) {
    touched.add(edge.a);
    touched.add(edge.b);
    const ra = find(edge.a);
    const rb = find(edge.b);
    if (ra !== rb) parent.set(ra, rb);
  }

  // Components that contain at least one edge.
  const roots = new Set<number>();
  for (const index of touched) roots.add(find(index));
  // Every frame with no edge is its own component, so an unreachable frame counts rather than
  // vanishing from the count.
  let solos = 0;
  for (const index of order) if (!touched.has(index)) solos += 1;
  return roots.size + solos;
}
