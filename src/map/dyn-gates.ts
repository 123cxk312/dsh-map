import type { DynActor } from '../core/hash/types.ts';

export type DynGate = 'sensor' | 'semantic' | 'persistence' | 'relevance';

export interface DynCandidate {
  readonly kind: string;
  readonly conf: number;
  readonly area_pixels?: number;
  readonly ui?: boolean;
  readonly effect?: boolean;
  readonly observations?: number;
  readonly age?: number;
  readonly blocking?: boolean;
  readonly relevance?: number;
  readonly threat?: boolean;
  readonly objective?: boolean;
  readonly resource?: boolean;
}

export interface DynGateOptions {
  readonly minConfidence?: number;
  readonly minAreaPixels?: number;
  readonly minObservations?: number;
  readonly maxAge?: number;
  readonly minRelevance?: number;
}

export interface DynGateDecision {
  readonly keep: boolean;
  readonly gate: DynGate;
  readonly reason: string;
}

const SEMANTIC_KINDS = new Set([
  'player',
  'npc',
  'enemy',
  'ally',
  'obstacle',
  'resource',
  'item',
  'event',
  'hazard',
]);

const DEFAULTS = {
  minConfidence: 0.35,
  minAreaPixels: 4,
  minObservations: 2,
  maxAge: 30,
  minRelevance: 0.3,
} as const;

function optionsWithDefaults(options: DynGateOptions): Required<DynGateOptions> {
  return {
    minConfidence: options.minConfidence ?? DEFAULTS.minConfidence,
    minAreaPixels: options.minAreaPixels ?? DEFAULTS.minAreaPixels,
    minObservations: options.minObservations ?? DEFAULTS.minObservations,
    maxAge: options.maxAge ?? DEFAULTS.maxAge,
    minRelevance: options.minRelevance ?? DEFAULTS.minRelevance,
  };
}

function hardKeep(candidate: DynCandidate): boolean {
  return (
    candidate.blocking === true ||
    candidate.threat === true ||
    candidate.objective === true ||
    candidate.resource === true
  );
}

export function gateSensor(
  candidate: DynCandidate,
  options: DynGateOptions = {},
): DynGateDecision {
  const opts = optionsWithDefaults(options);
  if (!Number.isFinite(candidate.conf) || candidate.conf < opts.minConfidence) {
    return { keep: false, gate: 'sensor', reason: 'low_confidence' };
  }
  if (candidate.ui === true) {
    return { keep: false, gate: 'sensor', reason: 'ui_region' };
  }
  if (
    candidate.area_pixels !== undefined &&
    (!Number.isFinite(candidate.area_pixels) || candidate.area_pixels < opts.minAreaPixels)
  ) {
    return { keep: false, gate: 'sensor', reason: 'too_small' };
  }
  return { keep: true, gate: 'sensor', reason: 'visible' };
}

export function gateSemantic(
  candidate: DynCandidate,
  _options: DynGateOptions = {},
): DynGateDecision {
  if (candidate.effect === true) {
    return { keep: false, gate: 'semantic', reason: 'effect_only' };
  }
  if (!SEMANTIC_KINDS.has(candidate.kind)) {
    return { keep: false, gate: 'semantic', reason: 'unsupported_kind' };
  }
  return { keep: true, gate: 'semantic', reason: 'semantic_entity' };
}

export function gatePersistence(
  candidate: DynCandidate,
  options: DynGateOptions = {},
): DynGateDecision {
  const opts = optionsWithDefaults(options);
  if (hardKeep(candidate)) {
    return { keep: true, gate: 'persistence', reason: 'hard_keep' };
  }
  if (candidate.age !== undefined && candidate.age > opts.maxAge) {
    return { keep: false, gate: 'persistence', reason: 'stale' };
  }
  if ((candidate.observations ?? 1) < opts.minObservations) {
    return { keep: false, gate: 'persistence', reason: 'transient' };
  }
  return { keep: true, gate: 'persistence', reason: 'persistent' };
}

export function gateRelevance(
  candidate: DynCandidate,
  options: DynGateOptions = {},
): DynGateDecision {
  const opts = optionsWithDefaults(options);
  if (hardKeep(candidate)) {
    return { keep: true, gate: 'relevance', reason: 'hard_keep' };
  }
  if ((candidate.relevance ?? 0.5) < opts.minRelevance) {
    return { keep: false, gate: 'relevance', reason: 'not_relevant' };
  }
  return { keep: true, gate: 'relevance', reason: 'relevant' };
}

/** Runs the four gates in order and returns the first rejection. */
export function evaluateDynCandidate(
  candidate: DynCandidate,
  options: DynGateOptions = {},
): DynGateDecision {
  for (const gate of [gateSensor, gateSemantic, gatePersistence, gateRelevance]) {
    const decision = gate(candidate, options);
    if (!decision.keep) return decision;
  }
  return { keep: true, gate: 'relevance', reason: 'keep' };
}

export function candidateFromActor(actor: DynActor, at: number): DynCandidate {
  const seen = actor.last_seen ?? actor.observed_at ?? actor.updated_at;
  const hard =
    actor.blocking === true ||
    actor.kind === 'resource' ||
    actor.kind === 'hazard' ||
    actor.kind === 'event';
  return {
    kind: actor.kind,
    conf: actor.conf ?? 1,
    observations: actor.version ?? 1,
    ...(seen === undefined ? {} : { age: Math.max(0, at - seen) }),
    ...(actor.blocking === undefined ? {} : { blocking: actor.blocking }),
    relevance: hard ? 0.8 : 0.5,
    threat: actor.kind === 'enemy' || actor.kind === 'hazard',
    objective: actor.kind === 'event',
    resource: actor.kind === 'resource',
  };
}

export const DYN_GATE_DEFAULTS = DEFAULTS;
