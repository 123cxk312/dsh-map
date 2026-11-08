export function encodeRle(data: Uint8Array): Uint8Array {
  if (data.length === 0) return new Uint8Array(0);
  const pairs: number[] = [];
  let i = 0;
  while (i < data.length) {
    const value = data[i]!;
    let run = 1;
    while (i + run < data.length && data[i + run] === value) run++;
    pairs.push(value, run);
    i += run;
  }
  const out = new Uint8Array(pairs.length * 4);
  const view = new DataView(out.buffer);
  for (let j = 0; j < pairs.length; j++) view.setUint32(j * 4, pairs[j]!, true);
  return out;
}

export function decodeRle(buf: Uint8Array, expectedLength: number): Uint8Array {
  if (!Number.isInteger(expectedLength) || expectedLength < 0) {
    throw new Error('expectedLength must be a non-negative integer');
  }
  if (buf.length % 8 !== 0) throw new Error('RLE buffer length must be a multiple of 8 bytes');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Uint8Array(expectedLength);
  let offset = 0;
  for (let i = 0; i < buf.length; i += 8) {
    const value = view.getUint32(i, true);
    const run = view.getUint32(i + 4, true);
    if (value > 255) throw new Error(`RLE value ${value} exceeds 255`);
    if (run === 0) throw new Error('RLE run length must be greater than zero');
    if (offset + run > expectedLength) {
      throw new Error(`RLE expands beyond expected length ${expectedLength}`);
    }
    out.fill(value, offset, offset + run);
    offset += run;
  }
  if (offset !== expectedLength) {
    throw new Error(`RLE expands to ${offset} values, expected ${expectedLength}`);
  }
  return out;
}
