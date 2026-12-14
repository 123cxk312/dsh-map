/**
 * Token accounting for `map` / `nav` answers.
 *
 * The design document is explicit about this being a *recorder*, not a gate:
 *
 * > Map Card/Route/Delta 的 token **只记录**，不作为门禁。
 * > cache hit **只记录**，不作为门禁。
 *
 * DSH does not hand plugin tools the real model usage, so what these numbers
 * can honestly be is a stable estimate of the answer text a caller receives.
 * The estimator is deliberately dumb and documented as such; turning it into a
 * budget check would require a real tokenizer, and this plugin has no business
 * pretending to have one.
 *
 * Records append to `maps/<id>/log/tokens.jsonl` through the same `SafeFs` as
 * everything else, so they inherit the store's containment and audit rules.
 */

import { join } from 'node:path';
import type { SafeFs } from '../security/safe-fs.ts';
import { isPackageStore } from '../security/config.ts';
import { enqueueAppend } from './append-queue.ts';

/** What produced the answer. */
export type TokenSurface = 'map' | 'nav';

/** One recorded answer. */
export interface TokenRecord {
  /** Seconds since the epoch, matching every other timestamp in the store. */
  readonly at: number;
  readonly surface: TokenSurface;
  /** Tool operation (`status`, `card`, `route`, …). */
  readonly op: string;
  /** Map the answer is about, when the call named one. */
  readonly map?: string;
  /** `hit` when a cache answered, `miss` when the planner ran, `none` if N/A. */
  readonly cache?: 'hit' | 'miss';
  readonly algorithm?: string;
  /** Answer text length in characters. */
  readonly chars: number;
  /** Estimated tokens for that text. */
  readonly tokens: number;
  /** Wall time the Host spent producing the answer. */
  readonly ms: number;
}

/**
 * Characters per token for English-heavy prose.
 *
 * A well-known rough ratio, not a tokenizer: it is stable enough to compare one
 * release against the next and too coarse to promise an exact count. The record
 * pairs it with `chars` so a later reader can re-score with a real tokenizer.
 */
const CHARS_PER_TOKEN = 4;

/**
 * Estimate tokens for one answer.
 *
 * CJK text is denser per character than English, so a mixed answer is estimated
 * by counting CJK characters as one token each and the rest by the character
 * ratio. This stays monotonic (longer answers never score lower) and needs no
 * dependency.
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (
      (code >= 0x3040 && code <= 0x30ff) || // kana
      (code >= 0x3400 && code <= 0x4dbf) || // CJK ext A
      (code >= 0x4e00 && code <= 0x9fff) || // CJK unified
      (code >= 0xf900 && code <= 0xfaff) // CJK compatibility
    ) {
      cjk += 1;
    }
  }
  const rest = Math.max(0, text.length - cjk);
  return cjk + Math.ceil(rest / CHARS_PER_TOKEN);
}

/** Build the record for one answer. */
export function tokenRecord(input: {
  readonly surface: TokenSurface;
  readonly op: string;
  readonly text: string;
  readonly ms: number;
  readonly map?: string;
  readonly cache?: 'hit' | 'miss';
  readonly algorithm?: string;
  readonly now?: number;
}): TokenRecord {
  return {
    at: input.now ?? Date.now() / 1000,
    surface: input.surface,
    op: input.op,
    ...(input.map === undefined ? {} : { map: input.map }),
    ...(input.cache === undefined ? {} : { cache: input.cache }),
    ...(input.algorithm === undefined ? {} : { algorithm: input.algorithm }),
    chars: input.text.length,
    tokens: estimateTokens(input.text),
    ms: input.ms,
  };
}

/** The log path for one map, relative to the store root. */
export function tokenLogPath(mapId: string): string {
  return `${mapId}/log/tokens.jsonl`;
}

/**
 * Append one record.
 *
 * Best-effort by design: a store that cannot write the record must not fail the
 * tool call that produced a perfectly good answer. The caller decides how loud
 * a failure is; this returns the error instead of swallowing it.
 *
 * @param store - owning store; the path is absolute because `SafeFs` resolves
 *   requests against its configured roots.
 * @param mapId - map the answer was about.
 * @param record - the observation.
 */
export async function appendTokenRecord(
  store: { safeFs: SafeFs; dirFor(mapId: string): string; root: string },
  mapId: string,
  record: TokenRecord,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    // An installed package is read-only: writing <map>/log/tokens.jsonl there would
    // mutate files the package manager owns, the same reason audit moved outside.
    if (isPackageStore(store.root)) {
      return { ok: false, reason: 'package store is read-only' };
    }
    // Resolving the path can itself fail (an invalid map id), and the caller
    // treats any failure as "record skipped", so it stays inside the guard.
    const dir = join(store.dirFor(mapId), 'log');
    // Serialized per map: concurrent tool calls must not interleave two JSON
    // lines into one torn record. The queue is in-process; the store's
    // single-writer rule still excludes a second process on the same root.
    return await enqueueAppend(`token:${dir}`, async () => {
      // Refuse an unknown map before creating anything: a mistyped id used to
      // leave `<typo>/log/tokens.jsonl` behind, which made `list` degraded forever.
      const exists = await store.safeFs.exists({
        path: store.dirFor(mapId),
        mode: 'stat',
        purpose: 'map',
      });
      if (!exists) return { ok: false, reason: `unknown map ${mapId}` } as const;
      // The store's policy confines writes to its own subtree, so the directory
      // has to exist — same sequence the LOG writer uses.
      await store.safeFs.mkdir({ path: dir, mode: 'write', purpose: 'map' });
      await store.safeFs.appendFile(
        { path: join(dir, 'tokens.jsonl'), mode: 'write', purpose: 'map' },
        `${JSON.stringify(record)}\n`,
      );
      return { ok: true } as const;
    });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Summarize records for one map.
 *
 * The settings page shows this, so it stays a plain aggregate with no hidden
 * policy: totals by surface, the mean estimate, and the largest answer.
 */
export interface TokenSummary {
  readonly records: number;
  readonly tokens: number;
  readonly chars: number;
  readonly meanTokens: number;
  readonly maxTokens: number;
  readonly bySurface: Readonly<Record<TokenSurface, number>>;
  readonly cacheHits: number;
  readonly cacheMisses: number;
}

export function summarizeTokens(records: readonly TokenRecord[]): TokenSummary {
  let tokens = 0;
  let chars = 0;
  let maxTokens = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  const bySurface: Record<TokenSurface, number> = { map: 0, nav: 0 };
  for (const record of records) {
    tokens += record.tokens;
    chars += record.chars;
    if (record.tokens > maxTokens) maxTokens = record.tokens;
    bySurface[record.surface] += 1;
    if (record.cache === 'hit') cacheHits += 1;
    else if (record.cache === 'miss') cacheMisses += 1;
  }
  return {
    records: records.length,
    tokens,
    chars,
    meanTokens: records.length === 0 ? 0 : Math.round(tokens / records.length),
    maxTokens,
    bySurface,
    cacheHits,
    cacheMisses,
  };
}
