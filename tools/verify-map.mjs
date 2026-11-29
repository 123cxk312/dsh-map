#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';

const HASH_PROFILE = 'dsh-map/hash/2';
const HASH_PROFILE_V3 = 'dsh-map/hash/3';
const LEGACY_HASH_PROFILE = 'dsh-map/hash/1';
const TOP_DELETE = ['hash', 'meta', 'version', 'name', 'ext'];
const META_DELETE = [
  'status',
  'verified_at',
  'completed_at',
  'completed_by',
  'freeze_hash',
  'confidence',
  'source',
  'author',
];
const LEGACY_META_DELETE = [
  'status',
  'verified_at',
  'completed_at',
  'completed_by',
  'freeze_hash',
];
const LAYER_ORDER = ['walkable', 'solid', 'terrain', 'ladders'];
const FILES_EXCLUDED = new Set([
  'meta.json',
  'validation.json',
  'README.md',
  'preview.png',
  'preview.svg',
]);

function canonical(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error('canonical JSON does not support non-finite numbers');
    }
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonical(item))).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function sha256(data) {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

function strideFor(width) {
  return Math.ceil(width / 8);
}

function decodeBitboard(buffer, width, height, stride) {
  const expected = stride * height;
  if (buffer.length !== expected) {
    throw new Error(`bitboard size mismatch: expected ${expected}, got ${buffer.length}`);
  }
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      out[y * width + x] = (buffer[row + (x >> 3)] >> (x & 7)) & 1;
    }
  }
  return out;
}

function decodeRle(buffer, expectedLength) {
  if (buffer.length % 8 !== 0) throw new Error('RLE buffer length must be a multiple of 8');
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const out = new Uint8Array(expectedLength);
  let offset = 0;
  for (let i = 0; i < buffer.length; i += 8) {
    const value = view.getUint32(i, true);
    const run = view.getUint32(i + 4, true);
    if (run === 0) throw new Error('RLE run length must be positive');
    if (offset + run > expectedLength) throw new Error('RLE expands beyond expected length');
    out.fill(value, offset, offset + run);
    offset += run;
  }
  if (offset !== expectedLength) throw new Error(`RLE expands to ${offset}, expected ${expectedLength}`);
  return out;
}

async function readLayer(base, dir, name) {
  const ref = base.layers?.[name];
  if (ref === undefined || ref === null) return null;
  const [width, height] = base.coord.size;
  const decode = (buffer, w, h, stride) =>
    name === 'terrain' ? decodeRle(buffer, w * h) : decodeBitboard(buffer, w, h, stride ?? strideFor(w));
  if (ref.chunked === true && ref.path === 'chunks') {
    const [chunkWidth, chunkHeight] = base.chunk.size;
    const [countX, countY] = base.chunk.count;
    const out = new Uint8Array(width * height);
    const file = `${name === 'terrain' ? 'terrain.rle' : `${name}.bin`}`;
    for (let cy = 0; cy < countY; cy++) {
      for (let cx = 0; cx < countX; cx++) {
        const buffer = await readFile(join(dir, 'chunks', `${cx}_${cy}`, file));
        const chunk = decode(buffer, chunkWidth, chunkHeight, strideFor(chunkWidth));
        const copyWidth = Math.min(chunkWidth, width - cx * chunkWidth);
        const copyHeight = Math.min(chunkHeight, height - cy * chunkHeight);
        for (let y = 0; y < copyHeight; y++) {
          for (let x = 0; x < copyWidth; x++) {
            out[(cy * chunkHeight + y) * width + cx * chunkWidth + x] =
              chunk[y * chunkWidth + x];
          }
        }
      }
    }
    return out;
  }
  const buffer = await readFile(safeJoin(dir, ref.path));
  return decode(buffer, width, height, ref.stride ?? strideFor(width));
}

/**
 * Delete every nested `audit` block. Mirrors `stripAuditDeep` in src/core/hash/base.ts.
 *
 * `audit` lives on entities, not at the top level, so a field list would go stale. The `delete` matters:
 * setting `null` would still enter the preimage.
 */
function stripAuditDeep(value) {
  if (Array.isArray(value)) {
    for (const entry of value) stripAuditDeep(entry);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  delete value.audit;
  for (const key of Object.keys(value)) stripAuditDeep(value[key]);
}

function contentHash(base, layers, profile) {
  // `/3` shares `/2`'s normalisation except that it drops `audit`, and shares `/2`'s framing (layer names and
  // lengths). Guarding on `!== LEGACY` keeps the legacy preimage untouched.
  const framed = profile !== LEGACY_HASH_PROFILE;
  const copy = structuredClone(base);
  if (framed) {
    if (profile === HASH_PROFILE_V3) stripAuditDeep(copy);
    const meta = copy.meta;
    if (meta && typeof meta === 'object') {
      for (const key of META_DELETE) delete meta[key];
    }
    delete copy.meta;
    for (const key of TOP_DELETE) delete copy[key];
  } else {
    delete copy.hash;
    const meta = copy.meta;
    if (meta && typeof meta === 'object') {
      for (const key of LEGACY_META_DELETE) delete meta[key];
    }
  }
  const hash = createHash('sha256');
  // The prefix carries the profile: `/3` hashing with `/2`'s prefix would collide with a `/2` map that
  // happens to contain no audit blocks.
  if (framed) hash.update(`${profile}\n`);
  hash.update(canonical(copy));
  for (const name of LAYER_ORDER) {
    const bytes = layers[name];
    if (bytes === null || bytes === undefined) continue;
    if (framed) hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return `sha256:${hash.digest('hex')}`;
}

function decodeVisualBinary(buffer) {
  if (buffer.length < 64) throw new Error('visual binary too short');
  if (buffer.toString('latin1', 0, 4) !== 'DSHV') throw new Error('invalid visual binary magic');
  const version = buffer.readUInt16LE(4);
  if (version !== 1) throw new Error(`unsupported visual binary version: ${version}`);
  const headerSize = buffer.readUInt16LE(6);
  const tileSize = buffer.readUInt16LE(8);
  const cols = buffer.readUInt16LE(10);
  const rows = buffer.readUInt16LE(12);
  const origin = [buffer.readInt32LE(16), buffer.readInt32LE(20)];
  const canvas = [buffer.readInt32LE(24), buffer.readInt32LE(28)];
  const terrainCount = buffer.readUInt32LE(32);
  const characterCount = buffer.readUInt32LE(36);
  const terrainOffset = buffer.readUInt32LE(40);
  const characterOffset = buffer.readUInt32LE(44);
  if (terrainOffset < headerSize) throw new Error('visual terrain offset overlaps header');
  const cellCount = cols * rows;
  if (terrainOffset + cellCount * 2 > buffer.length) throw new Error('visual terrain truncated');
  if (characterOffset < terrainOffset + cellCount * 2) throw new Error('visual character offset overlaps terrain');
  if (characterOffset + characterCount * 8 > buffer.length) throw new Error('visual characters truncated');
  const terrain = new Uint16Array(cellCount);
  for (let i = 0; i < cellCount; i++) terrain[i] = buffer.readUInt16LE(terrainOffset + i * 2);
  const characters = [];
  for (let i = 0; i < characterCount; i++) {
    const offset = characterOffset + i * 8;
    characters.push({
      x: buffer.readUInt16LE(offset),
      y: buffer.readUInt16LE(offset + 2),
      atlasIndex: buffer.readUInt16LE(offset + 4),
      flags: buffer.readUInt16LE(offset + 6),
    });
  }
  return { version, tileSize, cols, rows, origin, canvas, terrainCount, terrain, characters };
}

function atlasHash(manifest, index, expected) {
  const entry = manifest.atlas.entries.find((item) => item.index === index);
  if (entry === undefined) throw new Error(`visual atlas entry ${index} is missing`);
  if (entry.kind !== expected) {
    throw new Error(`visual atlas entry ${index} is ${entry.kind}, expected ${expected}`);
  }
  return entry.hash;
}

function visualProjection(manifest, binary) {
  if (manifest.tileSize !== binary.tileSize) throw new Error('visual tileSize mismatch');
  if (manifest.origin[0] !== binary.origin[0] || manifest.origin[1] !== binary.origin[1]) {
    throw new Error('visual origin mismatch');
  }
  if (manifest.grid[0] !== binary.cols || manifest.grid[1] !== binary.rows) {
    throw new Error('visual grid mismatch');
  }
  const terrain = Array.from(binary.terrain, (index) =>
    index === 0xffff ? null : atlasHash(manifest, index, 'terrain'),
  );
  if (manifest.characters.length !== binary.characters.length) {
    throw new Error('visual character count mismatch');
  }
  const characters = [];
  for (let i = 0; i < binary.characters.length; i++) {
    const raw = binary.characters[i];
    const record = manifest.characters[i];
    if (raw.x !== record.pos[0] || raw.y !== record.pos[1]) {
      throw new Error(`visual character ${record.id} position mismatch`);
    }
    if (raw.atlasIndex !== record.atlasIndex) {
      throw new Error(`visual character ${record.id} atlas index mismatch`);
    }
    const kind = (raw.flags & 1) !== 0 ? 'player' : (raw.flags & 2) !== 0 ? 'npc' : null;
    if (kind === null) throw new Error(`visual character ${record.id} has invalid flags`);
    if (kind !== record.kind) throw new Error(`visual character ${record.id} kind mismatch`);
    characters.push({
      id: record.id,
      kind,
      pos: [raw.x, raw.y],
      confidence: record.confidence ?? null,
      sprite: atlasHash(manifest, raw.atlasIndex, 'character'),
    });
  }
  characters.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    schema: 'dsh-map/visual-hash/2',
    tileSize: binary.tileSize,
    origin: binary.origin,
    grid: [binary.cols, binary.rows],
    screen: manifest.screen ?? null,
    calibration:
      manifest.calibration === undefined
        ? null
        : {
            type: manifest.calibration.type,
            matrix: manifest.calibration.matrix,
            rmse: manifest.calibration.rmse,
          },
    terrain,
    characters,
  };
}

function isAuditPath(path) {
  return path
    .split(/[\\/]+/)
    .some((segment) => segment.toLowerCase() === '.audit');
}

function filesHash(files) {
  const hash = createHash('sha256');
  for (const path of Object.keys(files)
    .filter((item) => !FILES_EXCLUDED.has(item) && !isAuditPath(item))
    .sort()) {
    hash.update(`${path}\0${files[path] ?? ''}\n`);
  }
  return `sha256:${hash.digest('hex')}`;
}

function freezeHash(content, visual) {
  return visual === null || visual === undefined || visual === ''
    ? content
    : sha256(`dsh-map/freeze/2\n${content}\n${visual}`);
}

function safeJoin(root, relative) {
  const target = resolve(root, relative);
  const base = resolve(root);
  if (target !== base && !target.startsWith(`${base}${sep}`)) {
    throw new Error(`manifest path escapes map directory: ${relative}`);
  }
  return target;
}

function parseArgs(argv) {
  const values = { json: false, expect: undefined, field: 'content' };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') values.json = true;
    else if (arg === '--expect') values.expect = argv[++i];
    else if (arg === '--field') values.field = argv[++i];
    else if (arg === '--help' || arg === '-h') values.help = true;
    else positionals.push(arg);
  }
  return { values, positionals };
}

async function main() {
  const { values, positionals } = parseArgs(process.argv.slice(2));
  if (values.help || positionals.length === 0) {
    console.log('Usage: node tools/verify-map.mjs <map-dir> [--expect HASH] [--field content|visual|files|freeze] [--json]');
    process.exitCode = values.help ? 0 : 1;
    return;
  }
  const dir = resolve(positionals[0]);
  const base = JSON.parse(await readFile(join(dir, 'base.json'), 'utf8'));
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
  } catch {
    manifest = undefined;
  }
  const rawProfile = base.meta?.hash_profile;
  const profile =
    rawProfile === undefined || rawProfile === null || rawProfile === LEGACY_HASH_PROFILE
      ? LEGACY_HASH_PROFILE
      : rawProfile === HASH_PROFILE
        ? HASH_PROFILE
        : rawProfile === HASH_PROFILE_V3
          ? HASH_PROFILE_V3
          : (() => {
              throw new Error(`unknown hash profile: ${String(rawProfile)}`);
            })();
  const layers = {
    walkable: await readLayer(base, dir, 'walkable'),
    solid: await readLayer(base, dir, 'solid'),
    terrain: await readLayer(base, dir, 'terrain'),
    ladders: await readLayer(base, dir, 'ladders'),
  };
  const content = contentHash(base, layers, profile);
  let visual = null;
  try {
    const visualManifest = JSON.parse(await readFile(join(dir, 'visual.json'), 'utf8'));
    const visualBinary = decodeVisualBinary(await readFile(join(dir, 'visual.bin')));
    const projection = visualProjection(visualManifest, visualBinary);
    if (process.env.DSH_VERIFY_DEBUG === '1') console.error(`VISUAL_CANON ${canonical(projection)}`);
    visual = sha256(canonical(projection));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const files = manifest?.files ?? {};
  const digest = filesHash(files);
  const completed = base.meta?.status === 'completed' || manifest?.status === 'completed';
  const freeze = completed
    ? profile !== LEGACY_HASH_PROFILE
      ? freezeHash(content, visual)
      : content
    : null;
  const issues = [];
  let filesChecked = 0;
  for (const [relative, expected] of Object.entries(files)) {
    if (isAuditPath(relative)) continue;
    filesChecked++;
    const file = safeJoin(dir, relative);
    try {
      const actual = sha256(await readFile(file));
      if (actual !== expected) {
        issues.push({ path: relative, code: 'FILES_HASH_MISMATCH', expected, actual });
      }
    } catch {
      issues.push({ path: relative, code: 'FILE_MISSING', expected });
    }
  }
  if (manifest === undefined) issues.push({ path: 'meta.json', code: 'FILE_MISSING' });
  if (base.hash !== content) {
    issues.push({ path: 'base.json#hash', code: 'FILES_HASH_MISMATCH', expected: base.hash, actual: content });
  }
  if (manifest?.hash !== undefined && manifest.hash !== content) {
    issues.push({ path: 'meta.json#hash', code: 'FILES_HASH_MISMATCH', expected: manifest.hash, actual: content });
  }
  if (manifest?.hash_profile !== undefined && manifest.hash_profile !== profile) {
    issues.push({
      path: 'meta.json#hash_profile',
      code: 'FILES_HASH_MISMATCH',
      expected: manifest.hash_profile,
      actual: profile,
    });
  }
  if (manifest?.hashes?.content !== undefined && manifest.hashes.content !== content) {
    issues.push({
      path: 'meta.json#hashes.content',
      code: 'FILES_HASH_MISMATCH',
      expected: manifest.hashes.content,
      actual: content,
    });
  }
  if (manifest?.hashes?.visual !== undefined && manifest.hashes.visual !== visual) {
    issues.push({
      path: 'meta.json#hashes.visual',
      code: 'FILES_HASH_MISMATCH',
      expected: manifest.hashes.visual ?? 'null',
      actual: visual ?? 'null',
    });
  }
  if (manifest?.hashes?.files !== undefined && manifest.hashes.files !== digest) {
    issues.push({
      path: 'meta.json#hashes.files',
      code: 'FILES_HASH_MISMATCH',
      expected: manifest.hashes.files ?? 'null',
      actual: digest,
    });
  }
  if (completed) {
    if (base.meta?.freeze_hash !== freeze) {
      issues.push({
        path: 'base.json#freeze_hash',
        code: 'FILES_HASH_MISMATCH',
        expected: base.meta?.freeze_hash ?? 'null',
        actual: freeze ?? 'null',
      });
    }
    if (manifest?.freeze_hash !== undefined && manifest.freeze_hash !== freeze) {
      issues.push({
        path: 'meta.json#freeze_hash',
        code: 'FILES_HASH_MISMATCH',
        expected: manifest.freeze_hash ?? 'null',
        actual: freeze ?? 'null',
      });
    }
    if (manifest?.hashes?.freeze !== undefined && manifest.hashes.freeze !== freeze) {
      issues.push({
        path: 'meta.json#hashes.freeze',
        code: 'FILES_HASH_MISMATCH',
        expected: manifest.hashes.freeze ?? 'null',
        actual: freeze ?? 'null',
      });
    }
  }
  const report = {
    ok: issues.length === 0,
    map_id: base.id,
    hash_profile: profile,
    hashes: { content, visual, files: digest, freeze },
    issues,
    files_checked: filesChecked,
  };
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `VERIFY ${base.id} ${report.ok ? 'OK' : 'FAIL'} profile=${profile} content=${content} visual=${visual ?? 'none'} files=${digest} freeze=${freeze ?? 'none'} checked=${filesChecked}`,
    );
    for (const issue of issues) {
      console.log(
        `E ${issue.code} ${issue.path} expected=${issue.expected ?? '?'} actual=${issue.actual ?? 'missing'}`,
      );
    }
  }
  if (values.expect !== undefined) {
    const actual = report.hashes[values.field];
    if (actual !== values.expect) {
      console.log(`EXPECT ${values.field} ${actual ?? 'null'} != ${values.expect}`);
      process.exitCode = 1;
    }
  }
  if (!report.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`E ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
