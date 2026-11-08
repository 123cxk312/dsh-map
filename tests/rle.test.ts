import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeRle, encodeRle } from '../src/map/rle.ts';

test('RLE round-trips simple and alternating data', () => {
  const cases = [
    new Uint8Array([]),
    new Uint8Array([5]),
    new Uint8Array([1, 1, 1, 1, 2, 2, 3]),
    new Uint8Array([0, 1, 0, 1, 0, 1]),
    Uint8Array.from({ length: 1000 }, (_, i) => i % 7),
  ];
  for (const data of cases) {
    const encoded = encodeRle(data);
    assert.deepEqual(decodeRle(encoded, data.length), data);
  }
});

test('RLE rejects truncated and overlong streams', () => {
  const encoded = encodeRle(new Uint8Array([1, 1, 2, 2]));
  assert.throws(() => decodeRle(encoded, 3), /expands beyond/);
  assert.throws(() => decodeRle(encoded, 5), /expands to 4/);
});

test('RLE rejects zero-length runs and oversized values', () => {
  const zeroRun = new Uint8Array(8);
  const view = new DataView(zeroRun.buffer);
  view.setUint32(0, 1, true);
  view.setUint32(4, 0, true);
  assert.throws(() => decodeRle(zeroRun, 1), /run length/);

  const oversized = new Uint8Array(8);
  const bigView = new DataView(oversized.buffer);
  bigView.setUint32(0, 300, true);
  bigView.setUint32(4, 1, true);
  assert.throws(() => decodeRle(oversized, 1), /exceeds 255/);
});
