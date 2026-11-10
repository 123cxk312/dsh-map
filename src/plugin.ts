import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { ApprovalBridge, ApprovalOutcome } from './security/index.ts';
import { createSafeFs, resolveSecurityConfig } from './security/index.ts';
import type { SecurityConfigInput } from './security/index.ts';
import { MapStore } from './map/store.ts';
import { createImageDefinition } from './tool/image.ts';
import { createMapDefinition } from './tool/map.ts';
import { createNavDefinition } from './tool/nav.ts';
import type { ToolConfig, ToolDefinition } from './tool/definitions.ts';

export interface MapPluginConfig {
  root?: string;
  defaultMap?: string;
  security?: Partial<SecurityConfigInput>;
}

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
}

export const name = 'dsh-map';
export const inject = ['tools', 'systemPrompt'];

function resolveRoot(config: MapPluginConfig): string {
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

export function apply(ctx: PluginContext, config: MapPluginConfig = {}): () => void {
  const root = resolveRoot(config);
  const safeFs = createSafeFs(resolveSecurityConfig({ ...config.security, storeRoot: root }), {
    approval: lazyApproval(ctx),
  });
  const store = new MapStore(root, { safeFs });
  const toolConfig: ToolConfig =
    config.defaultMap === undefined ? {} : { defaultMap: config.defaultMap };
  const disposers: Array<() => void> = [];
  try {
    disposers.push(ctx.tools.register(defineTool(createMapDefinition(store, toolConfig))));
    disposers.push(ctx.tools.register(defineTool(createNavDefinition(store, toolConfig))));
    disposers.push(ctx.tools.register(defineTool(createImageDefinition(store, toolConfig))));
    if (ctx.systemPrompt) {
      disposers.push(
        ctx.systemPrompt.section({
          name: 'tool:dsh-map',
          order: 6100,
          text: '【地图契约】地图是外部数据库，不在上下文中；需要空间答案时调用 map/nav；只引用返回的稳定 ID；路线只报地标/代价/风险；默认静默，不把整图或截图塞进上下文。视觉建图使用 map_image 一次调用：地图与角色同一存储，角色不烘焙进地形，输出 map.png 与 map.characters.png。',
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
