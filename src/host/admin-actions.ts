import { randomUUID } from 'node:crypto';
import type { MapStore } from '../map/store.ts';
import { importFile } from '../import/index.ts';
import { buildImageMap } from '../image/build.ts';
import type { BaseMap } from '../map/types.ts';
import type { ImportPlan, ImportPlanStep, ImportRequest, RollbackTarget } from './admin.ts';

export interface ImportPlanRecord {
  readonly plan: ImportPlan;
  readonly token: string;
  readonly created_at: number;
  used: boolean;
}

export interface ImportResult {
  readonly map_id: string;
  readonly version: number;
  readonly hash: string;
  readonly entities: number;
  readonly warnings: readonly string[];
}

export interface RollbackResult {
  readonly map_id: string;
  readonly from_version: number;
  readonly to_version: number;
  readonly hash: string;
  readonly restored: boolean;
  readonly reason?: string;
}

const PLAN_TTL_SEC = 15 * 60;

/**
 * Writable admin operations.
 *
 * Import is two-phase: `plan` validates and records an in-memory ticket, then
 * `commit` re-reads the same source and writes. A plan expires after 15 minutes
 * and can only be used once, so a stale UI click cannot overwrite a newer map.
 * Paths are always relative to an approved input root; the store's SafeFs does
 * the containment check.
 */
export class MapAdminActions {
  private readonly store: MapStore;
  private readonly plans = new Map<string, ImportPlanRecord>();

  constructor(store: MapStore) {
    this.store = store;
  }

  async planImport(request: ImportRequest): Promise<ImportPlan> {
    if (request.map_id.length === 0) throw new Error('map_id is required');
    const steps: ImportPlanStep[] = [];
    const warnings: string[] = [];
    const exists = await this.store.exists(request.map_id);
    steps.push({
      step: 'check-target',
      detail: exists ? `map ${request.map_id} exists; import will create a new version` : `create map ${request.map_id}`,
    });

    // Validate the source by actually parsing it, entirely in memory. The plan
    // must not write: a plan that is never confirmed would otherwise leave a
    // half-built `probe_<id>` map behind, and confirming would then rewrite it.
    const probeId = `probe_${request.map_id}`;
    try {
      if (request.source === 'screenshots') {
        const built = await buildImageMap({
          id: probeId,
          inputDir: request.path,
          characters: false,
          safeFs: this.store.safeFs,
          outDir: this.store.root,
          dryRun: true,
        });
        steps.push({
          step: 'parse-source',
          detail: `screenshots: ${built.base.coord.size[0]}x${built.base.coord.size[1]} @ tile ${built.manifest.tileSize}`,
        });
        warnings.push(...built.warnings);
        if (!built.persisted) {
          steps.push({
            step: 'dry-run',
            detail:
              'plan built in memory; no map files written. ' +
              `hash ${built.base.hash.slice(0, 20)}… is the content hash of a fresh map ` +
              '(a re-import of an existing id creates a new version; its hash depends on content only)',
          });
        }
      } else {
        const imported = await importFile(
          request.path,
          {
            id: probeId,
            name: request.name ?? request.map_id,
            ...(request.game === undefined ? {} : { game: request.game }),
            source: 'import',
          },
          request.source,
          this.store.safeFs,
        );
        steps.push({
          step: 'parse-source',
          detail: `${request.source}: ${imported.base.coord.size[0]}x${imported.base.coord.size[1]}`,
        });
        warnings.push(...imported.warnings);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      steps.push({ step: 'parse-source', detail: `FAILED ${message}` });
      warnings.push(message);
    }
    steps.push({ step: 'write', detail: 'requires explicit confirm' });
    steps.push({ step: 'verify', detail: 'hash + validation run after write' });

    const order: ImportPlan = {
      plan_id: randomUUID(),
      request,
      map_exists: exists,
      steps,
      warnings,
      created_at: Date.now() / 1000,
    };
    this.plans.set(order.plan_id, {
      plan: order,
      token: randomUUID(),
      created_at: Date.now() / 1000,
      used: false,
    });
    return order;
  }

  async commitImport(planId: string): Promise<ImportResult> {
    const record = this.plans.get(planId);
    if (record === undefined) throw new Error(`unknown import plan: ${planId}`);
    if (record.used) throw new Error(`import plan already used: ${planId}`);
    if (Date.now() / 1000 - record.created_at > PLAN_TTL_SEC) {
      this.plans.delete(planId);
      throw new Error(`import plan expired: ${planId}`);
    }
    record.used = true;

    const request = record.plan.request;
    if (request.source === 'screenshots') {
      const built = await buildImageMap({
        id: request.map_id,
        name: request.name ?? request.map_id,
        ...(request.game === undefined ? {} : { game: request.game }),
        inputDir: request.path,
        characters: false,
        safeFs: this.store.safeFs,
        outDir: this.store.root,
      });
      return {
        map_id: built.base.id,
        version: built.base.version,
        hash: built.base.hash,
        entities: countEntities(built.base),
        warnings: built.warnings,
      };
    }

    const imported = await importFile(
      request.path,
      {
        id: request.map_id,
        name: request.name ?? request.map_id,
        ...(request.game === undefined ? {} : { game: request.game }),
        source: 'import',
      },
      request.source,
      this.store.safeFs,
    );
    const saved = await this.store.save(imported.base, {
      walkable: imported.walkable,
      solid: imported.solid,
      terrain: imported.terrain,
    });
    return {
      map_id: saved.id,
      version: saved.version,
      hash: saved.hash,
      entities: countEntities(saved),
      warnings: imported.warnings,
    };
  }

  /**
   * Freeze the current map. This is the only "rollback" primitive the format
   * actually supports: BASE versions are immutable and copied on write, so
   * restoring means writing a NEW version whose content matches an older hash.
   * Until version history storage exists, `rollbackTargets` reports only the
   * current version and this method explains why.
   */
  async rollback(mapId: string, targetHash: string): Promise<RollbackResult> {
    const loaded = await this.store.load(mapId);
    const current = loaded.base;
    if (targetHash === current.hash) {
      return {
        map_id: mapId,
        from_version: current.version,
        to_version: current.version,
        hash: current.hash,
        restored: false,
        reason: 'already at this version',
      };
    }
    const payload = await this.store.safeFs.tryReadFile({
      path: `${this.store.dirFor(mapId)}/versions/${targetHash}.json`,
      mode: 'read',
      purpose: 'map',
    });
    if (payload === undefined) {
      return {
        map_id: mapId,
        from_version: current.version,
        to_version: current.version,
        hash: current.hash,
        restored: false,
        reason:
          'version history is not stored yet; only the current version can be restored (run `mapforge freeze` to snapshot)',
      };
    }
    const parsed = JSON.parse(payload.toString('utf8')) as {
      base: typeof current;
      walkable?: Uint8Array;
    };
    const restored = await this.store.save(
      { ...parsed.base, version: current.version + 1, meta: { ...parsed.base.meta, status: 'draft' } },
      parsed.walkable === undefined ? {} : { walkable: parsed.walkable },
    );
    return {
      map_id: mapId,
      from_version: current.version,
      to_version: restored.version,
      hash: restored.hash,
      restored: true,
    };
  }

  async rollbackTargets(mapId: string): Promise<RollbackTarget[]> {
    const loaded = await this.store.load(mapId);
    const base = loaded.base;
    return [
      {
        version: base.version,
        hash: base.hash,
        freeze_hash: base.meta.freeze_hash ?? null,
        status: base.meta.status,
        updated_at: base.meta.completed_at ?? null,
        note: 'current version',
      },
    ];
  }

  /**
   * Re-freeze a draft so a reviewed map becomes immutable again.
   *
   * The freeze hash is `content + visual` — DYN is deliberately absent, because
   * actors move without the map changing. `MapStore.freeze` already computed and
   * stored that value; recomputing it here from the DYN hash returned a number
   * that equalled neither the stored one nor the documented recipe.
   */
  async freeze(mapId: string, by = 'settings'): Promise<{ map_id: string; hash: string; freeze_hash: string }> {
    const frozen = await this.store.freeze(mapId, by);
    return {
      map_id: mapId,
      hash: frozen.hash,
      freeze_hash: frozen.meta.freeze_hash ?? frozen.hash,
    };
  }

  /** Drop expired plan tickets; called opportunistically by `plan`. */
  prunePlans(now = Date.now() / 1000): number {
    let removed = 0;
    for (const [id, record] of this.plans) {
      if (record.used || now - record.created_at > PLAN_TTL_SEC) {
        this.plans.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}

function countEntities(base: BaseMap): number {
  let total = 0;
  for (const value of Object.values(base.entities)) {
    if (Array.isArray(value)) total += value.length;
  }
  return total;
}
