import test from 'node:test';
import assert from 'node:assert/strict';
import { benchVerdict, runNavBench } from '../tools/nav-bench.ts';

/**
 * Small-size bench smoke: verifies the harness produces sane, monotonic
 * numbers fast. The real 1024x1024 gate is `node --experimental-strip-types
 * tools/nav-bench.ts` (or `node tools/nav-bench.mjs` after build) so CI runs
 * are not dominated by a multi-second performance test.
 */
test('nav bench harness reports percentiles and an HPA budget verdict', () => {
  const results = runNavBench({ size: 96, routes: 4, hpaBudgetMs: 10_000, seed: 3 });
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
  const results = runNavBench({ size: 128, routes: 2, hpaBudgetMs: 0, seed: 5 });
  const hpa = results.find((result) => result.name === 'hpa')!;
  assert.equal(hpa.ok, false);
  assert.equal(benchVerdict(hpa), 'FAIL');
});

test('an unbudgeted benchmark is INFO, not PASS', () => {
  const results = runNavBench({ size: 96, routes: 2, hpaBudgetMs: 10_000, seed: 9 });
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
