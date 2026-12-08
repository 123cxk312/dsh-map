/**
 * Wrap a tool definition with token accounting.
 *
 * The design document calls token and cache numbers **observations**: they are
 * recorded so a release can be compared with the next one, and they must never
 * change the answer or fail a call. This wrapper therefore:
 *
 * - measures the answer text and wall time,
 * - appends one record through `SafeFs`,
 * - and swallows every accounting failure.
 *
 * It is a decorator rather than edits inside each op so no branch can forget it,
 * and so a future op inherits it automatically.
 */

import type { MapStore } from '../map/store.ts';
import type { ToolDefinition, ToolExec } from './definitions.ts';
import { appendTokenRecord, tokenRecord, type TokenSurface } from '../map/token-observer.ts';

/** The stable text of one tool answer, or `''` when there is none. */
function answerText(answer: unknown): string {
  if (typeof answer === 'string') return answer;
  if (typeof answer !== 'object' || answer === null) return '';
  const text = (answer as { text?: unknown }).text;
  return typeof text === 'string' ? text : '';
}

/**
 * Only the answer names the map. Falling back to the caller's `args.map_id`
 * recorded a token line under whatever the caller typed — a typo created
 * `typo/log/tokens.jsonl`, and `list` then reported the store as degraded
 * forever.
 */
function answerMap(answer: unknown): string | undefined {
  return readMapId(answer);
}

function readMapId(source: unknown): string | undefined {
  if (typeof source !== 'object' || source === null) return undefined;
  const record = source as { map_id?: unknown; mapId?: unknown; meta?: unknown };
  for (const candidate of [record.map_id, record.mapId]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return readMapId(record.meta);
}

/** Best-effort read of the operation and cache state from the answer meta. */
function answerMeta(answer: unknown): { op?: string; cache?: 'hit' | 'miss'; algorithm?: string } {
  if (typeof answer !== 'object' || answer === null) return {};
  const meta = (answer as { meta?: unknown }).meta;
  if (typeof meta !== 'object' || meta === null) return {};
  const record = meta as { op?: unknown; cache?: unknown; algorithm?: unknown };
  return {
    ...(typeof record.op === 'string' ? { op: record.op } : {}),
    ...(record.cache === 'hit' || record.cache === 'miss' ? { cache: record.cache } : {}),
    ...(typeof record.algorithm === 'string' ? { algorithm: record.algorithm } : {}),
  };
}

/**
 * Append tasks still in flight. Accounting is fire-and-forget so a slow or read-only store cannot delay an
 * answer; this set exists so tests and a graceful shutdown can wait for the records to land.
 */
const pending = new Set<Promise<void>>();

/**
 * Wait for every token record currently being written.
 *
 * Accounting is observation-only: losing a record on a crash is acceptable, but a caller that needs the file to
 * be complete (tests, shutdown) must have a way to wait.
 */
export async function flushTokenAccounting(): Promise<void> {
  await Promise.allSettled([...pending]);
}

/**
 * Decorate one tool definition with accounting.
 *
 * @param definition - the tool as it is registered.
 * @param store - owning store; its `SafeFs` receives the records.
 * @param surface - label for `map` or `nav`.
 * @returns a definition with the same contract and no behavioural change.
 */
export function withTokenAccounting(
  definition: ToolDefinition,
  store: MapStore,
  surface: TokenSurface,
): ToolDefinition {
  return {
    ...definition,
    async execute(args: unknown, exec: ToolExec): Promise<unknown> {
      const started = performance.now();
      const answer = await definition.execute(args, exec);
      const elapsed = performance.now() - started;

      // Accounting is observation-only and must not gate the answer: the append is fire-and-forget, so a slow
      // disk, a read-only mount or a failing SafeFs can only lose a record, never delay or fail this call. The
      // pending set keeps the promise alive long enough to be awaited by `flushTokenAccounting`.
      try {
        const meta = answerMeta(answer);
        const mapId = answerMap(answer);
        const record = tokenRecord({
          surface,
          op: meta.op ?? readOp(args) ?? 'unknown',
          text: answerText(answer),
          ms: Math.round(elapsed * 100) / 100,
          ...(mapId === undefined ? {} : { map: mapId }),
          ...(meta.cache === undefined ? {} : { cache: meta.cache }),
          ...(meta.algorithm === undefined ? {} : { algorithm: meta.algorithm }),
        });
        if (mapId !== undefined) {
          let task: Promise<void>;
          task = appendTokenRecord(store, mapId, record)
            .then((outcome) => {
              if (!outcome.ok) {
                console.warn(`[dsh-map] token record skipped: ${outcome.reason}`);
              }
            })
            .catch((error: unknown) => {
              console.warn(
                `[dsh-map] token accounting failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            })
            .finally(() => {
              pending.delete(task);
            });
          pending.add(task);
        }
      } catch (error) {
        console.warn(
          `[dsh-map] token accounting failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      return answer;
    },
  };
}

/** The requested operation, used when the answer meta does not name one. */
function readOp(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const op = (args as { op?: unknown }).op;
  return typeof op === 'string' ? op : undefined;
}
