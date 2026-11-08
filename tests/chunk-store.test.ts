import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, fixture, tempDir } from './helpers.ts';
import { MapStore } from '../src/map/store.ts';

test('binary layers are written as padded 64x64 chunks with stride 8', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_layout' });
    const saved = await store.save(result.base, result);
    assert.equal(saved.layers.walkable?.path, 'chunks');
    assert.equal(saved.layers.walkable?.chunked, true);
    assert.equal(saved.layers.walkable?.stride, 8);

    const chunkPath = join(dir, 'chunk_layout', 'chunks', '0_0', 'walkable.bin');
    assert.equal((await stat(chunkPath)).size, 512);

    const meta = JSON.parse(await readFile(join(dir, 'chunk_layout', 'meta.json'), 'utf8'));
    assert.equal(typeof meta.files['chunks/0_0/walkable.bin'], 'string');
    assert.equal(typeof meta.files['chunks/2_1/walkable.bin'], 'string');
    assert.equal(meta.files['walkable.bin'], undefined);

    const loaded = await store.load('chunk_layout');
    assert.deepEqual(loaded.walkable, result.walkable);
  } finally {
    await cleanup(dir);
  }
});

test('changing one tile only dirties one chunk', async () => {
  const dir = await tempDir();
  try {
    const store = new MapStore(dir);
    const result = fixture('empty', { width: 130, height: 70, id: 'chunk_dirty' });
    await store.save(result.base, result);
    const before = JSON.parse(await readFile(join(dir, 'chunk_dirty', 'meta.json'), 'utf8')).files;
    const loaded = await store.load('chunk_dirty');
    const walkable = Uint8Array.from(loaded.walkable!);
    const index = 66 * 130 + 70;
    walkable[index] = walkable[index] === 1 ? 0 : 1;
    await store.save(loaded.base, { walkable });
    const after = JSON.parse(await readFile(join(dir, 'chunk_dirty', 'meta.json'), 'utf8')).files;
    const changed = Object.keys(after).filter(
      (key) => key.startsWith('chunks/') && before[key] !== after[key],
    );
    assert.deepEqual(changed, ['chunks/1_1/walkable.bin']);
  } finally {
    await cleanup(dir);
  }
});
