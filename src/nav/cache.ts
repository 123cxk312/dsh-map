import type { Movement, Pos } from '../map/types.ts';

export interface RouteCacheKey {
  readonly mapId: string;
  readonly baseHash: string;
  readonly varSetHash: string | null;
  readonly dynHash: string | null;
  readonly movement: Movement;
  /** Effective value; `computeRoute` falls back to the map rule, so caller must pass the same one. */
  readonly cornerCutting: boolean;
  /** Planner switches describe the request, not the winning algorithm. */
  readonly theta: boolean;
  readonly hpa: boolean;
  readonly jps: boolean;
  /** Landmark count changes the answer, so it belongs in the key. */
  readonly landmarkLimit: number;
  readonly from: Pos;
  readonly to: Pos;
  readonly blockedHash?: string | null;
}

/** The semantic answer to a route request, not just its path. */
export interface RouteCacheValue {
  readonly found: boolean;
  readonly path: readonly Pos[];
  readonly cost: number;
  readonly steps: number;
  /** Landmark ids only; the query layer owns the entity objects. */
  readonly landmarkIds: readonly string[];
  readonly algorithm: 'astar' | 'hpa' | 'jps' | 'theta';
  readonly theta?: { readonly used: boolean; readonly reason?: string };
  readonly reason?: string;
}

export interface RouteCacheEntry extends RouteCacheValue {
  readonly key: string;
  readonly hits: number;
  readonly created_at: number;
  readonly last_hit_at: number;
}

export interface RouteCacheOptions {
  /** Maximum entries before LRU eviction. Default 512. */
  readonly capacity?: number;
  /** Entries older than this (seconds) are treated as misses. Default 600. */
  readonly ttlSec?: number;
  /** Injectable clock for tests. */
  readonly now?: () => number;
}

export interface RouteCacheStats {
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly hitRate: number;
}

const SEPARATOR = '\u001f';

export function routeCacheKey(key: RouteCacheKey): string {
  return [
    key.mapId,
    key.baseHash,
    key.varSetHash ?? '-',
    key.dynHash ?? '-',
    key.movement,
    key.cornerCutting ? '1' : '0',
    key.theta ? '1' : '0',
    key.hpa ? '1' : '0',
    key.jps ? '1' : '0',
    String(key.landmarkLimit),
    `${key.from[0]},${key.from[1]}`,
    `${key.to[0]},${key.to[1]}`,
    key.blockedHash ?? '-',
  ].join(SEPARATOR);
}

/**
 * Process-local LRU route cache. Keys bind every input that changes the
 * answer (BASE/VAR/DYN hashes, movement, effective corner cutting, planner
 * switches, landmark count, endpoints, blocked overlay), so a version bump can
 * never return a stale path. Entries store the whole semantic answer — steps,
 * landmark ids, the winning algorithm, Theta* metadata, and the failure reason —
 * because recomputing any of those from `path` on a hit produced a different
 * answer than the miss that filled the cache.
 */
export class RouteCache {
  private readonly entries = new Map<string, RouteCacheEntry>();
  private readonly capacity: number;
  private readonly ttlSec: number;
  private readonly clock: () => number;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: RouteCacheOptions = {}) {
    this.capacity = Math.max(1, Math.trunc(options.capacity ?? 512));
    this.ttlSec = Math.max(1, options.ttlSec ?? 600);
    this.clock = options.now ?? (() => Date.now() / 1000);
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: RouteCacheKey): RouteCacheEntry | undefined {
    const id = routeCacheKey(key);
    const entry = this.entries.get(id);
    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }
    const now = this.clock();
    if (now - entry.last_hit_at > this.ttlSec) {
      this.entries.delete(id);
      this.misses += 1;
      return undefined;
    }
    this.entries.delete(id);
    const next: RouteCacheEntry = {
      ...entry,
      hits: entry.hits + 1,
      last_hit_at: now,
    };
    this.entries.set(id, next);
    this.hits += 1;
    return next;
  }

  set(key: RouteCacheKey, value: RouteCacheValue): RouteCacheEntry {
    const id = routeCacheKey(key);
    const now = this.clock();
    const entry: RouteCacheEntry = {
      key: id,
      found: value.found,
      path: value.path.map((point) => [point[0], point[1]] as Pos),
      cost: value.cost,
      steps: value.steps,
      landmarkIds: [...value.landmarkIds],
      algorithm: value.algorithm,
      ...(value.theta === undefined ? {} : { theta: value.theta }),
      ...(value.reason === undefined ? {} : { reason: value.reason }),
      hits: 0,
      created_at: now,
      last_hit_at: now,
    };
    if (this.entries.has(id)) this.entries.delete(id);
    this.entries.set(id, entry);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.evictions += 1;
    }
    return entry;
  }

  /** Drop every entry whose key mentions the map (version change, VAR switch, etc.). */
  invalidateMap(mapId: string): number {
    let removed = 0;
    for (const id of [...this.entries.keys()]) {
      if (id.startsWith(`${mapId}${SEPARATOR}`)) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  /** Drop entries whose DYN hash no longer matches the current snapshot. */
  invalidateDyn(mapId: string, dynHash: string | null): number {
    const token = `${SEPARATOR}${dynHash ?? '-'}${SEPARATOR}`;
    let removed = 0;
    for (const id of [...this.entries.keys()]) {
      if (!id.startsWith(`${mapId}${SEPARATOR}`)) continue;
      if (id.includes(token)) continue;
      this.entries.delete(id);
      removed += 1;
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }

  stats(): RouteCacheStats {
    const total = this.hits + this.misses;
    return {
      entries: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRate: total === 0 ? 0 : this.hits / total,
    };
  }
}

/** Shared cache for tool calls within one process; keyed by full route inputs. */
export const defaultRouteCache = new RouteCache();
