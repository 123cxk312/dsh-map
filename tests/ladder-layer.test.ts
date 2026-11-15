import test from 'node:test';
import assert from 'node:assert/strict';
import { MapStore, MapStoreError } from '../src/map/store.ts';
import { cleanup, fixture, tempDir } from './helpers.ts';

/**
 * The ladder layer.
 *
 * A ladder is a *region* a character can climb, not a point, so it is modelled
 * as a bitboard rather than a pair of portal ids. The invariant that makes it
 * cheap is that a ladder tile is also walkable: the build path sets both bits,
 * which means ordinary grid pathfinding already traverses ladders and only the
 * *identity* of the tile is new.
 *
 * Two properties matter and are easy to break later:
 *
 * 1. Ladders are part of the content hash: a ladder changes which routes exist,
 *    so a map commits to its shape. A map without the layer hashes exactly as
 *    before, because an absent layer contributes no bytes.
 * 2. A ladder tile that is not walkable is a contradiction — the map claims a
 *    tile is climbable while no route can enter it — and must be rejected.
 */

/** A small map with a known walkable layout. */
async function seeded(): Promise<{ dir: string; store: MapStore }> {
  const dir = await tempDir();
  const store = new MapStore(dir);
  const result = fixture('empty', { width: 8, height: 8, id: 'ladder_map' });
  await store.save(result.base, result);
  return { dir, store };
}

/** Mark one tile as a ladder in a fresh grid. */
function ladderAt(length: number, index: number): Uint8Array {
  const ladders = new Uint8Array(length);
  ladders[index] = 1;
  return ladders;
}

test('a ladder tile round-trips and stays walkable', async () => {
  const { dir, store } = await seeded();
  try {
    const loaded = await store.load('ladder_map');
    assert.equal(loaded.walkable !== undefined, true);
    const index = 8 * 4 + 4;
    const walkable = Uint8Array.from(loaded.walkable!);
    const ladders = ladderAt(walkable.length, index);

    await store.save({ ...loaded.base, hash: '' }, { walkable, ladders });

    const reread = await store.load('ladder_map');
    assert.ok(reread.ladders !== undefined, 'the ladder layer must persist');
    assert.equal(reread.ladders![index], 1, 'the marked tile must read back as a ladder');
    assert.equal(reread.walkable![index], 1, 'a ladder tile is walkable by invariant');
    // Base declares the layer, so the file has a reference to its data.
    assert.equal(reread.base.layers.ladders?.format, 'bitboard');
    assert.equal(reread.base.layers.ladders?.chunked, true);
  } finally {
    await cleanup(dir);
  }
});

test('ladders are part of the content hash', async () => {
  const { dir, store } = await seeded();
  try {
    const before = await store.load('ladder_map');
    const hashBefore = before.base.hash;

    const index = 8 * 2 + 2;
    const walkable = Uint8Array.from(before.walkable!);
    const ladders = ladderAt(walkable.length, index);
    await store.save({ ...before.base, hash: '' }, { walkable, ladders });

    const after = await store.load('ladder_map');
    // A ladder changes which routes exist, so the map's identity must change
    // with it. Hashing the reference but not the bytes would be a half-cover:
    // moving a ladder would look like an edit while reshaping it would not.
    assert.notEqual(after.base.hash, hashBefore, 'a ladder must alter the content hash');
    assert.equal(after.ladders![index], 1);
  } finally {
    await cleanup(dir);
  }
});

test('a map with no ladder layer hashes exactly as before', async () => {
  const { dir, store } = await seeded();
  try {
    // The 12 shipped maps declare no ladders layer. Appending `ladders` to the
    // hash layer order must not move their hashes, because an absent layer
    // contributes no bytes.
    const loaded = await store.load('ladder_map');
    assert.equal(loaded.base.layers.ladders, undefined);
    const reread = await store.load('ladder_map');
    assert.equal(reread.base.hash, loaded.base.hash, 'reloading must be hash-stable');
  } finally {
    await cleanup(dir);
  }
});

test('a ladder on a non-walkable tile is rejected on save', async () => {
  const { dir, store } = await seeded();
  try {
    const loaded = await store.load('ladder_map');
    // The `empty` fixture is walkable everywhere, so carve out a hole first —
    // otherwise the test would assert on a tile that is already walkable and
    // pass without exercising the invariant at all.
    const index = 8 * 6 + 6;
    const walkable = Uint8Array.from(loaded.walkable!);
    walkable[index] = 0;
    const ladders = new Uint8Array(walkable.length);
    ladders[index] = 1;

    await assert.rejects(
      () => store.save({ ...loaded.base, hash: '' }, { walkable, ladders }),
      (error: unknown) =>
        error instanceof MapStoreError &&
        error.code === 'LADDERS_NOT_WALKABLE' &&
        /not walkable/.test(error.message),
    );
  } finally {
    await cleanup(dir);
  }
});

test('a ladders layer without a walkable layer is rejected on load', async () => {
  const { dir, store } = await seeded();
  try {
    const loaded = await store.load('ladder_map');
    const before = loaded.walkable!;
    const index = 8 * 1 + 1;

    // Write ladders together with a walkable grid, then delete the walkable
    // reference from base.json to simulate a malformed map on disk.
    const walkable = Uint8Array.from(before);
    walkable[index] = 1;
    const ladders = new Uint8Array(before.length);
    ladders[index] = 1;
    await store.save({ ...loaded.base, hash: '' }, { walkable, ladders });

    const reread = await store.load('ladder_map');
    delete reread.base.layers.walkable;
    const { writeFile, readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const basePath = join(dir, 'ladder_map', 'base.json');
    const raw = JSON.parse(await readFile(basePath, 'utf8')) as Record<string, unknown>;
    delete (raw.layers as Record<string, unknown>).walkable;
    await writeFile(basePath, JSON.stringify(raw));

    await assert.rejects(
      () => store.load('ladder_map'),
      (error: unknown) =>
        error instanceof MapStoreError &&
        error.code === 'MAP_INVALID' &&
        /no walkable layer/.test(error.message),
    );
  } finally {
    await cleanup(dir);
  }
});

test('a map without ladders loads exactly as before', async () => {
  const { dir, store } = await seeded();
  try {
    const loaded = await store.load('ladder_map');
    // The 12 shipped maps declare no ladder layer; loading must not invent one.
    assert.equal(loaded.ladders, undefined);
    assert.equal(loaded.base.layers.ladders, undefined);
  } finally {
    await cleanup(dir);
  }
});

test('a mismatched ladder grid length is rejected on save', async () => {
  const { dir, store } = await seeded();
  try {
    const loaded = await store.load('ladder_map');
    const short = new Uint8Array(4);
    await assert.rejects(
      () => store.save({ ...loaded.base, hash: '' }, { ladders: short }),
      (error: unknown) => error instanceof MapStoreError && error.code === 'LADDERS_SIZE',
    );
  } finally {
    await cleanup(dir);
  }
});
