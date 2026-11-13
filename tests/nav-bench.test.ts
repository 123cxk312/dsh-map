import test from 'node:test';
import assert from 'node:assert/strict';
import { runNavBench } from '../tools/nav-bench.ts';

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
});
