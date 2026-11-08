import { attachBinaryLayers, createBase } from './common.ts';
import type { ImportOptions, ImportResult } from './common.ts';

export function importCsv(text: string, options: ImportOptions): ImportResult {
  const warnings: string[] = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) throw new Error('CSV is empty');

  const rows = lines.map((line) => {
    if (line.includes(',')) return line.split(',').map((cell) => cell.trim());
    return [...line];
  });
  const width = rows[0]!.length;
  if (width === 0) throw new Error('CSV first row is empty');
  rows.forEach((row, y) => {
    if (row.length !== width) {
      throw new Error(`CSV row ${y} has ${row.length} cells, expected ${width}`);
    }
  });
  const height = rows.length;
  const flat = rows.flat();
  const digitMode = flat.every((cell) => cell === '0' || cell === '1');
  const walkable = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cell = rows[y]![x]!;
      const index = y * width + x;
      if (digitMode) {
        walkable[index] = cell === '1' ? 1 : 0;
        continue;
      }
      if (cell === '1' || cell === '.' || cell === ' ') walkable[index] = 1;
      else if (cell === '0' || cell === '#' || cell === 'X' || cell === 'x') walkable[index] = 0;
      else {
        warnings.push(`row ${y} column ${x}: unknown tile '${cell}' treated as wall`);
        walkable[index] = 0;
      }
    }
  }

  const base = createBase(width, height, options);
  attachBinaryLayers(base, { walkable });
  return { base, walkable, warnings };
}
