import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeVarSet } from '../src/map/merge.ts';
import {
  assertNoVarConflicts,
  evaluateWhen,
  parseVarContext,
  parseVarPatch,
  selectActiveVars,
  varSetHash,
  VarError,
  type VarPatch,
} from '../src/map/var.ts';
import { listVarIds, loadActiveVarSet, loadVar, writeVar } from '../src/map/var-store.ts';
import { MapStore } from '../src/map/store.ts';
import { runValidationReport } from '../src/map/validation-report.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

function patch(overrides: Partial<VarPatch> = {}): VarPatch {
  return {
    schema: 'dsh-map/var/1',
    var_id: 'q12_done',
    map_id: 'var_map',
    scope: 'quest',
    priority: 10,
    when: { quest: 'Q12', state: 'done' },
    chunks: [],
    entities: [],
    portals: [],
    regions: [],
    meta: { source: 'human', confidence: 0.98, version: 1 },
    ...overrides,
  };
}

async function makeStore(): Promise<{ dir: string; store: MapStore; result: ReturnType<typeof fixture> }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'var_map' });
  await store.save(result.base, result);
  return { dir, store, result };
}

test('VAR conditions support quest, save, flag and all/any/not', () => {
  assert.equal(evaluateWhen({ quest: 'Q12', state: 'done' }, { quests: { Q12: 'done' } }), true);
  assert.equal(evaluateWhen({ quest: 'Q12', state: 'done' }, { quests: { Q12: 'in_progress' } }), false);
  assert.equal(evaluateWhen({ save: 'slot1' }, { save: 'slot1' }), true);
  assert.equal(evaluateWhen({ flag: 'bridge' }, { flags: { bridge: true } }), true);
  assert.equal(evaluateWhen({ flag: 'bridge', eq: false }, { flags: { bridge: true } }), false);
  assert.equal(
    evaluateWhen(
      { all: [{ quest: 'Q12', state: 'done' }, { flag: 'bridge', eq: true }] },
      { quests: { Q12: 'done' }, flags: { bridge: true } },
    ),
    true,
  );
  assert.equal(
    evaluateWhen(
      { any: [{ quest: 'Q12', state: 'done' }, { save: 'slot2' }] },
      { save: 'slot2' },
    ),
    true,
  );
  assert.equal(evaluateWhen({ not: { save: 'slot1' } }, { save: 'slot2' }), true);
});

test('VAR schema rejects deferred scopes and malformed conditions', () => {
  assert.throws(
    () => parseVarPatch({ ...patch(), scope: 'weather' }),
    (error: unknown) => error instanceof VarError && error.code === 'ERR_VAR_INVALID',
  );
  assert.throws(
    () => parseVarPatch({ ...patch(), when: { quest: 'Q12' } }),
    (error: unknown) => error instanceof VarError && error.code === 'ERR_VAR_INVALID',
  );
  assert.throws(
    () => parseVarPatch({ ...patch(), when: { all: [] } }),
    (error: unknown) => error instanceof VarError && error.code === 'ERR_VAR_INVALID',
  );
});

test('VAR store writes atomically under maps/<id>/var and lists it', async () => {
  const { dir, store } = await makeStore();
  try {
    const path = await writeVar(store, patch());
    assert.match(path, /var[\\/]q12_done\.json$/);
    assert.deepEqual(await listVarIds(store, 'var_map'), ['q12_done']);
    const loaded = await loadVar(store, 'var_map', 'q12_done');
    assert.equal(loaded.var_id, 'q12_done');
    assert.ok('quest' in loaded.when && loaded.when.quest === 'Q12');
    await assert.rejects(
      () =>
        store.safeFs.writeFileAtomic(
          {
            path: join(dir, 'var_map', '.audit', 'security.jsonl'),
            mode: 'write',
            purpose: 'map',
          },
          '{}',
        ),
      (error: unknown) =>
        error instanceof Error && (error as Error & { code?: string }).code === 'FS_SECRET_DENIED',
    );
  } finally {
    await cleanup(dir);
  }
});

test('VAR set hash is stable across JSON key order and ignores audit metadata', () => {
  const a = patch({
    chunks: [{ cx: 0, cy: 0, tiles: [{ x: 1, y: 1, layer: 'walkable', from: 1, to: 0 }] }],
    meta: { source: 'human', confidence: 0.9, version: 1, reason: 'a' },
  });
  const b = parseVarPatch(
    JSON.parse(
      JSON.stringify({
        ...a,
        meta: { source: 'ai', confidence: 0.5, version: 1, reason: 'b' },
      }),
    ),
  );
  assert.equal(varSetHash('var_map', [a]), varSetHash('var_map', [b]));
  assert.notEqual(
    varSetHash('var_map', [a]),
    varSetHash('var_map', [{ ...b, meta: { ...b.meta, version: 2 } }]),
  );
});

test('active VAR selection filters conditions and sorts by priority', () => {
  const late = patch({ var_id: 'late', priority: 20, when: { quest: 'Q12', state: 'done' } });
  const early = patch({ var_id: 'early', priority: 10, when: { quest: 'Q12', state: 'done' } });
  const hidden = patch({ var_id: 'hidden', priority: 0, when: { quest: 'Q12', state: 'failed' } });
  const set = selectActiveVars('var_map', [late, hidden, early], { quests: { Q12: 'done' } });
  assert.deepEqual(set.vars.map((item) => item.var_id), ['early', 'late']);
  assert.equal(set.var_set_hash, varSetHash('var_map', [early, late]));
  const saveVar = patch({ var_id: 'slot1', scope: 'save', when: { save: 'slot1' } });
  assert.deepEqual(
    selectActiveVars('var_map', [saveVar], { save: 'slot1' }).vars.map((item) => item.var_id),
    ['slot1'],
  );
  assert.equal(selectActiveVars('var_map', [saveVar], { save: 'slot2' }).vars.length, 0);
});

test('conflicting active VARs fail with ERR_VAR_CONFLICT', () => {
  const a = patch({
    var_id: 'a',
    chunks: [{ cx: 0, cy: 0, tiles: [{ x: 1, y: 1, layer: 'walkable', to: 0 }] }],
  });
  const b = patch({
    var_id: 'b',
    chunks: [{ cx: 0, cy: 0, tiles: [{ x: 1, y: 1, layer: 'walkable', to: 1 }] }],
  });
  assert.throws(
    () => assertNoVarConflicts([a, b]),
    (error: unknown) => error instanceof VarError && error.code === 'ERR_VAR_CONFLICT',
  );
});

test('merge applies tile, entity and region diffs without mutating BASE', async () => {
  const { dir, store, result } = await makeStore();
  try {
    const width = result.base.coord.size[0];
    const index = 1 * width + 1;
    const from = result.walkable![index]!;
    const to = from === 1 ? 0 : 1;
    const beforeSpawn = structuredClone(result.base.entities.spawns);
    const p = patch({
      chunks: [{ cx: 0, cy: 0, tiles: [{ x: 1, y: 1, layer: 'walkable', from, to }] }],
      entities: [
        {
          op: 'add',
          group: 'pois',
          id: 'P12',
          entity: { id: 'P12', pos: [2, 2], kind: 'quest', name: 'Q12' },
        },
      ],
    });
    const set = selectActiveVars('var_map', [p], { quests: { Q12: 'done' } });
    const loaded = await store.load('var_map');
    const merged = mergeVarSet(loaded, set);
    assert.equal(merged.walkable![index], to);
    assert.equal(loaded.walkable![index], from);
    assert.ok(merged.base.entities.pois?.some((poi) => poi.id === 'P12'));
    assert.deepEqual(merged.base.entities.spawns, beforeSpawn);
    assert.equal(merged.active_vars[0], 'q12_done');
    assert.equal(merged.var_set_hash, set.var_set_hash);
    assert.notEqual(merged.snapshot_hash, loaded.base.hash);
  } finally {
    await cleanup(dir);
  }
});

test('VAR store excludes var files from files hash', async () => {
  const { dir, store } = await makeStore();
  try {
    await writeVar(store, patch());
    const loaded = await store.load('var_map');
    const meta = JSON.parse(await readFile(join(dir, 'var_map', 'meta.json'), 'utf8'));
    assert.equal(meta.files['var/q12_done.json'], undefined);
    assert.equal(loaded.files_hash, meta.hashes.files);
  } finally {
    await cleanup(dir);
  }
});

test('B-24 VAR overlay passes for a valid active set', async () => {
  const { dir, store } = await makeStore();
  try {
    const p = patch({
      entities: [
        {
          op: 'add',
          group: 'pois',
          id: 'P12',
          entity: { id: 'P12', pos: [2, 2], kind: 'quest', name: 'Q12' },
        },
      ],
    });
    const loaded = await store.load('var_map');
    const set = selectActiveVars('var_map', [p], { quests: { Q12: 'done' } });
    const report = await runValidationReport(loaded, { varSet: set }, store.safeFs);
    assert.equal(report.checks.find((check) => check.id === 'B-24')?.status, 'pass');
  } finally {
    await cleanup(dir);
  }
});
