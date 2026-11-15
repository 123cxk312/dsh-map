import { astar } from '../src/nav/astar.ts';
import { astarHpa, clearHpaCache } from '../src/nav/hpa.ts';
import { astarJps } from '../src/nav/jps.ts';
import { buildFlowField } from '../src/nav/flow.ts';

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
}

export interface BenchOptions {
  readonly size?: number;
  readonly runs?: number;
  readonly seed?: number;
  /** Budget for HPA p95 on 1024x1024, milliseconds. */
  readonly hpaBudgetMs?: number;
  /** Number of random routes per planner. */
  readonly routes?: number;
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

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[index]!;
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
export function runNavBench(options: BenchOptions = {}): BenchResult[] {
  const size = options.size ?? 1024;
  const routes = options.routes ?? 12;
  const hpaBudget = options.hpaBudgetMs ?? 20;
  const { walkable, openCells } = makeGrid(size, size, options.seed ?? 7);
  if (openCells.length < routes * 2) {
    throw new Error('bench grid has too few open cells');
  }

  const pick = (index: number): [number, number] => openCells[index % openCells.length]!;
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

  const hpaTimes: number[] = [];
  for (let i = 0; i < routes; i++) {
    const start = pick(i * 7 + 3);
    const goal = pick(openCells.length - 1 - i * 11);
    hpaTimes.push(
      timeIt(() => {
        astarHpa(walkable, size, size, start, goal, { movement: 'grid8', clusterSize: 32 });
      }),
    );
  }
  hpaTimes.sort((a, b) => a - b);
  results.push({
    name: 'hpa',
    size,
    runs: routes,
    p50: percentile(hpaTimes, 0.5),
    p95: percentile(hpaTimes, 0.95),
    max: hpaTimes[hpaTimes.length - 1] ?? 0,
    ok: percentile(hpaTimes, 0.95) <= hpaBudget,
    budget: hpaBudget,
    warmupMs: buildMs,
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
    ...(process.env.BENCH_HPA_BUDGET_MS === undefined
      ? {}
      : { hpaBudgetMs: Number(process.env.BENCH_HPA_BUDGET_MS) }),
  });
  for (const result of results) {
    console.log(
      `${result.name} size=${result.size} runs=${result.runs} p50=${result.p50.toFixed(2)}ms p95=${result.p95.toFixed(2)}ms max=${result.max.toFixed(2)}ms budget=${Number.isFinite(result.budget) ? `${result.budget}ms` : 'none'} ${benchVerdict(result)}`,
    );
  }
  // The exit code follows the gated benchmarks only; an INFO line is not a
  // failure, and must not be read as a pass either.
  if (results.some((result) => Number.isFinite(result.budget) && !result.ok)) process.exitCode = 1;
}
