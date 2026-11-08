import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveChokes, deriveRegions } from '../src/map/derive.ts';

const WIDTH = 14;
const HEIGHT = 8;

function roomMap(): Uint8Array {
  const walkable = new Uint8Array(WIDTH * HEIGHT);
  const fill = (x0: number, y0: number, x1: number, y1: number): void => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) walkable[y * WIDTH + x] = 1;
    }
  };
  fill(1, 1, 5, 5);
  fill(9, 1, 13, 5);
  fill(6, 3, 8, 3);
  return walkable;
}

test('eroded rooms become non-overlapping regions', () => {
  const regions = deriveRegions(roomMap(), WIDTH, HEIGHT);
  assert.equal(regions.length, 2);
  assert.deepEqual(regions.map((region) => region.id), ['R1', 'R2']);
  for (const region of regions) {
    assert.ok(region.audit);
  }
});

test('regions derive corridor chokes and adjacency', () => {
  const walkable = roomMap();
  const regions = deriveRegions(walkable, WIDTH, HEIGHT);
  const { chokes, adjacency } = deriveChokes(walkable, WIDTH, HEIGHT, regions);
  assert.ok(chokes.length >= 1);
  assert.ok(chokes.every((choke) => choke.id.startsWith('K')));
  assert.ok(chokes.every((choke) => choke.width !== undefined));
  assert.ok(adjacency.length >= 1);
});

test('explicit region overrides take priority', () => {
  const override = [
    {
      id: 'R_CUSTOM',
      name: 'custom',
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ] as Array<[number, number]>,
    },
  ];
  const result = deriveRegions(roomMap(), WIDTH, HEIGHT, override);
  assert.equal(result.length, 1);
  assert.equal(result[0]!.id, 'R_CUSTOM');
  assert.deepEqual(result[0]!.polygon, override[0]!.polygon);
  assert.equal(result[0]!.audit?.source, 'manual');
});
