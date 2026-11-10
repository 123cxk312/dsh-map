import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, tempDir } from './helpers.ts';
import { apply, type PluginContext } from '../src/plugin.ts';
import type { ToolDefinition } from '../src/tool/definitions.ts';

interface Harness {
  readonly ctx: PluginContext;
  readonly tools: Map<string, ToolDefinition>;
  mountApproval(service: { request: (input: { agent: unknown }) => Promise<string> }): void;
  dispose(): void;
}

async function harness(root: string): Promise<Harness> {
  const tools = new Map<string, ToolDefinition>();
  let approval: { request: (input: { agent: unknown }) => Promise<string> } | undefined;
  const ctx: PluginContext = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
    },
    get(name) {
      return name === 'approval' ? approval : undefined;
    },
  };
  const previous = process.env.DSH_MAP_ROOT;
  delete process.env.DSH_MAP_ROOT;
  const dispose = apply(ctx, { root, security: { mode: 'ask', audit: { enabled: false } } });
  return {
    ctx,
    tools,
    mountApproval(service) {
      approval = service;
    },
    dispose() {
      dispose();
      if (previous === undefined) delete process.env.DSH_MAP_ROOT;
      else process.env.DSH_MAP_ROOT = previous;
    },
  };
}

function imageTool(harness: Harness): ToolDefinition {
  const tool = harness.tools.get('map_image');
  assert.ok(tool, 'map_image should be registered');
  return tool;
}

async function fixture(): Promise<{ dir: string; storeRoot: string; stitched: string }> {
  const dir = await tempDir();
  const storeRoot = join(dir, 'maps');
  const outside = join(dir, 'outside');
  await mkdir(storeRoot);
  await mkdir(outside);
  const stitched = join(outside, 'stitched.png');
  await copyFile(join(import.meta.dirname, '..', 'samples', 'rpg-dungeon-2', 'stitched.png'), stitched);
  return { dir, storeRoot, stitched };
}

test('approval mounted after apply() is used for map_image', async () => {
  const { dir, storeRoot, stitched } = await fixture();
  const h = await harness(storeRoot);
  try {
    let calls = 0;
    h.mountApproval({
      async request() {
        calls++;
        return 'allowed-once';
      },
    });

    const result = (await imageTool(h).execute(
      { op: 'build', map_id: 'late_approval', stitched, no_characters: true },
      { callId: 'call-late', toolName: 'map_image', agent: { id: 'agent-1' } },
    )) as { text: string; meta: Record<string, unknown> };

    assert.match(result.text, /^BUILT late_approval /);
    assert.equal(result.meta.code, 'OK');
    assert.equal(calls, 1);
    assert.equal(await stat(join(storeRoot, 'late_approval')).then(() => true), true);
  } finally {
    h.dispose();
    await cleanup(dir);
  }
});

test('late-mounted approval reaches IMAGE_MULTIPLE_PLAYERS instead of FS_APPROVAL_UNAVAILABLE', async () => {
  const { dir, storeRoot, stitched } = await fixture();
  const h = await harness(storeRoot);
  try {
    h.mountApproval({
      async request() {
        return 'allowed-once';
      },
    });

    const result = (await imageTool(h).execute(
      {
        op: 'build',
        map_id: 'late_multi_player',
        stitched,
        characters: 'C1:player:tile:1,1;C2:player:tile:2,2',
      },
      { callId: 'call-multi', toolName: 'map_image', agent: { id: 'agent-1' } },
    )) as { text: string; meta: Record<string, unknown> };

    assert.match(result.text, /IMAGE_MULTIPLE_PLAYERS/);
    assert.equal(result.meta.code, 'IMAGE_MULTIPLE_PLAYERS');
    assert.doesNotMatch(result.text, /FS_APPROVAL_UNAVAILABLE/);
  } finally {
    h.dispose();
    await cleanup(dir);
  }
});

test('map_image still fails closed when no approval service ever appears', async () => {
  const { dir, storeRoot, stitched } = await fixture();
  const h = await harness(storeRoot);
  try {
    const result = (await imageTool(h).execute(
      { op: 'build', map_id: 'no_approval', stitched, no_characters: true },
      { callId: 'call-none', toolName: 'map_image', agent: { id: 'agent-1' } },
    )) as { text: string; meta: Record<string, unknown> };

    assert.match(result.text, /FS_APPROVAL_UNAVAILABLE/);
    assert.equal(result.meta.code, 'FS_APPROVAL_UNAVAILABLE');
  } finally {
    h.dispose();
    await cleanup(dir);
  }
});
