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

/** The `map_id` a call answered about, when it named one. */
function answerMap(answer: unknown, args: unknown): string | undefined {
  const fromAnswer = readMapId(answer);
  if (fromAnswer !== undefined) return fromAnswer;
  return readMapId(args);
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

      // Accounting is observation-only: the append is awaited so the settings
      // page reflects this call immediately, but its failure is logged and never
      // changes or fails the answer.
      try {
        const meta = answerMeta(answer);
        const mapId = answerMap(answer, args);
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
          const outcome = await appendTokenRecord(store, mapId, record);
          if (!outcome.ok) {
            console.warn(`[dsh-map] token record skipped: ${outcome.reason}`);
          }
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
