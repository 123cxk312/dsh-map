import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { MapStore } from './map/store.ts';
import { createImageDefinition } from './tool/image.ts';
import { createMapDefinition } from './tool/map.ts';
import { createNavDefinition } from './tool/nav.ts';
import type { ToolConfig, ToolDefinition } from './tool/definitions.ts';

export interface MapPluginConfig {
  root?: string;
  defaultMap?: string;
}

interface PluginContext {
  tools: {
    register(definition: ToolDefinition): () => void;
  };
  systemPrompt?: {
    section(options: { name: string; order: number; text: string }): () => void;
  };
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

export function apply(ctx: PluginContext, config: MapPluginConfig = {}): () => void {
  const store = new MapStore(resolveRoot(config));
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
