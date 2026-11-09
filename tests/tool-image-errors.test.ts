import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageError } from '../src/image/errors.ts';
import { listImages } from '../src/image/io.ts';
import { toErrorResult } from '../src/tool/helpers.ts';
import { handleImage } from '../src/tool/image.ts';
import { MapStore } from '../src/map/store.ts';
import { cleanup, tempDir } from './helpers.ts';

async function imageStore(): Promise<{ dir: string; store: MapStore; empty: string }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const empty = join(dir, 'empty');
  await mkdir(empty, { recursive: true });
  return { dir, store, empty };
}

test('map_image uses stable IMAGE_* error codes', async () => {
  const { dir, store, empty } = await imageStore();
  try {
    const missing = await handleImage({ op: 'build' }, store);
    assert.equal(missing.meta.code, 'BAD_REQUEST');
    assert.match(missing.text, /^E BAD_REQUEST:/);

    const badCharacters = await handleImage(
      { op: 'build', map_id: 'bad_chars', input_dir: empty, characters: 'not-a-seed' },
      store,
    );
    assert.equal(badCharacters.meta.code, 'IMAGE_INVALID_CHARACTERS');
    assert.match(badCharacters.text, /^E IMAGE_INVALID_CHARACTERS:/);

    const invalidArgument = await handleImage(
      { op: 'build', map_id: 'bad_scale', input_dir: empty, source_scale: 0 },
      store,
    );
    assert.equal(invalidArgument.meta.code, 'IMAGE_INVALID_ARGUMENT');
    assert.match(invalidArgument.text, /^E IMAGE_INVALID_ARGUMENT:/);

    const noInput = await handleImage(
      { op: 'build', map_id: 'no_input', input_dir: empty },
      store,
    );
    assert.equal(noInput.meta.code, 'IMAGE_NO_INPUT');
    assert.match(noInput.text, /^E IMAGE_NO_INPUT:/);

    const badImageDir = join(dir, 'bad_image');
    await mkdir(badImageDir, { recursive: true });
    await writeFile(join(badImageDir, 'broken.png'), 'not an image');
    const badImage = await handleImage(
      { op: 'build', map_id: 'bad_image', input_dir: badImageDir },
      store,
    );
    assert.equal(badImage.meta.code, 'IMAGE_UNSUPPORTED_IMAGE');
    assert.match(badImage.text, /^E IMAGE_UNSUPPORTED_IMAGE:/);

    const aborted = await handleImage(
      { op: 'build', map_id: 'aborted', input_dir: empty },
      store,
      {},
      { signal: AbortSignal.abort() },
    );
    assert.equal(aborted.meta.code, 'ABORTED');
    assert.match(aborted.text, /^E ABORTED:/);
  } finally {
    await cleanup(dir);
  }
});

test('image list limit and unknown errors keep distinct codes', async () => {
  const { dir, store } = await imageStore();
  try {
    const many = join(dir, 'many');
    await mkdir(many, { recursive: true });
    await writeFile(join(many, 'a.png'), 'a');
    await writeFile(join(many, 'b.png'), 'b');
    await assert.rejects(
      () => listImages(many, '*.png', { safeFs: store.safeFs, maxFiles: 1 }),
      (error: unknown) => error instanceof ImageError && error.code === 'IMAGE_TOO_MANY_FILES',
    );
    const unknown = toErrorResult(new Error('boom'));
    assert.equal(unknown.meta.code, 'INTERNAL');
    assert.match(unknown.text, /^E INTERNAL: boom/);
  } finally {
    await cleanup(dir);
  }
});
