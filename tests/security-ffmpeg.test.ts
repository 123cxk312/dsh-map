import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, tempDir } from './helpers.ts';
import { assertAllowedFfmpeg } from '../src/vision/ffmpeg.ts';

test('ffmpeg is only allowed from bundled or configured roots', async () => {
  const dir = await tempDir();
  const previous = process.env.DSH_MAP_FFMPEG_ROOT;
  try {
    const executable = join(dir, 'ffmpeg.exe');
    await writeFile(executable, '');

    assert.throws(() => assertAllowedFfmpeg(executable), /FFMPEG_NOT_ALLOWED/);
    assert.throws(() => assertAllowedFfmpeg('ffmpeg'), /FFMPEG_NOT_ALLOWED/);

    process.env.DSH_MAP_FFMPEG_ROOT = dir;
    assert.equal(assertAllowedFfmpeg(executable), executable);
  } finally {
    if (previous === undefined) delete process.env.DSH_MAP_FFMPEG_ROOT;
    else process.env.DSH_MAP_FFMPEG_ROOT = previous;
    await cleanup(dir);
  }
});
