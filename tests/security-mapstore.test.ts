import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { filesHash } from '../src/map/hash.ts';
import { MapStore, MapStoreError } from '../src/map/store.ts';
import { createSafeFs, resolveSecurityConfig } from '../src/security/index.ts';

test('MapStore.list ignores the .audit directory', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('rooms', { width: 21, height: 15, id: 'audit_skip' });
    await store.save(result.base, result);

    const auditDir = join(dir, '.audit');
    await mkdir(auditDir);
    await writeFile(join(auditDir, 'security.jsonl'), '{"decision":"deny"}\n');

    const maps = await store.list();
    assert.deepEqual(
      maps.map((map) => map.id),
      ['audit_skip'],
    );
    await store.updateManifest('audit_skip', {
      files: {
        '.audit/security.jsonl': 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        'sub/.audit/other.jsonl': 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
        '.AUDIT/UPPER.jsonl': 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
      },
    });
    assert.equal((await store.verify('audit_skip')).ok, true);
  } finally {
    await cleanup(dir);
  }
});

test('listWithStatus reports degraded and audits an unreadable root', async () => {
  const dir = await tempDir();
  try {
    const safeFs = createSafeFs(
      resolveSecurityConfig({
        storeRoot: dir,
        audit: { enabled: true, file: 'audit.jsonl' },
      }),
    );
    const store = new MapStore(join(dir, 'missing-root'), { safeFs });
    const listed = await store.listWithStatus();
    assert.equal(listed.degraded, true);
    assert.deepEqual(listed.maps, []);
    assert.equal(listed.error?.code, 'FS_DENIED_READ');

    const lines = (await readFile(join(dir, 'audit.jsonl'), 'utf8')).trim().split(/\r?\n/);
    assert.ok(
      lines.some((line) => {
        const event = JSON.parse(line) as { decision?: string; op?: string };
        return event.decision === 'degrade' && event.op === 'list';
      }),
      lines.join('\n'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('MapStore.list throws MAP_STORE_DEGRADED in production', async () => {
  const dir = await tempDir();
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    const store = new MapStore(join(dir, 'missing-root'));
    await assert.rejects(
      () => store.list(),
      (error: unknown) =>
        error instanceof MapStoreError && error.code === 'MAP_STORE_DEGRADED',
    );
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
    await cleanup(dir);
  }
});

test('MapStore.list warns and returns [] in test mode', async () => {
  const dir = await tempDir();
  const previous = process.env.NODE_ENV;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  try {
    process.env.NODE_ENV = 'test';
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };
    const store = new MapStore(join(dir, 'missing-root'));
    assert.deepEqual(await store.list(), []);
    assert.ok(warnings.some((line) => line.includes('listWithStatus')));
  } finally {
    console.warn = originalWarn;
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
    await cleanup(dir);
  }
});

test('withContext records tool and call id in audit events', async () => {
  const dir = await tempDir();
  try {
    const safeFs = createSafeFs(
      resolveSecurityConfig({
        storeRoot: dir,
        audit: { enabled: true, file: 'audit.jsonl' },
      }),
    );
    const store = new MapStore(dir, { safeFs }).withContext({
      toolName: 'map',
      callId: 'call-1',
    });
    const result = fixture('rooms', { width: 21, height: 15, id: 'audit_context' });
    await store.save(result.base, result);
    await store.load('audit_context');

    const lines = (await readFile(join(dir, 'audit.jsonl'), 'utf8')).trim().split(/\r?\n/);
    assert.ok(
      lines.some((line) => {
        const event = JSON.parse(line) as { tool?: string; callId?: string };
        return event.tool === 'map' && event.callId === 'call-1';
      }),
      lines.join('\n'),
    );
  } finally {
    await cleanup(dir);
  }
});

test('filesHash ignores .audit paths', () => {
  const base: Record<string, string> = {
    'base.json': 'sha256:a',
    'chunks/0_0/walkable.bin': 'sha256:b',
  };
  for (const auditPath of [
    '.audit',
    '.audit/security.jsonl',
    './.audit/security.jsonl',
    'sub/.audit/security.jsonl',
    '.AUDIT/security.jsonl',
  ]) {
    assert.equal(filesHash({ ...base, [auditPath]: 'sha256:c' }), filesHash(base), auditPath);
  }
});
