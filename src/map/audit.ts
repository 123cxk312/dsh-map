import type { BaseMap, EntityAudit, SourceKind } from './types.ts';

export interface AuditDefaults {
  source?: SourceKind;
  confidence?: number;
  version?: number;
  evidence?: string;
}

function sourceKind(value: string | undefined, fallback: SourceKind): SourceKind {
  if (value === 'manual' || value === 'import' || value === 'vision' || value === 'ai' || value === 'hybrid') {
    return value;
  }
  return fallback;
}

function clampConfidence(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

export function ensureEntityAudit(base: BaseMap, defaults: AuditDefaults = {}): number {
  const source = defaults.source ?? base.meta.source;
  const confidence = clampConfidence(defaults.confidence, base.meta.confidence);
  const version = Math.max(1, Math.floor(defaults.version ?? 1));
  const evidence = defaults.evidence ?? 'migrated';
  let added = 0;
  const apply = (entity: { audit?: EntityAudit }, override?: Partial<EntityAudit>): void => {
    if (entity.audit !== undefined) return;
    entity.audit = {
      source: override?.source ?? source,
      confidence: override?.confidence ?? confidence,
      version: override?.version ?? version,
      ...(override?.evidence ?? evidence ? { evidence: override?.evidence ?? evidence } : {}),
    };
    added++;
  };

  const entities = base.entities as unknown as Record<
    string,
    Array<{ audit?: EntityAudit; source?: string; confidence?: number }> | undefined
  >;
  for (const key of Object.keys(entities)) {
    const list = entities[key];
    if (!Array.isArray(list)) continue;
    for (const entity of list) {
      apply(entity, {
        source: auditSourceFromJumpLink(entity.source, source),
        confidence: clampConfidence(entity.confidence, confidence),
      });
    }
  }
  for (const region of base.layers.regions ?? []) apply(region);
  for (const choke of base.derived?.chokes ?? []) apply(choke);
  for (const route of base.derived?.routes ?? []) apply(route);
  return added;
}

export function missingAuditCount(base: BaseMap): number {
  let missing = 0;
  const auditEntities = (list: Array<{ audit?: EntityAudit }> | undefined): void => {
    for (const entity of list ?? []) if (entity.audit === undefined) missing++;
  };
  const entities = base.entities as unknown as Record<string, Array<{ audit?: EntityAudit }> | undefined>;
  for (const key of Object.keys(entities)) auditEntities(entities[key]);
  auditEntities(base.layers.regions);
  auditEntities(base.derived?.chokes);
  auditEntities(base.derived?.routes);
  return missing;
}

export function auditSourceFromJumpLink(value: string | undefined, fallback: SourceKind): SourceKind {
  if (value === undefined) return fallback;
  if (value.includes('vision')) return 'vision';
  if (value.includes('ai')) return 'ai';
  if (value.includes('import')) return 'import';
  if (value.includes('manual')) return 'manual';
  return fallback;
}
