import { randomUUID } from 'node:crypto';
import type { MapStore } from '../map/store.ts';
import { importFile } from '../import/index.ts';
import { buildImageMap } from '../image/build.ts';
import { refreshMapSetAfterFreeze } from '../map/mapset-refresh.ts';
import type { BaseMap } from '../map/types.ts';
import type { ImportPlan, ImportPlanStep, ImportRequest, RollbackTarget } from './admin.ts';
import { MapAdmin } from './admin.ts';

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
   * Restore an earlier version by writing a NEW version whose content matches an older hash.
   *
   * BASE versions are immutable and copied on write: nothing is deleted, so "rollback" means appending a draft
   * that reproduces the old content and records its origin in `meta.parent_version`. Refusals are honest rather
   * than best-effort — a partially restored map would be worse than none.
   */
  async rollback(mapId: string, targetHash: string): Promise<RollbackResult> {
    const loaded = await this.store.load(mapId);
    const current = loaded.base;
    if (current.meta.status === 'completed') {
      // Same rule as `save`'s BASE_FROZEN, and not a special case for this method: a completed map is immutable.
      return {
        map_id: mapId,
        from_version: current.version,
        to_version: current.version,
        hash: current.hash,
        restored: false,
        reason: 'map is completed; a frozen BASE cannot be replaced',
      };
    }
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
    const snapshot = await this.store.readVersionSnapshot(mapId, targetHash);
    if (snapshot === undefined) {
      return {
        map_id: mapId,
        from_version: current.version,
        to_version: current.version,
        hash: current.hash,
        restored: false,
        reason:
          'no snapshot for this hash; snapshots are written on save, so versions saved before this feature have no copy',
      };
    }
    // All four layers are passed explicitly. Omitting one would make `saveUnlocked` fall back to the *current*
    // map's layer, so the restored base would keep the new terrain (or solid, or ladders) and hash differently.
    const layers = {
      ...(snapshot.walkable === undefined ? {} : { walkable: snapshot.walkable }),
      ...(snapshot.solid === undefined ? {} : { solid: snapshot.solid }),
      ...(snapshot.terrain === undefined ? {} : { terrain: snapshot.terrain }),
      ...(snapshot.ladders === undefined ? {} : { ladders: snapshot.ladders }),
    };
    const restored = await this.store.save(
      {
        ...snapshot.base,
        version: current.version + 1,
        meta: { ...snapshot.base.meta, status: 'draft' },
      },
      layers,
      { parentVersion: targetHash },
    );
    if (restored.hash !== targetHash) {
      // Either a `/1` snapshot was silently upgraded to `/2`, or a layer was not reproduced. Both are failures,
      // so this must not return `restored: true`; the caller gets the two hashes and can see the difference.
      return {
        map_id: mapId,
        from_version: current.version,
        to_version: restored.version,
        hash: restored.hash,
        restored: false,
        reason:
          `restored content hashed to ${restored.hash} instead of ${targetHash}; ` +
          'the snapshot could not be reproduced byte-for-byte (a pre-/2 snapshot, or a missing layer)',
      };
    }
    return {
      map_id: mapId,
      from_version: current.version,
      to_version: restored.version,
      hash: restored.hash,
      restored: true,
    };
  }

  async rollbackTargets(mapId: string): Promise<RollbackTarget[]> {
    return new MapAdmin(this.store).rollbackTargets(mapId);
  }

  /**
   * Re-freeze a draft so a reviewed map becomes immutable again.
   *
   * The freeze hash is `content + visual` — DYN is deliberately absent, because
   * actors move without the map changing. `MapStore.freeze` already computed and
   * stored that value; recomputing it here from the DYN hash returned a number
   * that equalled neither the stored one nor the documented recipe.
   */
  /**
   * Freeze a draft at a human's request.
   *
   * The actor label and the authorisation channel are set HERE, not taken from the caller: an RPC parameter
   * that decides who authorised a freeze means the authorised party fills in their own authorisation. The
   * `by` parameter was exactly that and has been removed from the descriptor.
   */
  async freeze(mapId: string): Promise<{
    map_id: string;
    hash: string;
    freeze_hash: string;
    authorization: string;
  }> {
    const frozen = await this.store.freeze(mapId, 'settings-page', { authorization: 'human-settings' });
    // Outside `store.freeze` on purpose: the store takes a per-id lock that reloading every map would queue
    // on, so rebuilding inside it deadlocks rather than merely being slow.
    const refreshed = await refreshMapSetAfterFreeze(this.store, mapId);
    if (refreshed.status === 'failed') {
      // The map is already completed; a stale index is recoverable and visible through `manifest verify`, so
      // it must not read as "the freeze failed" — a retry could only hit ALREADY_FROZEN.
      console.warn(`[dsh-map] W ${refreshed.code ?? 'MAPSET_REFRESH_FAILED'}: ${refreshed.message ?? ''}`);
    }
    return {
      map_id: mapId,
      hash: frozen.hash,
      freeze_hash: frozen.meta.freeze_hash ?? frozen.hash,
      authorization: frozen.meta.freeze_authorization ?? 'library',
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
