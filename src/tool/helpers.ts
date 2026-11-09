import { MapStoreError } from '../map/store.ts';
import type { MapStore } from '../map/store.ts';
import { MapQueryError } from '../query/index.ts';
import type { PointRef } from '../query/index.ts';
import type { ToolConfig, ToolExec, ToolResult } from './definitions.ts';

export function errorResult(code: string, message: string, next?: string): ToolResult {
  return {
    text: `E ${code}: ${message}${next === undefined ? '' : `. Next: ${next}`}`,
    meta: { code },
  };
}

export function isToolResult(value: unknown): value is ToolResult {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Record<string, unknown>).text === 'string'
  );
}

export function stringArg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text.length === 0 ? undefined : text;
}

export function numberArg(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function integerArg(value: unknown): number | undefined {
  return Number.isInteger(value) ? (value as number) : undefined;
}

export function booleanArg(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function stringArrayArg(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const items = value.filter((item): item is string => typeof item === 'string');
    return items.length === 0 ? undefined : items;
  }
  if (typeof value === 'string') {
    const items = value.split(',').map((item) => item.trim()).filter(Boolean);
    return items.length === 0 ? undefined : items;
  }
  return undefined;
}

export function pointArg(value: unknown): PointRef | undefined {
  if (typeof value === 'string') return value;
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((item) => typeof item === 'number' && Number.isFinite(item))
  ) {
    return [value[0] as number, value[1] as number];
  }
  return undefined;
}

export function checkAborted(exec: ToolExec): void {
  if (exec.signal?.aborted) throw new Error('ABORTED');
}

export async function resolveMapId(
  store: MapStore,
  requested: string | undefined,
  config: ToolConfig,
): Promise<string | ToolResult> {
  if (requested !== undefined) {
    const id = requested.trim();
    try {
      if (await store.exists(id)) return id;
    } catch (error) {
      if (error instanceof MapStoreError) return errorResult(error.code, error.message);
      throw error;
    }
    return errorResult('MAP_NOT_FOUND', `no map ${id}`, 'map({op:"list"})');
  }
  const defaultMap = config.defaultMap?.trim();
  if (defaultMap !== undefined && defaultMap.length > 0) {
    try {
      if (await store.exists(defaultMap)) return defaultMap;
    } catch {
      // Ignore an invalid defaultMap and fall back to store discovery.
    }
  }
  const listed = await store.listWithStatus();
  const maps = listed.maps;
  if (maps.length === 1) return maps[0]!.id;
  if (maps.length === 0) {
    if (listed.degraded) {
      return errorResult(
        listed.error?.code ?? 'MAP_STORE_DEGRADED',
        listed.error?.message ?? 'map store is degraded',
      );
    }
    return errorResult('NO_MAPS', 'map store is empty', 'map({op:"list"})');
  }
  return errorResult(
    'MAP_REQUIRED',
    `multiple maps: ${maps.map((map) => map.id).join(', ')}`,
    'map({op:"status", map_id:"..."})',
  );
}

export function toErrorResult(error: unknown): ToolResult {
  if (error instanceof MapStoreError) return errorResult(error.code, error.message);
  if (error instanceof MapQueryError) return errorResult(error.code, error.message);
  const code = (error as { code?: unknown } | null)?.code;
  if (error instanceof Error && (error.message === 'ABORTED' || code === 'ABORTED')) {
    return errorResult('ABORTED', 'operation aborted');
  }
  if (error instanceof Error && typeof code === 'string') {
    return errorResult(code, error.message);
  }
  if (error instanceof Error) return errorResult('INTERNAL', error.message);
  return errorResult('INTERNAL', String(error));
}
