import test from 'node:test';
import assert from 'node:assert/strict';
import {
  candidateFromActor,
  evaluateDynCandidate,
  gatePersistence,
  gateRelevance,
  gateSemantic,
  gateSensor,
  type DynCandidate,
} from '../src/map/dyn-gates.ts';

function candidate(overrides: Partial<DynCandidate> = {}): DynCandidate {
  return {
    kind: 'enemy',
    conf: 0.9,
    observations: 3,
    ...overrides,
  };
}

test('sensor gate drops low confidence, UI regions and tiny areas', () => {
  assert.equal(gateSensor(candidate({ conf: 0.2 })).keep, false);
  assert.equal(gateSensor(candidate({ ui: true })).reason, 'ui_region');
  assert.equal(gateSensor(candidate({ area_pixels: 2 })).reason, 'too_small');
  assert.equal(gateSensor(candidate({ conf: 0.35, area_pixels: 4 })).keep, true);
  assert.equal(gateSensor(candidate({ conf: 1, area_pixels: 20 })).keep, true);
});

test('semantic gate drops effects and unsupported kinds', () => {
  assert.equal(gateSemantic(candidate({ effect: true })).reason, 'effect_only');
  assert.equal(gateSemantic(candidate({ kind: 'particle' })).reason, 'unsupported_kind');
  for (const kind of ['player', 'npc', 'enemy', 'ally', 'obstacle', 'resource', 'item', 'event', 'hazard']) {
    assert.equal(gateSemantic(candidate({ kind })).keep, true, kind);
  }
});

test('persistence gate keeps hard targets and drops transient/stale facts', () => {
  assert.equal(gatePersistence(candidate({ observations: 1 })).reason, 'transient');
  assert.equal(gatePersistence(candidate({ observations: 2 })).keep, true);
  assert.equal(gatePersistence(candidate({ observations: 1, blocking: true })).keep, true);
  assert.equal(gatePersistence(candidate({ observations: 1, objective: true })).keep, true);
  assert.equal(gatePersistence(candidate({ age: 31 })).reason, 'stale');
});

test('relevance gate drops low-value facts but keeps hard targets', () => {
  assert.equal(gateRelevance(candidate({ relevance: 0.1 })).reason, 'not_relevant');
  assert.equal(gateRelevance(candidate({ relevance: 0.5 })).keep, true);
  assert.equal(gateRelevance(candidate({ relevance: 0, threat: true })).keep, true);
  assert.equal(gateRelevance(candidate({ relevance: 0, objective: true })).keep, true);
});

test('candidateFromActor maps DYN facts into gate inputs', () => {
  const candidate = candidateFromActor(
    {
      id: 'R1',
      kind: 'resource',
      pos: [2, 2],
      state: 'current',
      conf: 0.9,
      version: 3,
      last_seen: 100,
    },
    115,
  );
  assert.equal(candidate.observations, 3);
  assert.equal(candidate.age, 15);
  assert.equal(candidate.resource, true);
  assert.equal(evaluateDynCandidate(candidate).keep, true);
});

test('evaluateDynCandidate applies gates in order', () => {
  assert.equal(evaluateDynCandidate(candidate({ conf: 0.1, kind: 'particle' })).gate, 'sensor');
  assert.equal(evaluateDynCandidate(candidate({ effect: true })).gate, 'semantic');
  assert.equal(evaluateDynCandidate(candidate({ observations: 1 })).gate, 'persistence');
  assert.equal(
    evaluateDynCandidate(candidate({ observations: 3, relevance: 0.1 })).gate,
    'relevance',
  );
  const keep = evaluateDynCandidate(candidate({ relevance: 0.5 }));
  assert.equal(keep.keep, true);
  assert.equal(keep.reason, 'keep');
});
