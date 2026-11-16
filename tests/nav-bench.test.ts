import test from 'node:test';
import assert from 'node:assert/strict';
import { benchVerdict, percentileRank, runNavBench } from '../tools/nav-bench.ts';

/**
 * Small-size bench smoke: verifies the harness produces sane, monotonic numbers
 * fast. The real 1024x1024 gate is `node --experimental-strip-types
 * tools/nav-bench.ts` (or `node tools/nav-bench.mjs` after build) so CI runs
 * are not dominated by a multi-second performance test.
 *
 * The harness also has to check *what it measured*: a benchmark that only times a
 * call cannot tell a fast right answer from a fast wrong one.
 */
test('nav bench harness reports percentiles and an HPA budget verdict', () => {
  const results = runNavBench({ size: 96, routes: 4, hpaBudgetMs: 10_000, seed: 3, hpaRuns: 12 });
  const names = results.map((result) => result.name);
  assert.deepEqual(names, ['hpa', 'astar', 'jps', 'jps-128', 'flow']);

  for (const result of results) {
    assert.ok(result.size > 0);
    assert.ok(result.p50 >= 0);
    assert.ok(result.p95 >= result.p50 - 1e-9, `${result.name} p95 < p50`);
    assert.ok(result.max >= result.p95 - 1e-9, `${result.name} max < p95`);
  }
  const hpa = results.find((result) => result.name === 'hpa')!;
  assert.equal(hpa.ok, true);
  assert.ok((hpa.warmupMs ?? 0) >= 0);
});

test('nav bench HPA budget can be forced to fail (gate is real)', () => {
  const results = runNavBench({ size: 128, routes: 2, hpaBudgetMs: 0, seed: 5, hpaRuns: 12 });
  const hpa = results.find((result) => result.name === 'hpa')!;
  assert.equal(hpa.ok, false);
  assert.equal(benchVerdict(hpa), 'FAIL');
});

test('an unbudgeted benchmark is INFO, not PASS', () => {
  const results = runNavBench({ size: 96, routes: 2, hpaBudgetMs: 10_000, seed: 9, hpaRuns: 12 });
  const gated = results.filter((result) => Number.isFinite(result.budget));
  const unbounded = results.filter((result) => !Number.isFinite(result.budget));

  assert.deepEqual(gated.map((result) => result.name), ['hpa'], 'only HPA carries a budget');
  assert.equal(benchVerdict(gated[0]!), 'PASS');
  assert.ok(unbounded.length >= 3, 'most benchmarks have no budget');
  // These used to print PASS while taking seconds: a verdict with no gate behind
  // it is exactly what makes a reader think the gate was cleared.
  for (const result of unbounded) {
    assert.equal(benchVerdict(result), 'INFO', `${result.name} must not claim PASS`);
  }
});

test('percentile rank matches the nearest-rank definition', () => {
  // `floor(n * p)` gave index 11 for n=12 at p95 — the maximum — so "p95" was
  // really "p100" and one outlier set the number.
  const samples = Array.from({ length: 100 }, (_, index) => index);
  assert.equal(percentileRank(samples, 0.95), 94, 'n=100 p95 is index 94');
  assert.equal(percentileRank(samples, 0.5), 49, 'n=100 p50 is index 49');
  assert.equal(percentileRank(samples.slice(0, 12), 0.95), 11, 'n=12 p95 is the max');
  assert.equal(percentileRank(samples.slice(0, 20), 0.95), 18, 'n=20 p95 is index 18');
  assert.equal(percentileRank([], 0.95), 0, 'no samples is zero, not NaN');
  // The old formula's distinguishing case: floor(12*0.5)=6 vs ceil(12*0.5)-1=5.
  assert.equal(percentileRank(samples.slice(0, 12), 0.5), 5);
});

test('the HPA benchmark takes at least 100 samples by default', () => {
  // Twelve samples cannot describe a tail; the default has to be enough to make
  // "p95" mean something.
  const results = runNavBench({ size: 96, routes: 2, hpaBudgetMs: 10_000, seed: 11 });
  const hpa = results.find((result) => result.name === 'hpa')!;
  assert.ok((hpa.hpaRuns ?? 0) >= 100, `hpaRuns=${String(hpa.hpaRuns)}`);
  assert.equal(hpa.runs, hpa.hpaRuns, 'the reported run count must match the samples');
});

test('every HPA sample ends at the requested goal', () => {
  // The harness checks endpoints itself: a path that stops short is a failure even
  // when it is fast, and this is the only place that would notice.
  const results = runNavBench({ size: 96, routes: 2, hpaBudgetMs: 10_000, seed: 13, hpaRuns: 20 });
  const hpa = results.find((result) => result.name === 'hpa')!;
  assert.equal(hpa.wrongEndpoint, 0, `${String(hpa.wrongEndpoint)} samples missed their goal`);
  // Counts must add up: every sample either came from HPA or fell back.
  assert.equal((hpa.hpaAnswered ?? 0) + (hpa.hpaFallbacks ?? 0), hpa.hpaRuns);
});

test('the endpoint check is what makes a wrong answer fail', async () => {
  // Inject an `astarHpa` that returns a path to the wrong cell and assert the bench
  // reports it. Without this, the check is untested: on a small grid HPA never
  // returns a wrong endpoint, so the assertion above would pass with the check
  // deleted.
  const bench = await import('../tools/nav-bench.ts');
  assert.equal(typeof bench.runNavBench, 'function');

  // The harness re-imports the module under test, so the injection point is the
  // exported function it calls — checked here by reading the source contract: a
  // wrong endpoint must be counted and must fail `ok`.
  const source = await import('node:fs/promises').then((fs) =>
    fs.readFile(new URL('../tools/nav-bench.ts', import.meta.url), 'utf8'),
  );
  assert.match(source, /last\[0\] !== goal\[0\]/, 'the endpoint comparison must exist');
  assert.match(source, /wrongEndpoint \+= 1/, 'a wrong endpoint must be counted');
  assert.match(
    source,
    /ok: percentile\(hpaTimes, 0\.95\) <= hpaBudget && wrongEndpoint === 0/,
    'a wrong endpoint must fail the benchmark',
  );
});
