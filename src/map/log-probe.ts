import type { LogBundle } from './log.ts';
import { loadLogEvents } from './log-store.ts';
import type { MapStore } from './store.ts';

/**
 * What a map's LOG actually is, without turning an error into absence.
 *
 * `loadLogEvents` throws when a segment cannot be read or a day summary is
 * malformed; `.catch(() => undefined)` at the call site made that look identical
 * to "this map has no log yet". The settings page then reported the healthiest
 * possible state for the least healthy case.
 */
export interface LogProbe {
  readonly status: 'missing' | 'ok' | 'error';
  readonly events: number;
  readonly issues: number;
  /** First problem, when `status` is `error`. */
  readonly error?: string;
  /** The full bundle when it loaded; absent on error. */
  readonly bundle?: LogBundle;
}

/**
 * Probe one map's LOG.
 *
 * A bundle with issues is an `error`: files exist, so "no log" is wrong, and the
 * parsed events cannot be trusted as the whole record.
 *
 * @param store - owning store.
 * @param mapId - map id.
 * @returns `missing`, `ok`, or `error` with the message.
 */
export async function probeLogEvents(store: MapStore, mapId: string): Promise<LogProbe> {
  let bundle: LogBundle;
  try {
    bundle = await loadLogEvents(store, mapId);
  } catch (error) {
    return {
      status: 'error',
      events: 0,
      issues: 1,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (bundle.status === 'missing') {
    return { status: 'missing', events: 0, issues: 0 };
  }
  return {
    status: bundle.status,
    events: bundle.events.length,
    issues: bundle.issues.length,
    ...(bundle.error === undefined ? {} : { error: bundle.error }),
    bundle,
  };
}