import { astar } from '../src/nav/astar.ts';
import { astarHpa, clearHpaCache } from '../src/nav/hpa.ts';
import { astarJps } from '../src/nav/jps.ts';
import { buildFlowField } from '../src/nav/flow.ts';
import type { Pos } from '../src/map/types.ts';

export interface BenchResult {
  readonly name: string;
  readonly size: number;
  readonly runs: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly ok: boolean;
  readonly budget: number;
  /** One-off cost preceding the measured runs (e.g. abstract-graph build). */
  readonly warmupMs?: number;
  /** HPA only: how many samples were taken. */
  readonly hpaRuns?: number;
  /** HPA only: how many answers actually came from HPA. */
  readonly hpaAnswered?: number;
  /** HPA only: how many answers fell back to A*. */
  readonly hpaFallbacks?: number;
  /**
   * HPA only: how many answers did not end at the requested goal.
   *
   * Separate from `ok` so the number survives into the report: "the path was fast"
   * and "the path was a path" are different claims.
   */
  readonly wrongEndpoint?: number;
  /** HPA only: why the first fallback happened. */
  readonly fallbackReason?: string;
}

export interface BenchOptions {
  readonly size?: number;
  readonly runs?: number;
  readonly seed?: number;
  /** Budget for HPA p95 on 1024x1024, milliseconds. */
  readonly hpaBudgetMs?: number;
  /** Number of random routes per planner. */
  readonly routes?: number;
  /**
   * Minimum HPA samples. Defaults to 100.
   *
   * A p95 from twelve samples is the maximum; measuring a tail needs samples in the
   * tail. The small-map smoke test lowers this to keep the suite fast.
   */
  readonly hpaRuns?: number;
}

function makeGrid(
  width: number,
  height: number,
  seed: number,
  density = 0.14,
): { walkable: Uint8Array; openCells: Array<[number, number]> } {
  let state = seed;
  const random = (): number => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const walkable = new Uint8Array(width * height).fill(1);
  // Carve rooms/blocks so the map is obstacle-heavy but still connected.
  const block = 16;
  for (let by = 0; by < height; by += block) {
    for (let bx = 0; bx < width; bx += block) {
      if (random() > 0.55) continue;
      const w = 4 + Math.floor(random() * 8);
      const h = 4 + Math.floor(random() * 8);
      for (let y = by + 2; y < Math.min(height, by + 2 + h); y++) {
        for (let x = bx + 2; x < Math.min(width, bx + 2 + w); x++) {
          if (random() < density) walkable[y * width + x] = 0;
        }
      }
    }
  }
  const openCells: Array<[number, number]> = [];
  for (let y = 1; y < height - 1; y += 3) {
    for (let x = 1; x < width - 1; x += 3) {
      if (walkable[y * width + x] === 1) openCells.push([x, y]);
    }
  }
  return { walkable, openCells };
}

/**
 * Nearest-rank percentile over a sorted sample.
 *
 * The previous formula used `floor(n * fraction)`, which for n=12 gives index 11 —
 * the maximum — so "p95" was really "p100" and a single slow run dominated. Nearest
 * rank (`ceil(n * fraction) - 1`) is the definition a benchmark reader expects:
 * n=12 -> index 11 (the max, as any honest p95 of 12 samples must be), n=100 ->
 * index 94, n=20 -> index 18.
 *
 * @param sorted - ascending samples.
 * @param fraction - e.g. 0.95.
 * @returns the sample at that rank, or 0 for an empty array.
 */
export function percentileRank(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(sorted.length * fraction);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

function percentile(sorted: readonly number[], fraction: number): number {
  return percentileRank(sorted, fraction);
}

function timeIt(run: () => void): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

/**
 * Reproducible 1024x1024 performance gate.
 *
 * Budgets follow the design doc's G2 target (HPA* p95 <= 20ms). A* and JPS on
 * a full 1024x1024 map are reported for reference and are not gated; the gate
 * exists to catch algorithmic regressions, not machine speed differences.
 */
/**
 * Pick a cell by index, wrapping in either direction.
 *
 * JavaScript's `%` keeps the sign of the dividend, so a negative index produced
 * `openCells[-1]` — `undefined` — and `astar` then crashed reading `[-1][0]`. The
 * original code used a descending index that only stayed positive because it ran 12
 * samples; at 100 it went negative.
 *
 * @param cells - open cells.
 * @param index - any integer.
 * @returns the wrapped cell.
 */
function pickCell(cells: ReadonlyArray<Pos>, index: number): Pos {
  const wrapped = ((index % cells.length) + cells.length) % cells.length;
  return cells[wrapped]!;
}

export function runNavBench(options: BenchOptions = {}): BenchResult[] {
  const size = options.size ?? 1024;
  const routes = options.routes ?? 12;
  const hpaBudget = options.hpaBudgetMs ?? 20;
  const { walkable, openCells } = makeGrid(size, size, options.seed ?? 7);
  if (openCells.length < routes * 2) {
    throw new Error('bench grid has too few open cells');
  }

  const pick = (index: number): Pos => pickCell(openCells, index);
  const results: BenchResult[] = [];

  // HPA*: warm the abstract graph once, then measure query latency. Graph build
  // is a load-time cost and is reported separately — the G2 budget is about
  // per-query p95.
  const warmStart = pick(1);
  const warmGoal = pick(openCells.length - 2);
  const warmupMs = timeIt(() => {
    astarHpa(walkable, size, size, warmStart, warmGoal, { movement: 'grid8', clusterSize: 32 });
  });
  clearHpaCache();
  const buildMs = timeIt(() => {
    astarHpa(walkable, size, size, warmStart, warmGoal, { movement: 'grid8', clusterSize: 32 });
  });

  // A p95 needs enough samples to mean anything: twelve measurements cannot resolve
  // a tail, and the earlier bug — HPA silently returning a wrong endpoint — hid
  // behind "it ran and was fast". Each sample also checks the answer.
  const hpaRuns = Math.max(routes, options.hpaRuns ?? 100);
  const hpaTimes: number[] = [];
  let hpaAnswered = 0;
  let hpaFallbacks = 0;
  let wrongEndpoint = 0;
  let fallbackReason: string | undefined;
  for (let i = 0; i < hpaRuns; i++) {
    // Walk both ends with a coprime stride so every sample is a distinct pair even
    // when the sample count exceeds the number of open cells in a small bench grid.
    // The endpoint check compares against the coordinates actually requested, so a
    // repeated pair would only weaken coverage, not correctness.
    const start = pick(i * 7 + 3);
    const goal = pick(openCells.length - 1 - i * 11);
    let answer: ReturnType<typeof astarHpa> | undefined;
    hpaTimes.push(
      timeIt(() => {
        answer = astarHpa(walkable, size, size, start, goal, { movement: 'grid8', clusterSize: 32 });
      }),
    );
    if (answer === undefined) continue;
    if (answer.algorithm === 'hpa') hpaAnswered += 1;
    else {
      hpaFallbacks += 1;
      fallbackReason ??= answer.fallbackReason;
    }
    if (answer.found) {
      const last = answer.path[answer.path.length - 1];
      const first = answer.path[0];
      if (
        last === undefined ||
        last[0] !== goal[0] ||
        last[1] !== goal[1] ||
        first === undefined ||
        first[0] !== start[0] ||
        first[1] !== start[1]
      ) {
        wrongEndpoint += 1;
      }
    }
  }
  hpaTimes.sort((a, b) => a - b);
  results.push({
    name: 'hpa',
    size,
    runs: hpaRuns,
    p50: percentile(hpaTimes, 0.5),
    p95: percentile(hpaTimes, 0.95),
    max: hpaTimes[hpaTimes.length - 1] ?? 0,
    // A wrong endpoint is a failure whatever the timing says.
    ok: percentile(hpaTimes, 0.95) <= hpaBudget && wrongEndpoint === 0,
    budget: hpaBudget,
    warmupMs: buildMs,
    hpaRuns,
    hpaAnswered,
    hpaFallbacks,
    wrongEndpoint,
    ...(fallbackReason === undefined ? {} : { fallbackReason }),
  });
  void warmupMs;

  const astarTimes: number[] = [];
  for (let i = 0; i < routes; i++) {
    const start = pick(i * 5 + 1);
    const goal = pick(openCells.length - 1 - i * 9);
    astarTimes.push(
      timeIt(() => {
        astar({ walkable, width: size, height: size, start, goal, movement: 'grid8' });
      }),
    );
  }
  astarTimes.sort((a, b) => a - b);
  results.push({
    name: 'astar',
    size,
    runs: routes,
    p50: percentile(astarTimes, 0.5),
    p95: percentile(astarTimes, 0.95),
    max: astarTimes[astarTimes.length - 1] ?? 0,
    ok: true,
    budget: Number.POSITIVE_INFINITY,
  });

  const jpsTimes: number[] = [];
  for (let i = 0; i < routes; i++) {
    const start = pick(i * 5 + 2);
    const goal = pick(openCells.length - 1 - i * 13);
    jpsTimes.push(
      timeIt(() => {
        astarJps({
          walkable,
          width: size,
          height: size,
          start,
          goal,
          movement: 'grid8',
          cornerCutting: true,
        });
      }),
    );
  }
  jpsTimes.sort((a, b) => a - b);
  results.push({
    name: 'jps',
    size,
    runs: routes,
    p50: percentile(jpsTimes, 0.5),
    p95: percentile(jpsTimes, 0.95),
    max: jpsTimes[jpsTimes.length - 1] ?? 0,
    ok: true,
    budget: Number.POSITIVE_INFINITY,
  });

  // JPS is only chosen for small/medium maps (route.ts gates it below the HPA
  // threshold), so its 1024^2 number is reported for reference only. Measure
  // the size it is actually used at, where it matters.
  const smallSize = Math.min(size, 128);
  const small = makeGrid(smallSize, smallSize, (options.seed ?? 7) + 1, 0.1);
  const smallStart = small.openCells[0]!;
  const smallGoal = small.openCells[small.openCells.length - 1]!;
  const smallJpsTimes: number[] = [];
  for (let i = 0; i < routes; i++) {
    smallJpsTimes.push(
      timeIt(() => {
        astarJps({
          walkable: small.walkable,
          width: smallSize,
          height: smallSize,
          start: smallStart,
          goal: smallGoal,
          movement: 'grid8',
          cornerCutting: true,
        });
      }),
    );
  }
  smallJpsTimes.sort((a, b) => a - b);
  results.push({
    name: 'jps-128',
    size: smallSize,
    runs: routes,
    p50: percentile(smallJpsTimes, 0.5),
    p95: percentile(smallJpsTimes, 0.95),
    max: smallJpsTimes[smallJpsTimes.length - 1] ?? 0,
    ok: true,
    budget: Number.POSITIVE_INFINITY,
  });

  const goal = pick(openCells.length - 1);
  const fieldTime = timeIt(() => {
    buildFlowField({ width: size, height: size, walkable, movement: 'grid8' }, [goal]);
  });
  results.push({
    name: 'flow',
    size,
    runs: 1,
    p50: fieldTime,
    p95: fieldTime,
    max: fieldTime,
    ok: true,
    budget: Number.POSITIVE_INFINITY,
  });

  return results;
}

/**
 * How one benchmark line should be read.
 *
 * Only a benchmark with a finite budget can pass or fail. Printing `PASS` for an
 * unbounded measurement (JPS takes seconds on 1024² and still said PASS) reads as
 * a gate that was cleared when no gate exists.
 *
 * @param result - one benchmark result.
 * @returns `PASS`/`FAIL` for a gated benchmark, `INFO` otherwise.
 */
export function benchVerdict(result: BenchResult): 'PASS' | 'FAIL' | 'INFO' {
  if (!Number.isFinite(result.budget)) return 'INFO';
  return result.ok ? 'PASS' : 'FAIL';
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return entry.replace(/\\/g, '/').endsWith('tools/nav-bench.ts');
}

if (isMain()) {
  const results = runNavBench({
    size: Number(process.env.BENCH_SIZE ?? 1024),
    routes: Number(process.env.BENCH_ROUTES ?? 12),
    ...(process.env.BENCH_HPA_RUNS === undefined
      ? {}
      : { hpaRuns: Number(process.env.BENCH_HPA_RUNS) }),
    ...(process.env.BENCH_HPA_BUDGET_MS === undefined
      ? {}
      : { hpaBudgetMs: Number(process.env.BENCH_HPA_BUDGET_MS) }),
  });
  for (const result of results) {
    // HPA gets a second line describing what it actually did: how many answers came
    // from HPA, how many fell back, and whether any path missed its goal. Timing
    // alone cannot tell a fast wrong answer from a fast right one.
    const detail =
      result.hpaRuns === undefined
        ? ''
        : ` hpaRuns=${result.hpaRuns} answered=${result.hpaAnswered} fallbacks=${result.hpaFallbacks} wrongEndpoint=${result.wrongEndpoint}${result.fallbackReason === undefined ? '' : ` (${result.fallbackReason})`}`;
    console.log(
      `${result.name} size=${result.size} runs=${result.runs} p50=${result.p50.toFixed(2)}ms p95=${result.p95.toFixed(2)}ms max=${result.max.toFixed(2)}ms budget=${Number.isFinite(result.budget) ? `${result.budget}ms` : 'none'} ${benchVerdict(result)}${detail}`,
    );
  }
  // The exit code follows the gated benchmarks only; an INFO line is not a
  // failure, and must not be read as a pass either.
  if (results.some((result) => Number.isFinite(result.budget) && !result.ok)) process.exitCode = 1;
}
