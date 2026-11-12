import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryCaptureAdapter,
  MemoryReflexAdapter,
  captureConfigIssues,
  captureForVision,
  captureFrame,
  executeReflex,
  importFrame,
} from '../src/vision/adapters.ts';
import type { VisionConfig } from '../src/vision/types.ts';
import type { BaseMap } from '../src/map/types.ts';

const frame = importFrame('frame.png', 1200, 970, 100);

const config: VisionConfig = {
  crop: { x: 0, y: 0, width: 1200, height: 970 },
  tile: { width: 75, height: 70 },
  origin: { x: 38, y: 7 },
  fps: 10,
  hudRows: 2,
  height: 15,
  minConfidence: 0.55,
  maxShiftTiles: 6,
  jumpHeight: 4,
  jumpDistance: 5,
};

test('capture degrades to CAPTURE_UNAVAILABLE without a ready adapter', async () => {
  const missing = await captureFrame();
  assert.equal(missing.ok, false);
  assert.equal(!missing.ok && missing.code, 'CAPTURE_UNAVAILABLE');

  const empty = await captureFrame({ adapter: new MemoryCaptureAdapter() });
  assert.equal(empty.ok, false);
  assert.equal(!empty.ok && missing.ok === false, true);

  const ready = await captureFrame({ adapter: new MemoryCaptureAdapter([frame]) });
  assert.equal(ready.ok, true);
  if (ready.ok) {
    assert.equal(ready.source, 'import');
    assert.equal(ready.frame.width, 1200);
  }
});

test('capture propagates invalid frame sizes as unavailable', async () => {
  const bad = await captureFrame({
    adapter: new MemoryCaptureAdapter([importFrame('x.png', 0, 10, 1)]),
  });
  assert.equal(bad.ok, false);
  assert.equal(!bad.ok && bad.code, 'CAPTURE_UNAVAILABLE');
});

test('reflex degrades to INPUT_UNAVAILABLE and executes when present', async () => {
  const missing = await executeReflex(undefined, { kind: 'jump_test' });
  assert.equal(missing.ok, false);
  assert.equal(!missing.ok && missing.code, 'INPUT_UNAVAILABLE');

  const disabled = await executeReflex(new MemoryReflexAdapter(false), { kind: 'wait' });
  assert.equal(disabled.ok, false);

  const adapter = new MemoryReflexAdapter();
  const done = await executeReflex(adapter, { kind: 'key', keys: ['ArrowRight'], durationMs: 120 });
  assert.equal(done.ok, true);
  assert.equal(adapter.actions.length, 1);
  assert.deepEqual(adapter.actions[0]?.keys, ['ArrowRight']);
});

test('capture config validation rejects zero-sized crops and tiles', () => {
  assert.deepEqual(captureConfigIssues(config), []);
  const issues = captureConfigIssues({
    ...config,
    crop: { x: 0, y: 0, width: 0, height: 10 },
    tile: { width: 0, height: 0 },
    fps: 0,
  });
  assert.ok(issues.some((issue) => issue.includes('crop')));
  assert.ok(issues.some((issue) => issue.includes('tile')));
  assert.ok(issues.some((issue) => issue.includes('fps')));
});

test('captureForVision validates config before requesting a frame', async () => {
  const map = { id: 'vision_map' } as BaseMap;
  const invalid = await captureForVision({
    map,
    config: { ...config, fps: 0 },
  });
  assert.equal(invalid.ok, false);
  assert.equal(!invalid.ok && invalid.code, 'CAPTURE_UNAVAILABLE');

  const ok = await captureForVision({
    map,
    config,
    adapter: new MemoryCaptureAdapter([frame]),
  });
  assert.equal(ok.ok, true);
});
