import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { ApprovalBridge, ApprovalOutcome } from './security/index.ts';
import { createSafeFs, resolveSecurityConfig } from './security/index.ts';
import type { SecurityConfigInput } from './security/index.ts';
import { MapStore } from './map/store.ts';
import { buildContribution } from './host/admin-descriptors.ts';
import { MAP_ADMIN_SERVICE_KEY } from './host/admin-descriptors.ts';
import { createMapAdminService } from './host/admin-remote.ts';
import { createMapDefinition } from './tool/map.ts';
import { createNavDefinition } from './tool/nav.ts';
import { withTokenAccounting } from './tool/token-accounting.ts';
import type { ToolConfig, ToolDefinition } from './tool/definitions.ts';
import { ConfigError, resolvePluginConfig, type DisplayMode } from './config.ts';

export type { DisplayMode, MapPluginConfig } from './config.ts';

/**
 * The package version, baked in by `build.mjs` from package.json.
 *
 * Reading `dsh.plugin.json` at runtime would tie the bundle to a file that is not
 * inside `lib/`, and the settings page only needs the number. The fallback keeps
 * source-mode tests working, where the define is absent.
 */
const PLUGIN_VERSION: string =
  typeof (globalThis as { __DSH_MAP_PLUGIN_VERSION__?: unknown }).__DSH_MAP_PLUGIN_VERSION__ ===
  'string'
    ? ((globalThis as { __DSH_MAP_PLUGIN_VERSION__?: string }).__DSH_MAP_PLUGIN_VERSION__ as string)
    : '0.0.0-dev';

interface ApprovalServiceLike {
  request(input: {
    agent: unknown;
    toolName: string;
    reason?: string;
    callId?: string;
    signal?: AbortSignal;
  }): Promise<ApprovalOutcome>;
}

export interface PluginContext {
  tools: {
    register(definition: ToolDefinition): () => void;
  };
  systemPrompt?: {
    section(options: { name: string; order: number; text: string }): () => void;
  };
  approval?: ApprovalServiceLike;
  get?(name: string): unknown;
  effect?(callback: () => () => void): () => void;
  /**
   * Start a child plugin once the named services are available. Present on the
   * real Cordis context; absent in tests and plain-Node hosts.
   */
  inject?(
    inject: readonly string[],
    callback: (ctx: PluginContext) => void | (() => void),
  ): { dispose(): Promise<void> } | undefined;
  /** Register a service for this plugin's lifetime (Cordis `ctx.provide`). */
  provide?(name: string, value: unknown): () => void;
}

export const name = 'dsh-map';
export const inject = ['tools', 'systemPrompt'];

function resolveRoot(config: { readonly root?: string }): string {
  const fromEnv = process.env.DSH_MAP_ROOT?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  if (config.root !== undefined && config.root.trim().length > 0) return config.root;
  const workspaceMaps = resolve('maps');
  if (existsSync(workspaceMaps)) return workspaceMaps;
  const bundledMaps = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'maps');
  if (existsSync(bundledMaps)) return bundledMaps;
  const home = process.env.DSH_HOME?.trim();
  const dshHome = home !== undefined && home.length > 0 ? home : join(homedir(), '.dsh');
  return join(dshHome, 'dsh-map', 'maps');
}

function isApprovalService(value: unknown): value is ApprovalServiceLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { request?: unknown }).request === 'function'
  );
}

function normalizeOutcome(value: unknown): ApprovalOutcome {
  return value === 'allowed-once' ||
    value === 'rejected' ||
    value === 'cancelled' ||
    value === 'unavailable'
    ? value
    : 'unavailable';
}

function approvalCandidate(ctx: PluginContext): unknown {
  if (ctx.get !== undefined) {
    try {
      return ctx.get('approval');
    } catch {
      return undefined;
    }
  }
  return ctx.approval;
}

/**
 * Resolve the approval service lazily. The service may be mounted after this
 * plugin's apply(), so capturing it once at apply time would permanently pin
 * an undefined bridge and fail every approval with FS_APPROVAL_UNAVAILABLE.
 */
function lazyApproval(ctx: PluginContext): ApprovalBridge {
  return {
    async request(input) {
      const bridge = resolveApproval(ctx);
      if (bridge === undefined) return 'unavailable';
      return bridge.request(input);
    },
  };
}

/** Bridge DSH's approval service into the security seam; absent service fails closed. */
function resolveApproval(ctx: PluginContext): ApprovalBridge | undefined {
  const candidate = approvalCandidate(ctx);
  if (!isApprovalService(candidate)) return undefined;
  return {
    async request(input) {
      if (input.agent === undefined) return 'unavailable';
      try {
        const outcome = await candidate.request({
          agent: input.agent,
          toolName: input.toolName ?? 'dsh-map',
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.callId === undefined ? {} : { callId: input.callId }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        return normalizeOutcome(outcome);
      } catch {
        return 'unavailable';
      }
    },
  };
}

/**
 * Publish the settings-page backend on `mapAdmin`.
 *
 * Two shapes are supported:
 *
 * - **DSH** — the host provides `ctx.inject` plus a `typert` registry. The
 *   receiver is provided as a Cordis service and the endpoints are registered
 *   on the registry, both owned by the injected child fiber.
 * - **plain hosts / tests** — no registry, so no Remote and no settings page,
 *   which is the honest behaviour when there is no browser.
 *
 * Nothing here is required for the map/nav tools, so a failure is reported and
 * swallowed instead of taking the whole plugin down.
 */
function mountSettingsBackend(
  ctx: PluginContext,
  store: MapStore,
  root: string,
  mode: DisplayMode,
): void {
  if (ctx.inject === undefined || ctx.provide === undefined) return;
  const options = { rootLabel: root, mode };
  try {
    ctx.inject(['typert'], (remoteCtx) => {
      const admin = createMapAdminService(store, { ...options, version: PLUGIN_VERSION });
      const disposers: Array<() => void> = [];
      disposers.push(remoteCtx.provide?.(MAP_ADMIN_SERVICE_KEY, admin) ?? (() => {}));
      const typert = remoteCtx.get?.('typert') as
        | { register(contribution: unknown): (() => void) | void }
        | undefined;
      const unregister = typert?.register(buildContribution());
      if (typeof unregister === 'function') disposers.push(unregister);
      return () => {
        for (const dispose of disposers.reverse()) dispose();
      };
    });
  } catch (error) {
    console.warn(
      `[dsh-map] settings backend skipped: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Plugin entry.
 *
 * The config is validated before anything is constructed: a bad option must stop
 * the load with the field named, not silently run on defaults. `ConfigError` is
 * rethrown unchanged so the Loader's diagnostic points at the option.
 */
export function apply(ctx: PluginContext, rawConfig: unknown = {}): () => void {
  const config = resolvePluginConfig(rawConfig);
  const root = resolveRoot(config);
  const safeFs = createSafeFs(
    resolveSecurityConfig({ ...(config.security as Partial<SecurityConfigInput>), storeRoot: root }),
    { approval: lazyApproval(ctx) },
  );
  const store = new MapStore(root, { safeFs });
  const toolConfig: ToolConfig =
    config.defaultMap === undefined ? {} : { defaultMap: config.defaultMap };
  const disposers: Array<() => void> = [];
  try {
    disposers.push(
      ctx.tools.register(
        defineTool(withTokenAccounting(createMapDefinition(store, toolConfig), store, 'map')),
      ),
    );
    disposers.push(
      ctx.tools.register(
        defineTool(withTokenAccounting(createNavDefinition(store, toolConfig), store, 'nav')),
      ),
    );
    mountSettingsBackend(ctx, store, root, config.mode);
    if (ctx.systemPrompt) {
      disposers.push(
        ctx.systemPrompt.section({
          name: 'tool:dsh-map',
          order: 6100,
          text: '【地图契约】地图是外部数据库，不在上下文中；需要空间答案时调用 map/nav；只引用返回的稳定 ID、坐标、距离、代价与步数，不臆造；路线只报工具返回的地标/代价/风险/步数，不推测转向、走法或逐格坐标；默认静默，不把整图或截图塞进上下文。截图建图统一走 map({op:"build"})：地图与角色同一存储，角色不烘焙进地形。',
        }),
      );
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
