import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { filesHash } from '../src/map/hash.ts';
import { MapStore } from '../src/map/store.ts';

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
