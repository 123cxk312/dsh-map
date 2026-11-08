export function bitboardStride(width: number): number {
  if (!Number.isInteger(width) || width <= 0) throw new Error('width must be a positive integer');
  return Math.ceil(width / 8);
}

export function encodeWalkable(walkable: Uint8Array, width: number, height: number): Uint8Array {
  assertGrid(walkable, width, height);
  const stride = bitboardStride(width);
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      if (walkable[y * width + x]) out[row + (x >> 3)]! |= 1 << (x & 7);
    }
  }
  return out;
}

export function decodeWalkable(buf: Uint8Array, width: number, height: number): Uint8Array {
  const stride = bitboardStride(width);
  const expected = stride * height;
  if (buf.length !== expected) {
    throw new Error(`bitboard size mismatch: expected ${expected} bytes, got ${buf.length}`);
  }
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      out[y * width + x] = (buf[row + (x >> 3)]! >> (x & 7)) & 1;
    }
  }
  return out;
}

export function assertGrid(grid: Uint8Array, width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('width and height must be positive integers');
  }
  if (grid.length !== width * height) {
    throw new Error(`grid size mismatch: expected ${width * height}, got ${grid.length}`);
  }
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i];
    if (v !== 0 && v !== 1) throw new Error(`grid value at ${i} must be 0 or 1, got ${v}`);
  }
}
