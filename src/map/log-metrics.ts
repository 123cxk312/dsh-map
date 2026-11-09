import { LOG_EVENT_TYPES, type LogBundle } from './log.ts';

export interface LogMetrics {
  readonly map_id: string;
  readonly present: boolean;
  readonly events: number;
  readonly issues: number;
  readonly first_seq: number | null;
  readonly last_seq: number | null;
  readonly first_t: number | null;
  readonly last_t: number | null;
  readonly by_type: Readonly<Record<string, number>>;
  readonly dyn_write: number;
  readonly dyn_expire: number;
  readonly conflicts: number;
  readonly errors: number;
  readonly degraded: number;
  readonly route_requests: number;
  readonly route_results: number;
}

/** Read-only aggregation over a loaded log bundle. */
export function computeLogMetrics(log: LogBundle): LogMetrics {
  const byType: Record<string, number> = {};
  for (const type of LOG_EVENT_TYPES) byType[type] = 0;
  for (const event of log.events) {
    byType[event.type] = (byType[event.type] ?? 0) + 1;
  }
  const first = log.events[0];
  const last = log.events[log.events.length - 1];
  return {
    map_id: log.map_id,
    present: log.present,
    events: log.events.length,
    issues: log.issues.length,
    first_seq: first?.seq ?? null,
    last_seq: last?.seq ?? null,
    first_t: first?.t ?? null,
    last_t: last?.t ?? null,
    by_type: byType,
    dyn_write: byType.dyn_write ?? 0,
    dyn_expire: byType.dyn_expire ?? 0,
    conflicts: byType.conflict ?? 0,
    errors: byType.error ?? 0,
    degraded: byType.degrade ?? 0,
    route_requests: byType.route_request ?? 0,
    route_results: byType.route_result ?? 0,
  };
}
