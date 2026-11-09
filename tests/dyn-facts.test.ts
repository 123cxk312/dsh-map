import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DynFactError,
  actorFactSource,
  actorOrigin,
  applyDynUpdates,
  dynFactIssues,
  evaluateDynActor,
  evaluateDynActors,
} from '../src/map/dyn-facts.ts';
import type { DynActor, DynState, HashString } from '../src/core/hash/types.ts';
import { fixture } from './helpers.ts';

const digest = (char: string): HashString => `sha256:${char.repeat(64)}` as HashString;

function player(overrides: Partial<DynActor> = {}): DynActor {
  return {
    id: 'C1',
    kind: 'player',
    pos: [1, 1],
    state: 'current',
    conf: 1,
    version: 1,
    last_seen: 100,
    ttl: 10,
    ...overrides,
  };
}

function state(actors: DynActor[] = [player()]): DynState {
  return {
    schema: 'dsh-map/dyn/2',
    map_id: 'dyn_facts',
    base_hash: digest('a'),
    rev: 3,
    actors,
    changes: [],
  };
}

test('DYN TTL projects current, last_known and expired without mutating the actor', () => {
  const actor = player({ blocking: true });
  const current = evaluateDynActor(actor, 110);
  assert.equal(current.state, 'current');
  assert.equal(current.expired, false);
  assert.equal(current.conf, 1);
  assert.equal(current.blocking, true);

  const stale = evaluateDynActor(actor, 115);
  assert.equal(stale.state, 'last_known');
  assert.equal(stale.expired, false);
  assert.ok(stale.conf > 0.7 && stale.conf < 0.8);
  assert.equal(stale.blocking, false);

  const gone = evaluateDynActor(actor, 125);
  assert.equal(gone.state, 'last_known');
  assert.equal(gone.expired, true);
  assert.equal(gone.conf, 0);
  assert.equal(actor.pos[0], 1);
  assert.equal(actor.state, 'current');

  assert.deepEqual(
    evaluateDynActors([actor], 125).map((fact) => fact.actor.id),
    [],
  );
  assert.deepEqual(
    evaluateDynActors([actor], 125, { includeExpired: true }).map((fact) => fact.actor.id),
    ['C1'],
  );
});

test('DYN TTL keeps explicit inferred/dead semantics and no-ttl facts permanent', () => {
  assert.equal(evaluateDynActor(player({ state: 'inferred' }), 115).state, 'inferred');
  assert.equal(evaluateDynActor(player({ state: 'dead' }), 999).state, 'dead');
  const permanent = player({ ttl: undefined, state: 'current' });
  const view = evaluateDynActor(permanent, 999);
  assert.equal(view.expired, false);
  assert.equal(view.state, 'current');
});

test('legacy dyn/1 source objects are geometry, dyn/2 strings are fact provenance', () => {
  const legacy = player({
    source: { kind: 'detected', pixel: [10, 20] },
  });
  assert.deepEqual(actorOrigin(legacy), { kind: 'detected', pixel: [10, 20] });
  assert.equal(actorFactSource(legacy), undefined);

  const current = player({
    origin: { kind: 'seed', coords: 'tile' },
    source: 'manual',
  });
  assert.deepEqual(actorOrigin(current), { kind: 'seed', coords: 'tile' });
  assert.equal(actorFactSource(current), 'manual');
});

test('applyDynUpdates is optimistic and never silently overwrites', () => {
  const original = state();
  const next = applyDynUpdates(
    original,
    [
      {
        op: 'update',
        id: 'C1',
        actor: { ...player(), pos: [2, 2] },
        expected_version: 1,
      },
    ],
    { expected_rev: 3, now: 200 },
  );
  assert.equal(next.rev, 4);
  assert.equal(next.schema, 'dsh-map/dyn/2');
  assert.deepEqual(next.actors[0]?.pos, [2, 2]);
  assert.equal(next.actors[0]?.version, 2);
  assert.equal(next.actors[0]?.last_seen, 200);
  assert.equal(original.actors[0]?.pos[0], 1);
  assert.equal(original.rev, 3);

  assert.throws(
    () => applyDynUpdates(original, [], { expected_rev: 2 }),
    (error: unknown) => error instanceof DynFactError && error.code === 'ERR_DYN_CONFLICT',
  );
  assert.throws(
    () =>
      applyDynUpdates(original, [
        { op: 'update', id: 'C1', actor: { ...player(), pos: [2, 2] }, expected_version: 9 },
      ]),
    (error: unknown) => error instanceof DynFactError && error.code === 'ERR_DYN_CONFLICT',
  );
  assert.throws(
    () => applyDynUpdates(original, [{ op: 'add', id: 'C1', actor: player() }]),
    (error: unknown) => error instanceof DynFactError && error.code === 'ERR_DYN_CONFLICT',
  );
  const removed = applyDynUpdates(original, [{ op: 'remove', id: 'C1' }]);
  assert.equal(removed.actors.length, 0);
  assert.equal(removed.rev, 4);
});

test('updating a legacy dyn/1 actor moves geometry source to origin', () => {
  const legacy = player({ source: { kind: 'detected', pixel: [4, 5] } });
  const next = applyDynUpdates(state([legacy]), [
    { op: 'update', id: 'C1', actor: { ...legacy, pos: [2, 2] } },
  ]);
  assert.deepEqual(next.actors[0]?.origin, { kind: 'detected', pixel: [4, 5] });
  assert.equal(next.actors[0]?.source, undefined);
});

test('DYN fact validation rejects ids that collide with BASE entities', () => {
  const result = fixture('empty', { width: 8, height: 8, id: 'dyn_collision' });
  result.base.entities.spawns = [{ id: 'C1', pos: [0, 0] }];
  const issues = dynFactIssues(state([player()]), result.base, result.walkable);
  assert.ok(issues.some((issue) => issue.code === 'DYN_FACT_BASE_ID_COLLISION'));
});

test('DYN fact validation catches kind, state, conf, ttl, time, duplicates and blocking', () => {
  const issues = dynFactIssues(
    state([
      player({ kind: 'ghost' as never }),
      player({ id: 'C1', conf: 1.4 }),
      player({ id: 'E1', state: 'teleporting' as never }),
      player({ id: 'E2', ttl: 0 }),
      player({ id: 'E3', last_seen: 10, observed_at: 20 }),
      player({ id: 'E4', blocking: 'yes' as never }),
      player({ id: 'E5', version: 0 }),
    ]),
  );
  const codes = new Set(issues.map((issue) => issue.code));
  for (const code of [
    'DYN_FACT_KIND',
    'DYN_FACT_CONF',
    'DYN_FACT_STATE',
    'DYN_FACT_TTL',
    'DYN_FACT_TIME',
    'DYN_FACT_BLOCKING',
    'DYN_FACT_VERSION',
    'DYN_FACT_DUPLICATE_ID',
  ]) {
    assert.ok(codes.has(code), `${code} must be reported: ${issues.map((item) => item.code).join(',')}`);
  }
});
