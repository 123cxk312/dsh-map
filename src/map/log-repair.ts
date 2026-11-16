import { join } from 'node:path';
import { LogError, validateLogEvent, type LogEvent } from './log.ts';
import {
  encodeSegment,
  listLogSegments,
  loadLogEvents,
  logCompressionCodec,
  logDir,
  logPartsDir,
  type LogSegment,
} from './log-store.ts';
import type { MapStore } from './store.ts';

/**
 * One event kind a repair can fix.
 *
 * - `duplicate-seq` — the same `seq` appears twice. Caused by a crash between writing
 *   a rotated part and truncating the active file, or by copying a log directory.
 * - `gap` — a `seq` is missing. Reported, never invented: a gap may be legitimate
 *   (a part was pruned) and fabricating an event would be worse than the gap.
 * - `overlap` — two segments contain the same `seq` with different payloads. Kept
 *   first-by-seq, reported because one of the two is wrong and only a human can say
 *   which.
 */
export type RepairIssueKind = 'duplicate-seq' | 'gap' | 'overlap';

export interface RepairIssue {
  readonly kind: RepairIssueKind;
  readonly seq: number;
  readonly detail: string;
}

export interface LogRepairReport {
  readonly map_id: string;
  readonly dry_run: boolean;
  /** Issues found. In dry-run mode these are what *would* be fixed. */
  readonly issues: readonly RepairIssue[];
  /** Segments rewritten. */
  readonly rewritten: readonly string[];
  /** Segments deleted after their events were merged into another. */
  readonly removed: readonly string[];
  /** Events before and after, so a caller can see what was dropped. */
  readonly events_before: number;
  readonly events_after: number;
}

export interface LogRepairOptions {
  /** Default true: report what would change without touching anything. */
  readonly dryRun?: boolean;
}

/**
 * Detect and fix duplicate sequence numbers in a map's log.
 *
 * The log is append-only by design, so this is the one operation that rewrites it —
 * and it only ever *removes* duplicate events, never edits or invents one. That
 * constraint is what makes automatic repair safe: the surviving file is a subset of
 * the original, ordered by `seq`.
 *
 * Why it is needed: `rotate` writes a part and then truncates the active file. A crash
 * between the two leaves both copies, and the next rotation appends them again, so the
 * log reports `seq 12 duplicate`. `loadLogEvents` then refuses the whole log, which
 * makes every later append fail — a transient crash becomes a permanent outage.
 *
 * @param store - owning store.
 * @param mapId - map id.
 * @param options - `dryRun` defaults to true.
 * @returns what was found and, unless this was a dry run, what was written.
 */
export async function repairLog(
  store: MapStore,
  mapId: string,
  options: LogRepairOptions = {},
): Promise<LogRepairReport> {
  const dryRun = options.dryRun !== false;
  const segments = await listLogSegments(store, mapId);

  // Read every segment on its own: a duplicate is a property of the whole log, but a
  // segment that cannot be parsed must not hide the rest.
  const perSegment: Array<{ segment: LogSegment; events: LogEvent[] }> = [];
  const issues: RepairIssue[] = [];
  for (const segment of segments) {
    let events: LogEvent[];
    try {
      const bundle = await loadLogEvents(store, mapId, { segment: segment.rel });
      events = [...bundle.events];
    } catch (error) {
      issues.push({
        kind: 'overlap',
        seq: -1,
        detail: `${segment.rel} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    perSegment.push({ segment, events });
  }

  // Global view: first occurrence of a seq wins, later ones are duplicates.
  const seen = new Map<number, LogEvent>();
  let eventsBefore = 0;
  for (const { events } of perSegment) {
    for (const event of events) {
      eventsBefore += 1;
      const previous = seen.get(event.seq);
      if (previous === undefined) {
        seen.set(event.seq, event);
        continue;
      }
      const identical = JSON.stringify(previous) === JSON.stringify(event);
      issues.push({
        kind: identical ? 'duplicate-seq' : 'overlap',
        seq: event.seq,
        detail: identical
          ? `seq ${event.seq} appears more than once`
          : `seq ${event.seq} has different payloads (${previous.type} vs ${event.type})`,
      });
    }
  }

  // Gaps are reported, never filled.
  const seqs = [...seen.keys()].sort((a, b) => a - b);
  for (let i = 1; i < seqs.length; i++) {
    const previous = seqs[i - 1]!;
    const current = seqs[i]!;
    if (current === previous + 1) continue;
    issues.push({
      kind: 'gap',
      seq: previous + 1,
      detail: `seq ${String(previous + 1)}..${String(current - 1)} missing`,
    });
  }

  const eventsAfter = seen.size;
  if (dryRun || issues.length === 0) {
    return {
      map_id: mapId,
      dry_run: dryRun,
      issues,
      rewritten: [],
      removed: [],
      events_before: eventsBefore,
      events_after: eventsAfter,
    };
  }

  // Keep the duplicates only if they were identical; a genuine overlap is a conflict
  // a human has to resolve, so repair stops before touching it.
  if (issues.some((issue) => issue.kind === 'overlap')) {
    throw new LogError(
      'LOG_INVALID',
      'log',
      'repair stopped: overlapping seqs with different payloads need a human decision',
    );
  }

  const merged = seqs.map((seq) => seen.get(seq)!);
  const text = merged.map((event) => `${JSON.stringify(event)}\n`).join('');
  const partsDir = logPartsDir(store, mapId);
  await store.safeFs.mkdir({ path: partsDir, mode: 'write', purpose: 'map' });

  // Write the whole repaired history as one part, verify it, then remove the old
  // segments. The order matters: a failure before the removal leaves the original
  // intact, and the duplicates are the lesser problem.
  const codec = logCompressionCodec();
  const extension = codec === 'zstd' ? '.zst' : '.gz';
  const name = `part-000001.jsonl${extension}`;
  const rewrittenPath = join(partsDir, name);
  const raw = Buffer.from(text, 'utf8');
  const payload = encodeSegment(raw, codec);
  await store.safeFs.writeFileAtomic({ path: rewrittenPath, mode: 'write', purpose: 'map' }, payload);

  const verify = await loadLogEvents(store, mapId, { segment: `parts/${name}` });
  const expectedSeqs = merged.map((event) => event.seq);
  const actualSeqs = verify.events.map((event) => event.seq);
  if (expectedSeqs.length !== actualSeqs.length || expectedSeqs.some((seq, i) => seq !== actualSeqs[i])) {
    throw new LogError('LOG_INVALID', `log/parts/${name}`, 'repaired log failed verification');
  }

  const removed: string[] = [];
  for (const { segment } of perSegment) {
    if (segment.rel === `parts/${name}`) continue;
    await store.safeFs.remove({ path: segment.path, mode: 'write', purpose: 'map' });
    removed.push(segment.rel);
  }

  return {
    map_id: mapId,
    dry_run: false,
    issues,
    rewritten: [`parts/${name}`],
    removed: removed.sort(),
    events_before: eventsBefore,
    events_after: eventsAfter,
  };
}

/** Validate one parsed line, for callers that read a log by hand. */
export { validateLogEvent };
