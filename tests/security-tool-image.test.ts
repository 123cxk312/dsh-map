import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanup, tempDir } from './helpers.ts';
import { createSafeFs, resolveSecurityConfig } from '../src/security/index.ts';
import type { ApprovalBridge } from '../src/security/index.ts';
import { MapStore } from '../src/map/store.ts';
import { handleImage } from '../src/tool/image.ts';

test('map_image fails closed when the outside input approval is rejected', async () => {
  const dir = await tempDir();
  try {
    const storeRoot = join(dir, 'maps');
    const outside = join(dir, 'outside');
    await mkdir(storeRoot);
    await mkdir(outside);
    const stitched = join(outside, 'stitched.png');
    await copyFile(join(import.meta.dirname, '..', 'samples', 'rpg-dungeon-2', 'stitched.png'), stitched);

    const approval: ApprovalBridge = {
      async request() {
        return 'rejected';
      },
    };
    const safeFs = createSafeFs(
      resolveSecurityConfig({ storeRoot, mode: 'ask', audit: { enabled: false } }),
      { approval },
    );
    const store = new MapStore(storeRoot, { safeFs });
    const result = await handleImage(
      { op: 'build', map_id: 'rejected_image', stitched, no_characters: true },
      store,
      {},
      { callId: 'call-2', toolName: 'map_image' },
    );
    assert.match(result.text, /FS_DENIED_READ/);
    assert.equal(await store.exists('rejected_image'), false);
  } finally {
    await cleanup(dir);
  }
});

test('map_image requests approval for an outside input and builds through SafeFs', async () => {
  const dir = await tempDir();
  try {
    const storeRoot = join(dir, 'maps');
    const outside = join(dir, 'outside');
    await mkdir(storeRoot);
    await mkdir(outside);
    const stitched = join(outside, 'stitched.png');
    await copyFile(join(import.meta.dirname, '..', 'samples', 'rpg-dungeon-2', 'stitched.png'), stitched);

    let calls = 0;
    const approval: ApprovalBridge = {
      async request() {
        calls++;
        return 'allowed-once';
      },
    };
    const safeFs = createSafeFs(
      resolveSecurityConfig({
        storeRoot,
        mode: 'ask',
        audit: { enabled: false },
      }),
      { approval },
    );
    const store = new MapStore(storeRoot, { safeFs });

    const result = await handleImage(
      {
        op: 'build',
        map_id: 'approval_image',
        stitched,
        no_characters: true,
      },
      store,
      {},
      { callId: 'call-1', toolName: 'map_image' },
    );

    assert.match(result.text, /^BUILT approval_image /);
    assert.equal(calls, 1);
    assert.equal(await store.exists('approval_image'), true);
  } finally {
    await cleanup(dir);
  }
});
