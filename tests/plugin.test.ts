import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { apply } from '../src/plugin.ts';
import { MapStore } from '../src/map/store.ts';
import type { ToolDefinition, ToolExec } from '../src/tool/definitions.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { flushTokenAccounting } from '../src/tool/token-accounting.ts';

function fakeContext(): {
  tools: ToolDefinition[];
  sections: string[];
  disposed: string[];
  ctx: Parameters<typeof apply>[0];
} {
  const tools: ToolDefinition[] = [];
  const sections: string[] = [];
  const disposed: string[] = [];
  const ctx = {
    tools: {
      register(definition: ToolDefinition) {
        tools.push(definition);
        return () => disposed.push(definition.name);
      },
    },
    systemPrompt: {
      section(options: { name: string }) {
        sections.push(options.name);
        return () => disposed.push(options.name);
      },
    },
  };
  return { tools, sections, disposed, ctx };
}

test('plugin registers map/nav tools and disposes them', () => {
  const { tools, sections, disposed, ctx } = fakeContext();
  const dispose = apply(ctx);
  assert.deepEqual(tools.map((tool) => tool.name), ['map', 'nav']);
  assert.deepEqual(sections, ['tool:dsh-map']);
  dispose();
  assert.deepEqual(disposed.sort(), ['map', 'nav', 'tool:dsh-map']);
});

test('DSH_MAP_ROOT takes precedence over config.root', async () => {
  const dir = await tempDir();
  const previous = process.env.DSH_MAP_ROOT;
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 10, height: 10, id: 'plugin_map' });
    await store.save(result.base, result);
    process.env.DSH_MAP_ROOT = dir;
    const { tools, ctx } = fakeContext();
    const dispose = apply(ctx, { root: join(dir, 'missing') });
    const map = tools.find((tool) => tool.name === 'map');
    assert.ok(map);
    const status = await map.execute({ op: 'status', map_id: 'plugin_map' }, {} as ToolExec);
    assert.match((status as { text: string }).text, /^MAP plugin_map v1 draft 10x10/);
    dispose();
  } finally {
    if (previous === undefined) delete process.env.DSH_MAP_ROOT;
    else process.env.DSH_MAP_ROOT = previous;
    // The map tool records tokens in the background; deleting the directory first would race that write.
    await flushTokenAccounting();
    await cleanup(dir);
  }
});

async function auditEvents(file: string): Promise<Array<{ op: string; decision: string }>> {
  if (!existsSync(file)) return [];
  const raw = await readFile(file, 'utf8');
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { op: string; decision: string });
}

test('plugin config security.audit.read: false silences allowed reads end to end', async () => {
  const silentDir = await tempDir();
  const defaultDir = await tempDir();
  const previous = process.env.DSH_MAP_ROOT;
  try {
    delete process.env.DSH_MAP_ROOT;

    const silentStore = new MapStore(silentDir);
    const silentFixture = fixture('empty', { width: 10, height: 10, id: 'plugin_audit' });
    await silentStore.save(silentFixture.base, silentFixture);

    const silent = fakeContext();
    const disposeSilent = apply(silent.ctx, {
      root: silentDir,
      security: { audit: { enabled: true, read: false } },
    });
    const silentMap = silent.tools.find((tool) => tool.name === 'map');
    assert.ok(silentMap);
    const silentStatus = await silentMap.execute(
      { op: 'status', map_id: 'plugin_audit' },
      {} as ToolExec,
    );
    assert.match((silentStatus as { text: string }).text, /^MAP plugin_audit /);
    disposeSilent();
    await flushTokenAccounting();

    // Token accounting still writes through SafeFs, so write allows are expected; allowed reads must be silent.
    const silentAudit = join(silentDir, '.audit', 'security.jsonl');
    const silentEvents = await auditEvents(silentAudit);
    assert.equal(
      silentEvents.some(
        (event) => event.decision === 'allow' && ['read', 'stat', 'list'].includes(event.op),
      ),
      false,
      `allowed reads must stay out of the audit log: ${JSON.stringify(silentEvents)}`,
    );

    const defaultStore = new MapStore(defaultDir);
    const defaultFixture = fixture('empty', { width: 10, height: 10, id: 'plugin_audit' });
    await defaultStore.save(defaultFixture.base, defaultFixture);

    const standard = fakeContext();
    const disposeStandard = apply(standard.ctx, {
      root: defaultDir,
      security: { audit: { enabled: true } },
    });
    const standardMap = standard.tools.find((tool) => tool.name === 'map');
    assert.ok(standardMap);
    const standardStatus = await standardMap.execute(
      { op: 'status', map_id: 'plugin_audit' },
      {} as ToolExec,
    );
    assert.match((standardStatus as { text: string }).text, /^MAP plugin_audit /);
    disposeStandard();
    await flushTokenAccounting();

    const defaultAudit = join(defaultDir, '.audit', 'security.jsonl');
    assert.equal(existsSync(defaultAudit), true, 'the default audit.read=true must write the log');
    const defaultEvents = await auditEvents(defaultAudit);
    assert.ok(
      defaultEvents.some(
        (event) => event.decision === 'allow' && ['read', 'stat', 'list'].includes(event.op),
      ),
      `the default audit.read=true must record allowed reads: ${JSON.stringify(defaultEvents)}`,
    );
  } finally {
    if (previous === undefined) delete process.env.DSH_MAP_ROOT;
    else process.env.DSH_MAP_ROOT = previous;
    await flushTokenAccounting();
    await cleanup(silentDir);
    await cleanup(defaultDir);
  }
});
