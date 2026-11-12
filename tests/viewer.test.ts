import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRenderFrame, renderViewerHtml } from '../src/view/index.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(root, 'src', 'cli', 'mapforge.ts');

function run(args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('viewer HTML is self-contained with view tabs and layer toggles', () => {
  const result = fixture('empty', { width: 4, height: 3, id: 'viewer_demo' });
  const loaded = { base: result.base, walkable: result.walkable };
  const frames = [
    buildRenderFrame(loaded, { view: 'top_down', scale: 6, padding: 4, hud: false }),
    buildRenderFrame(loaded, { view: 'isometric', scale: 6, padding: 4, hud: false }),
  ];
  const html = renderViewerHtml(frames, { title: '<Demo>&' });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /data-view-tab="top_down"/);
  assert.match(html, /data-view-tab="isometric"/);
  assert.equal((html.match(/data-view-tab=/g) ?? []).length, 2);
  assert.equal((html.match(/data-layer-toggle=/g) ?? []).length, 7);
  assert.match(html, /data-layer="terrain"/);
  assert.match(html, /&lt;Demo&gt;&amp;/);
  assert.ok(!html.includes('<script src'));
  assert.ok(!html.includes('<link rel='));
  assert.equal((html.match(/class="frame active"/g) ?? []).length, 1);
});

test('CLI viewer writes a single-file HTML viewer and supports one view', async () => {
  const dir = await tempDir();
  try {
    const init = run(['init', 'viewer_cli', '--preset', 'empty', '--width', '6', '--height', '5', '--out', dir]);
    assert.equal(init.status, 0, init.stderr);

    const viewer = run(['viewer', 'viewer_cli', '--scale', '6', '--out', dir]);
    assert.equal(viewer.status, 0, viewer.stderr);
    assert.match(
      viewer.stdout,
      /VIEWER .*viewer\.html views=top_down,isometric,hex,side_view,grid_fp,point_click/,
    );
    const path = join(dir, 'viewer_cli', 'viewer.html');
    const html = await readFile(path, 'utf8');
    assert.equal((html.match(/data-view-tab=/g) ?? []).length, 6);
    assert.match(html, /<svg /);
    assert.match(html, /data-layer="entities"/);

    const single = run(['viewer', 'viewer_cli', '--view', 'hex', '--scale', '6', '--out', dir]);
    assert.equal(single.status, 0, single.stderr);
    const singleHtml = await readFile(path, 'utf8');
    assert.equal((singleHtml.match(/data-view-tab=/g) ?? []).length, 1);
    assert.match(singleHtml, /data-view-tab="hex"/);
  } finally {
    await cleanup(dir);
  }
});
