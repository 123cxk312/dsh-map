import { join } from 'node:path';
import { listLogSegments, logDir, logPartsDir, logPath } from './log-store.ts';
import type { LogEvent } from './log.ts';
import { loadLogEvents } from './log-store.ts';
import { archiveLogDays } from './log-archive.ts';
import type { MapStore } from './store.ts';

export interface LogRetentionOptions {
  /** Delete segments whose newest event is older than this. Default 30 days. */
  readonly keepDays?: number;
  /** Delete oldest segments while total bytes exceed this. Default 5 GiB. */
  readonly maxBytes?: number;
  /** Keep at least this many segments even if they exceed the limits. Default 1. */
  readonly minSegments?: number;
  readonly now?: number;
}

export interface LogRetentionReport {
  readonly map_id: string;
  readonly before_bytes: number;
  readonly after_bytes: number;
  readonly removed: readonly string[];
  readonly kept: number;
  /** Rotated parts still on disk. */
  readonly kept_parts: number;
  /** Archived day files still on disk; retention never deletes these. */
  readonly kept_days: number;
  readonly days: number;
  readonly max_bytes: number;
}

export interface LogPrivacyIssue {
  readonly path: string;
  readonly kind: 'screenshot' | 'user_text' | 'secret';
  readonly detail: string;
}

const IMAGE_PAYLOAD = /\.(png|jpe?g|webp|bmp|gif)$/i;
const SECRET_KEY = /(password|passwd|secret|token|api[_-]?key|authorization|cookie)/i;
const SECRET_VALUE = /(bearer\s+[a-z0-9._-]{16,}|sk-[a-z0-9]{16,})/i;
const SCREENSHOT_KEY = /(screenshot|frame_png|image_path|screenshot_path|capture_path)/i;
/** Hash fields legitimately contain `sha256:` values and are not secrets. */
const HASH_KEY = /(^|_)(hash|hashes|sha256|checksum)$/i;

/** Scan log events for screenshots, user-facing text and secrets. */
export function scanLogPrivacy(events: readonly LogEvent[]): LogPrivacyIssue[] {
  const issues: LogPrivacyIssue[] = [];
  for (const [index, event] of events.entries()) {
    const label = `events[${index}] seq=${event.seq}`;
    const payload = event.payload ?? {};
    for (const [key, value] of Object.entries(payload)) {
      if (SCREENSHOT_KEY.test(key) || (typeof value === 'string' && IMAGE_PAYLOAD.test(value))) {
        issues.push({ path: label, kind: 'screenshot', detail: `payload.${key}` });
      }
      if (SECRET_KEY.test(key)) {
        issues.push({ path: label, kind: 'secret', detail: `payload.${key}` });
      }
      if (typeof value === 'string' && !HASH_KEY.test(key) && SECRET_VALUE.test(value)) {
        issues.push({ path: label, kind: 'secret', detail: `payload.${key} matches secret pattern` });
      }
    }
    // User-facing dialog text should live in screenshots, not LOG payloads.
    for (const key of ['text', 'dialog', 'message', 'utterance']) {
      const value = payload[key];
      if (typeof value === 'string' && value.length > 160) {
        issues.push({ path: label, kind: 'user_text', detail: `payload.${key} is long free text` });
      }
    }
  }
  return issues;
}

interface SegmentInfo {
  readonly rel: string;
  readonly path: string;
  /**
   * What this segment is. Only `part` is prunable: `active` is the live file and
   * `day` is archived history, which retention must never delete.
   */
  readonly kind: 'part' | 'active' | 'day';
  readonly bytes: number;
  readonly newest: number | null;
  readonly events: number;
}

async function segmentInfo(store: MapStore, mapId: string): Promise<SegmentInfo[]> {
  const segments = await listLogSegments(store, mapId);
  const infos: SegmentInfo[] = [];
  for (const segment of segments) {
    const stats = await store.safeFs.stat({ path: segment.path, mode: 'stat', purpose: 'map' });
    let newest: number | null = null;
    let events = 0;
    if (segment.kind === 'active') {
      const bundle = await loadLogEvents(store, mapId);
      events = bundle.events.length;
      newest = bundle.events.length === 0 ? null : bundle.events[bundle.events.length - 1]!.t;
    } else {
      // Read only this part to bound timestamping; rotate/compress keep part
      // sizes independent of total history.
      const bundle = await loadLogEvents(store, mapId, { segment: segment.rel });
      events = bundle.events.length;
      newest = bundle.events.length === 0 ? null : bundle.events[bundle.events.length - 1]!.t;
    }
    infos.push({
      rel: segment.rel,
      path: segment.path,
      kind: segment.kind,
      bytes: stats.size,
      newest,
      events,
    });
  }
  return infos;
}

/**
 * The segments retention may delete.
 *
 * Only rotated parts are prunable. The old test was `rel !== 'events.jsonl'`, which
 * let `days/<date>.jsonl` through: day archives are the *result* of retention, and
 * pruning them on the next run would delete the history retention exists to keep.
 * Filtering by kind says what is meant instead of enumerating what is not.
 */
function partsOnly(infos: readonly SegmentInfo[]): SegmentInfo[] {
  return infos.filter((info) => info.kind === 'part');
}

/**
 * Apply retention: drop whole parts older than `keepDays`, then drop the
 * oldest parts until the remaining total fits `maxBytes`. The active
 * `events.jsonl` is never deleted; callers rotate first.
 *
 * Days that are older than the retention window are archived (day file +
 * summary) before their parts are removed, so history stays queryable and the
 * metrics roll-up keeps working after pruning.
 */
export async function applyLogRetention(
  store: MapStore,
  mapId: string,
  options: LogRetentionOptions = {},
): Promise<LogRetentionReport> {
  const keepDays = options.keepDays ?? 30;
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024 * 1024;
  const minSegments = options.minSegments ?? 1;
  const now = options.now ?? Date.now() / 1000;

  // Archive first: anything that will be pruned must have a summary. A failure here
  // must abort the run: pruning parts without their day archive destroys history
  // permanently, and the old `.catch(() => undefined)` turned exactly that into a
  // silent success.
  try {
    await archiveLogDays(store, mapId, {
      keepDays,
      keepParts: 1,
      now,
    });
  } catch (error) {
    throw new Error(
      `log retention aborted: archiving day files failed (${
        error instanceof Error ? error.message : String(error)
      }); nothing was deleted`,
    );
  }

  const infos = await segmentInfo(store, mapId);
  const before = infos.reduce((sum, info) => sum + info.bytes, 0);
  const parts = partsOnly(infos);
  const removed: string[] = [];

  const cutoff = now - keepDays * 24 * 60 * 60;
  const surviving: SegmentInfo[] = [];
  // `minSegments` protects parts from age-based pruning as well; an explicit 0
  // means the caller accepts an empty parts directory.
  const floor = Math.max(0, minSegments);
  for (const part of parts) {
    const remaining = parts.length - removed.length;
    if (part.newest !== null && part.newest < cutoff && remaining > floor) {
      removed.push(part.rel);
      continue;
    }
    surviving.push(part);
  }

  let total = surviving.reduce((sum, info) => sum + info.bytes, 0);
  while (surviving.length > floor && total > maxBytes) {
    const oldest = surviving.shift();
    if (oldest === undefined) break;
    removed.push(oldest.rel);
    total -= oldest.bytes;
  }

  for (const rel of removed) {
    // Belt and braces: even if the filter above is changed, never delete anything
    // outside `parts/`. The archive directory is not a retention target.
    if (!rel.startsWith('parts/')) {
      throw new Error(`log retention refused to delete ${rel}: only parts/ is prunable`);
    }
    const path = join(logDir(store, mapId), ...rel.split('/'));
    await store.safeFs.remove({ path, mode: 'write', purpose: 'map' });
  }
  const keptParts = surviving.length;
  const keptDays = infos.filter((info) => info.kind === 'day').length;
  const keptActive = infos.filter((info) => info.kind === 'active').length;
  return {
    map_id: mapId,
    before_bytes: before,
    after_bytes: before - removed.reduce((sum, rel) => {
      const info = infos.find((item) => item.rel === rel);
      return sum + (info?.bytes ?? 0);
    }, 0),
    removed,
    kept: keptParts + keptDays + keptActive,
    kept_parts: keptParts,
    kept_days: keptDays,
    days: keepDays,
    max_bytes: maxBytes,
  };
}

/** Split events into UTC day buckets, for day-based archive naming. */
export function dailyLogBuckets(events: readonly LogEvent[]): Map<string, LogEvent[]> {
  const buckets = new Map<string, LogEvent[]>();
  for (const event of events) {
    const day = new Date(event.t * 1000).toISOString().slice(0, 10);
    const list = buckets.get(day) ?? [];
    list.push(event);
    buckets.set(day, list);
  }
  return buckets;
}

/** Stable path used by future day archives: log/days/<YYYY-MM-DD>.jsonl. */
export function dailyLogPath(store: MapStore, mapId: string, day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(`invalid log day: ${day}`);
  }
  return join(logDir(store, mapId), 'days', `${day}.jsonl`);
}

export { logDir, logPath, logPartsDir };
