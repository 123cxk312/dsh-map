/**
 * Host-side read model for the settings page — and the values crossing the
 * Remote wire.
 *
 * Everything here is derived from the existing store: no new persistence, no
 * mutation. Writes live in `admin-actions.ts` so the read path can be tested
 * without a writable fixture.
 */

import type { MapStore } from '../map/store.ts';
import type { MapSummary } from '../map/types.ts';
import { join } from 'node:path';
import { probeDynState } from '../map/dyn-store.ts';
import { listSqliteDynConflicts, type DynConflictRecord } from '../map/dyn-sqlite.ts';
import { probeLogEvents } from '../map/log-probe.ts';
import { listDaySummaries, summariseMetrics } from '../map/log-archive.ts';
import { runValidationReport } from '../map/validation-report.ts';
import { renderCard } from '../card/index.ts';
import { loadWorldSnapshot } from '../map/world.ts';
import { runNavBench } from '../../tools/nav-bench.ts';
import {
  summarizeTokens,
  type TokenRecord,
} from '../map/token-observer.ts';

export interface HealthEntry {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface MapAdminOverview {
  readonly version: string;
  readonly schema: string;
  readonly root: string;
  /** Display density the page starts in; `lite` unless configured otherwise. */
  readonly mode: 'lite' | 'advanced';
  readonly maps: number;
  readonly entities: number;
  readonly dyn_actors: number;
  readonly log_events: number;
  readonly archived_days: number;
  readonly health: readonly HealthEntry[];
  /** Token accounting estimate; recorded only, never a gate. */
  readonly tokens: {
    readonly records: number;
    readonly mean: number;
    readonly max: number;
  };
}

export interface MapDetailSummary {
  readonly id: string;
  readonly name: string;
  readonly game: string;
  readonly version: number;
  readonly status: string;
  readonly size: [number, number];
  readonly hash: string;
  readonly freeze_hash: string | null;
  readonly entities: number;
  readonly dyn: {
    /**
     * Three states, because "no DYN data" and "DYN data that cannot be read" are
     * not the same fact and must not render the same way.
     */
    readonly status: 'missing' | 'ok' | 'error';
    /** True only for `ok`; kept so existing callers do not have to switch. */
    readonly present: boolean;
    readonly rev: number;
    readonly actors: number;
    readonly dyn_hash: string | null;
    /** Non-null when the backend exists but cannot be read. */
    readonly error: string | null;
  };
  readonly log: {
    /** Mirrors `dyn.status`: a corrupt log is not the same as no log. */
    readonly status: 'missing' | 'ok' | 'error';
    readonly present: boolean;
    readonly error: string | null;
    readonly events: number;
    readonly days: number;
  };
  readonly validation: {
    readonly pass: number;
    readonly fail: number;
    readonly skipped: number;
    /** Checks that apply but whose evidence is absent or partial. */
    readonly unmeasured: number;
    /** Failing check ids, kept for callers that only need to count them. */
    readonly failures: string[];
    /** The failing checks themselves: id, name, measured metric, and expectation. */
    readonly failureDetails: readonly ValidationFailure[];
    /** Checks that could not run, with the reason the report recorded. */
    readonly skippedDetails: readonly ValidationFailure[];
    /** Checks that apply but could not be decided, with the reason. */
    readonly unmeasuredDetails: readonly ValidationFailure[];
  };
  readonly conflicts: readonly DynConflictRecord[];
  /**
   * Everything `freeze()` would refuse right now, with no allowance applied.
   *
   * The settings page shows these before asking for confirmation: a button that opens a dialog and then
   * fails is worse than a button that says why it cannot proceed.
   */
  readonly freeze_blockers: readonly { readonly code: string; readonly message: string }[];
}

/**
 * One failing or skipped check.
 *
 * A bare `B-12` tells a reader nothing: the id names the rule, but the reason
 * lives in the metric and expectation. Both travel with the id so the settings
 * page can explain what actually went wrong.
 */
export interface ValidationFailure {
  readonly id: string;
  readonly name: string;
  /** What the check measured, e.g. `265.7ms`. */
  readonly metric: string | null;
  /** What it required, e.g. `<= 200ms`. */
  readonly expected: string | null;
  /** Free-form explanation, when the check recorded one. */
  readonly details: string | null;
}

export interface MapPreview {
  readonly map_id: string;
  readonly view: string;
  readonly width: number;
  readonly height: number;
  readonly primitives: number;
  readonly svg: string;
}

export interface ImportRequest {
  readonly source: 'csv' | 'json' | 'tmx' | 'ldtk' | 'screenshots';
  /** Relative path under an allowed input root. Never an absolute path. */
  readonly path: string;
  readonly map_id: string;
  readonly name?: string;
  readonly game?: string;
}

export interface ImportPlanStep {
  readonly step: string;
  readonly detail: string;
}

export interface ImportPlan {
  readonly plan_id: string;
  readonly request: ImportRequest;
  readonly map_exists: boolean;
  readonly steps: readonly ImportPlanStep[];
  readonly warnings: readonly string[];
  readonly created_at: number;
}

export interface RollbackTarget {
  readonly version: number;
  readonly hash: string;
  readonly freeze_hash: string | null;
  readonly status: string;
  readonly updated_at: string | null;
  readonly note: string;
}

export interface SelfCheckEntry {
  readonly id: string;
  readonly status: 'pass' | 'warn' | 'fail';
  readonly detail: string;
  /** `smoke` means bounded input, not the G2 gate; absent means full. */
  readonly scope?: 'smoke' | 'full';
}

export interface SelfCheckReport {
  readonly ok: boolean;
  /** The whole report's input scope, so `ok` cannot be read as a G2 pass. */
  readonly scope: 'smoke' | 'full';
  readonly entries: readonly SelfCheckEntry[];
  readonly checked_at: number;
}

export interface MapAdminOptions {
  /** Root label shown in the UI; never the absolute path. */
  readonly rootLabel?: string;
  readonly version?: string;
  /** Initial display density; the page may switch it at runtime. */
  readonly mode?: 'lite' | 'advanced';
}

/**
 * Narrow one validation check for the wire.
 *
 * The page renders these directly, so every field the report recorded is
 * forwarded rather than summarized away.
 */
function toValidationFailure(check: {
  id: string;
  name: string;
  metric?: string;
  expected?: string;
  details?: string;
}): ValidationFailure {
  return {
    id: check.id,
    name: check.name,
    metric: check.metric ?? null,
    expected: check.expected ?? null,
    details: check.details ?? null,
  };
}

function countEntities(base: {
  entities: {
    spawns?: unknown[];
    pois?: unknown[];
    objectives?: unknown[];
    resources?: unknown[];
    slots?: unknown[];
    hotspots?: unknown[];
    portals?: unknown[];
    platforms?: unknown[];
    pipes?: unknown[];
    lanes?: unknown[];
    jump_links?: unknown[];
    hazards?: unknown[];
  };
}): number {
  const e = base.entities;
  return (
    (e.spawns?.length ?? 0) +
    (e.pois?.length ?? 0) +
    (e.objectives?.length ?? 0) +
    (e.resources?.length ?? 0) +
    (e.slots?.length ?? 0) +
    (e.hotspots?.length ?? 0) +
    (e.portals?.length ?? 0) +
    (e.platforms?.length ?? 0) +
    (e.pipes?.length ?? 0) +
    (e.lanes?.length ?? 0) +
    (e.jump_links?.length ?? 0) +
    (e.hazards?.length ?? 0)
  );
}

/**
 * Host-side read model for the settings page.
 *
 * Everything here is derived from the existing store: no new persistence, no
 * mutation. Writes live in `admin-actions.ts` so the read path can be tested
 * without a writable fixture.
 */
export class MapAdmin {
  private readonly store: MapStore;
  private readonly rootLabel: string;
  private readonly version: string;
  private readonly initialMode: 'lite' | 'advanced';

  constructor(store: MapStore, options: MapAdminOptions = {}) {
    this.store = store;
    this.rootLabel = options.rootLabel ?? '.dsh/dsh-map/maps';
    this.version = options.version ?? '0.2.0';
    this.initialMode = options.mode ?? 'lite';
  }

  async overview(): Promise<MapAdminOverview> {
    const listed = await this.store.listWithStatus();
    const tokens = await this.tokenRollup();
    if (listed.degraded) {
      return {
        version: this.version,
        schema: 'dsh-map/base/1',
        root: this.rootLabel,
        mode: this.initialMode,
        maps: 0,
        entities: 0,
        dyn_actors: 0,
        log_events: 0,
        archived_days: 0,
        health: [
          {
            id: 'store',
            ok: false,
            detail: listed.error?.message ?? 'map store is degraded',
          },
        ],
        tokens: { records: tokens.records, mean: tokens.meanTokens, max: tokens.maxTokens },
      };
    }
    let entities = 0;
    let dynActors = 0;
    const dynErrors: string[] = [];
    let logEvents = 0;
    let logErrors = 0;
    const logFailures: string[] = [];
    let days = 0;
    for (const summary of listed.maps) {
      const loaded = await this.store.load(summary.id).catch(() => undefined);
      if (loaded !== undefined) entities += countEntities(loaded.base);
      const dyn = await probeDynState(this.store, summary.id);
      if (dyn.status === 'ok') dynActors += dyn.bundle.state.actors.length;
      else if (dyn.status === 'error') dynErrors.push(`${summary.id}: ${dyn.error}`);
      const log = await probeLogEvents(this.store, summary.id);
      if (log.status === 'error') logFailures.push(`${summary.id}: ${log.error}`);
      logEvents += log.events;
      logErrors += log.issues;
      const summaries = await listDaySummaries(this.store, summary.id).catch(() => []);
      days += summaries.length;
    }
    const rollup = await this.archivedMetrics();
    return {
      version: this.version,
      schema: 'dsh-map/base/1',
      root: this.rootLabel,
      mode: this.initialMode,
      maps: listed.maps.length,
      entities,
      dyn_actors: dynActors,
      log_events: logEvents,
      archived_days: Math.max(days, rollup.days),
      health: [
        { id: 'store', ok: true, detail: `${listed.maps.length} maps` },
        {
          id: 'dyn',
          ok: dynErrors.length === 0,
          detail:
            dynErrors.length === 0
              ? `${dynActors} actors`
              : `${dynErrors.length} map(s) unreadable: ${dynErrors[0]}`,
        },
        {
          id: 'log',
          // A log that threw while loading is a failure, not an event count.
          ok: logFailures.length === 0 && logErrors === 0,
          detail:
            logFailures.length > 0
              ? `${logFailures.length} map(s) unreadable: ${logFailures[0]}`
              : logErrors === 0
                ? `${logEvents} events`
                : `${logEvents} events, ${logErrors} issue(s)`,
        },
      ],
      tokens: { records: tokens.records, mean: tokens.meanTokens, max: tokens.maxTokens },
    };
  }

  async maps(): Promise<MapSummary[]> {
    const listed = await this.store.listWithStatus();
    return [...listed.maps];
  }

  async detail(mapId: string): Promise<MapDetailSummary> {
    const loaded = await this.store.load(mapId);
    const base = loaded.base;
    const dyn = await probeDynState(this.store, mapId);
    const log = await probeLogEvents(this.store, mapId);
    const days = await listDaySummaries(this.store, mapId).catch(() => []);
    // The deliverables own these two files: `mapforge finalize` writes them next
    // to the map and passes their paths into the same report. Omitting them made
    // B-12 report `preview=false` for a map that has a preview, so a healthy map
    // showed up as failing. Resolve them here instead of trusting the caller.
    const dir = this.store.dirFor(mapId);
    const report = await runValidationReport(loaded, {
      previewPath: join(dir, 'preview.png'),
      readmePath: join(dir, 'README.md'),
      ...(dyn.status === 'ok' ? { dyn: dyn.bundle } : {}),
      ...(dyn.status === 'error' ? { dynError: dyn.error } : {}),
      ...(log.bundle === undefined ? {} : { log: log.bundle }),
      ...(log.error === undefined ? {} : { logError: log.error }),
    });
    const conflicts = await listSqliteDynConflicts(this.store, mapId, 20).catch(() => []);
    const counts = {
      pass: report.checks.filter((check) => check.status === 'pass').length,
      fail: report.checks.filter((check) => check.status === 'fail').length,
      skipped: report.checks.filter((check) => check.status === 'skip').length,
      unmeasured: report.checks.filter((check) => check.status === 'unmeasured').length,
    };
    return {
      id: base.id,
      name: base.name,
      game: base.game,
      version: base.version,
      status: base.meta.status,
      size: [base.coord.size[0], base.coord.size[1]],
      hash: base.hash,
      freeze_hash: base.meta.freeze_hash ?? null,
      entities: countEntities(base),
      dyn: {
        status: dyn.status,
        present: dyn.status === 'ok',
        rev: dyn.status === 'ok' ? dyn.bundle.state.rev : 0,
        actors: dyn.status === 'ok' ? dyn.bundle.state.actors.length : 0,
        dyn_hash: dyn.status === 'ok' ? (dyn.bundle.state.dyn_hash ?? null) : null,
        error: dyn.status === 'error' ? dyn.error : null,
      },
      log: {
        status: log.status,
        // `present` means "readable content exists". A log that threw while being
        // listed has files but nothing readable, so it is not present; that is
        // why `status` and `present` are not derived from each other.
        present: log.status === 'ok' || (log.status === 'error' && log.bundle !== undefined),
        error: log.error ?? null,
        events: log.events,
        days: days.length,
      },
      validation: {
        ...counts,
        failures: report.checks
          .filter((check) => check.status === 'fail')
          .map((check) => check.id),
        failureDetails: report.checks
          .filter((check) => check.status === 'fail')
          .map(toValidationFailure),
        skippedDetails: report.checks
          .filter((check) => check.status === 'skip')
          .map(toValidationFailure),
        unmeasuredDetails: report.checks
          .filter((check) => check.status === 'unmeasured')
          .map(toValidationFailure),
      },
      conflicts,
      freeze_blockers: await this.store.freezeBlockers(mapId),
    };
  }

  async card(mapId: string, scope: 'brief' | 'full' = 'brief'): Promise<string> {
    const snapshot = await loadWorldSnapshot(this.store, mapId);
    return renderCard(snapshot.map, {
      scope,
      dyn: {
        rev: snapshot.dyn?.state.rev ?? 0,
        ...(snapshot.dyn?.state.dyn_hash === undefined
          ? {}
          : { dyn_hash: snapshot.dyn.state.dyn_hash }),
        facts: snapshot.facts,
      },
    });
  }

  /** Read-only preview: returns SVG text, never writes a file. */
  async preview(mapId: string, view?: string): Promise<MapPreview> {
    const { buildRenderFrame } = await import('../view/frame.ts');
    const { frameToSvg } = await import('../view/svg.ts');
    const { resolveViewId } = await import('../view/project.ts');
    const { RENDER_VIEW_IDS } = await import('../view/types.ts');
    const snapshot = await loadWorldSnapshot(this.store, mapId);
    const requested =
      view !== undefined && (RENDER_VIEW_IDS as readonly string[]).includes(view)
        ? (view as (typeof RENDER_VIEW_IDS)[number])
        : undefined;
    const frame = buildRenderFrame(snapshot.map, {
      view: requested ?? resolveViewId(snapshot.base),
      dyn: snapshot.facts,
      scale: 8,
      padding: 8,
      // The settings page shows view/size/primitives in its caption and map facts in the
      // detail panel; an in-SVG HUD would duplicate them, and on small maps (e.g. 14×18 at
      // scale 8 = 128px wide) its 14px legend overflows and covers the top row of labels.
      hud: false,
    });
    return {
      map_id: mapId,
      view: frame.view.id,
      width: frame.width,
      height: frame.height,
      primitives: frame.primitives.length,
      svg: frameToSvg(frame),
    };
  }

  async conflicts(mapId: string, limit = 50): Promise<DynConflictRecord[]> {
    return listSqliteDynConflicts(this.store, mapId, limit).catch(() => []);
  }

  /**
   * Rollback candidates: the current version, then every stored snapshot.
   *
   * A version with no stored copy cannot be restored, so the snapshot directory — not `meta.json`'s hash
   * history — is the only honest source. Current version first, newest snapshot next.
   */
  async rollbackTargets(mapId: string): Promise<RollbackTarget[]> {
    const loaded = await this.store.load(mapId);
    const base = loaded.base;
    const current: RollbackTarget = {
      version: base.version,
      hash: base.hash,
      freeze_hash: base.meta.freeze_hash ?? null,
      status: base.meta.status,
      updated_at: base.meta.completed_at ?? null,
      note: 'current version',
    };
    const snapshots = await this.store.versionSnapshots(mapId);
    const targets: RollbackTarget[] = [current];
    for (const snapshot of snapshots) {
      // `versionSnapshots` already sorts and caps; re-checking keeps this list honest if that changes.
      if (snapshot.hash === base.hash) continue;
      targets.push({
        version: snapshot.version,
        hash: snapshot.hash,
        freeze_hash: snapshot.freeze_hash,
        status: snapshot.status,
        updated_at: snapshot.saved_at,
        note: 'snapshot',
      });
    }
    return targets.slice(0, 10);
  }

  async archivedMetrics(): Promise<ReturnType<typeof summariseMetrics>> {
    const listed = await this.store.listWithStatus();
    const all = [];
    for (const summary of listed.maps) {
      const days = await listDaySummaries(this.store, summary.id).catch(() => []);
      all.push(...days);
    }
    return summariseMetrics(all);
  }

  /**
   * Token estimate rollup across every map.
   *
   * Records only: a store with no records reports zero, and a store that cannot
   * be read reports zero. Neither changes what any tool returns — the design
   * document is explicit that token and cache numbers are observations.
   */
  private async tokenRollup(): Promise<ReturnType<typeof summarizeTokens>> {
    const records: TokenRecord[] = [];
    const listed = await this.store.listWithStatus().catch(() => undefined);
    if (listed === undefined || listed.degraded) return summarizeTokens(records);
    for (const summary of listed.maps) {
      records.push(...(await this.readTokenRecords(summary.id)));
    }
    return summarizeTokens(records);
  }

  /** Read one map's token records; a missing log is an empty list, not an error. */
  private async readTokenRecords(mapId: string): Promise<TokenRecord[]> {
    // Absolute path: a bare `<id>/log/tokens.jsonl` resolved against process.cwd(),
    // which is the profile directory under a real DSH, so the rollup always read 0.
    const payload = await this.store.safeFs
      .tryReadFile({
        path: join(this.store.dirFor(mapId), 'log', 'tokens.jsonl'),
        mode: 'read',
        purpose: 'map',
      })
      .catch(() => undefined);
    if (payload === undefined) return [];
    const records: TokenRecord[] = [];
    for (const line of payload.toString('utf8').split('\n')) {
      if (line.trim().length === 0) continue;
      try {
        records.push(JSON.parse(line) as TokenRecord);
      } catch {
        // A torn last line is expected on a crash; skip it rather than fail.
      }
    }
    return records;
  }

  /** Self-check: store + hash + nav budget, bounded to what runs in <1s. */
  async selfcheck(): Promise<SelfCheckReport> {
    const entries: SelfCheckEntry[] = [];
    const listed = await this.store.listWithStatus();
    entries.push(
      listed.degraded
        ? { id: 'store', status: 'fail', detail: listed.error?.message ?? 'degraded' }
        : { id: 'store', status: 'pass', detail: `${listed.maps.length} maps listed` },
    );
    if (!listed.degraded && listed.maps.length > 0) {
      const first = listed.maps[0]!;
      try {
        const report = await this.store.verify(first.id);
        entries.push(
          report.ok
            ? { id: 'hash', status: 'pass', detail: `${first.id} files match` }
            : {
                id: 'hash',
                status: 'fail',
                detail: `${first.id}: ${report.issues[0]?.code ?? 'mismatch'}`,
              },
        );
      } catch (error) {
        entries.push({
          id: 'hash',
          status: 'warn',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    try {
      const bench = runNavBench({ size: 96, routes: 1, hpaBudgetMs: 10_000, seed: 1 });
      const hpa = bench.find((result) => result.name === 'hpa');
      entries.push({
        id: 'nav',
        status: hpa !== undefined && hpa.ok ? 'pass' : 'warn',
        scope: 'smoke',
        detail:
          hpa === undefined
            ? 'no result'
            : `hpa p95 ${hpa.p95.toFixed(1)}ms on 96² (smoke); G2 1024² p95<=20ms not measured (npm run bench:nav)`,
      });
    } catch (error) {
      entries.push({
        id: 'nav',
        status: 'warn',
        scope: 'smoke',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return {
      ok: entries.every((entry) => entry.status !== 'fail'),
      scope: 'smoke',
      entries,
      checked_at: Date.now() / 1000,
    };
  }
}
