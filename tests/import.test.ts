import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { importText } from '../src/import/index.ts';

test('CSV digit and character maps', () => {
  const digits = importText('1,1,0\n0,1,1', 'csv', { id: 'csv_digits', name: 'CSV digits' });
  assert.deepEqual([...digits.walkable!], [1, 1, 0, 0, 1, 1]);

  const chars = importText('..#\n.#.', 'csv', { id: 'csv_chars', name: 'CSV chars' });
  assert.deepEqual([...chars.walkable!], [1, 1, 0, 1, 0, 1]);
  assert.equal(chars.base.coord.size[0], 3);
  assert.equal(chars.base.coord.size[1], 2);
});

test('CSV rejects ragged rows', () => {
  assert.throws(() => importText('11\n1', 'csv', { id: 'csv_bad', name: 'bad' }), /row 1/);
});

test('JSON map with entities and terrain', () => {
  const text = JSON.stringify({
    width: 4,
    height: 3,
    walkable: ['....', '.##.', '....'],
    terrain: [0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0],
    entities: {
      spawns: [{ id: 'S1', pos: [0, 0] }],
      pois: [{ id: 'P1', pos: [3, 2], kind: 'shop', name: 'Iron Shop' }],
    },
    regions: [{ id: 'R1', name: 'room', polygon: [[0, 0], [3, 0], [3, 2]] }],
  });
  const result = importText(text, 'json', { id: 'json_map', name: 'JSON map' });
  assert.deepEqual([...result.walkable!], [1, 1, 1, 1, 1, 0, 0, 1, 1, 1, 1, 1]);
  assert.deepEqual([...result.terrain!], [0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0]);
  assert.equal(result.base.entities.spawns?.[0]?.id, 'S1');
  assert.equal(result.base.entities.pois?.[0]?.name, 'Iron Shop');
  assert.equal(result.base.layers.regions?.[0]?.id, 'R1');
});

test('JSON supports flat walkable arrays', () => {
  const text = JSON.stringify({ width: 3, height: 2, walkable: [1, 0, 1, 1, 0, 1] });
  const result = importText(text, 'json', { id: 'json_flat', name: 'flat' });
  assert.deepEqual([...result.walkable!], [1, 0, 1, 1, 0, 1]);
});

test('TMX solid layer with CSV data and objects', () => {
  const tmx = `<?xml version="1.0" encoding="UTF-8"?>
<map version="1.10" width="3" height="2" tilewidth="16" tileheight="16">
  <layer id="1" name="collision" width="3" height="2">
    <data encoding="csv">0,0,1,0,1,1</data>
  </layer>
  <objectgroup name="objects">
    <object id="1" name="Shop" type="poi" x="0" y="0"/>
    <object id="2" name="Player" type="spawn" x="16" y="0"/>
  </objectgroup>
</map>`;
  const result = importText(tmx, 'tmx', { id: 'tmx_solid', name: 'TMX solid' });
  assert.deepEqual([...result.walkable!], [1, 1, 0, 1, 0, 0]);
  assert.equal(result.base.entities.pois?.[0]?.name, 'Shop');
  assert.equal(result.base.entities.spawns?.[0]?.id, 'S1');
});

test('TMX open layer with base64 zlib data', () => {
  const gids = [0, 0, 1, 0, 1, 1];
  const buffer = Buffer.alloc(gids.length * 4);
  gids.forEach((gid, index) => buffer.writeUInt32LE(gid, index * 4));
  const encoded = deflateSync(buffer).toString('base64');
  const tmx = `<map width="3" height="2" tilewidth="16" tileheight="16">
  <layer name="ground" width="3" height="2">
    <data encoding="base64" compression="zlib">${encoded}</data>
  </layer>
</map>`;
  const result = importText(tmx, 'tmx', { id: 'tmx_base64', name: 'TMX base64' });
  assert.deepEqual([...result.walkable!], [0, 0, 1, 0, 1, 1]);
});

test('LDtk intgrid and entities', () => {
  const ldtk = JSON.stringify({
    levels: [
      {
        identifier: 'Level_0',
        layerInstances: [
          {
            __identifier: 'Collision',
            __type: 'IntGrid',
            __cWid: 3,
            __cHei: 2,
            __gridSize: 16,
            intGridCsv: [0, 0, 1, 0, 1, 1],
          },
          {
            __identifier: 'Entities',
            __type: 'Entities',
            entityInstances: [
              { __identifier: 'Player', __grid: [0, 0], px: [0, 0], fieldInstances: [] },
              {
                __identifier: 'Shop',
                __grid: [2, 1],
                px: [32, 16],
                fieldInstances: [{ __identifier: 'name', __value: 'Iron Shop' }],
              },
            ],
          },
        ],
      },
    ],
  });
  const result = importText(ldtk, 'ldtk', { id: 'ldtk_map', name: 'LDtk map' });
  assert.deepEqual([...result.walkable!], [1, 1, 0, 1, 0, 0]);
  assert.equal(result.base.entities.spawns?.[0]?.pos[0], 0);
  assert.equal(result.base.entities.pois?.[0]?.name, 'Iron Shop');
});

test('LDtk level selection by identifier', () => {
  const ldtk = JSON.stringify({
    levels: [
      { identifier: 'A', layerInstances: [{ __identifier: 'Ground', __type: 'IntGrid', __cWid: 2, __cHei: 1, intGridCsv: [1, 1] }] },
      { identifier: 'B', layerInstances: [{ __identifier: 'Ground', __type: 'IntGrid', __cWid: 2, __cHei: 1, intGridCsv: [1, 0] }] },
    ],
  });
  const result = importText(ldtk, 'ldtk', { id: 'ldtk_level', name: 'level', levelId: 'B' });
  assert.deepEqual([...result.walkable!], [1, 0]);
});
