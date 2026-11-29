import sharp from 'sharp';

/**
 * Write a small synthetic "stitched" map image.
 *
 * The repository no longer ships `samples/rpg-dungeon-2/stitched.png`: it is a copy of a third-party game's
 * artwork. Tests that only need *a valid map image* (approval paths, CLI plumbing) must not depend on it, or a
 * fresh clone fails and the release would be shipping the asset again by accident.
 *
 * The layout is deliberately simple: a 4×4 grid of 64 px tiles, a wall row and column, and one distinctly
 * coloured 40×40 block so the cropper has non-uniform content to find.
 *
 * @param path - destination PNG path.
 */
export async function writeSyntheticStitched(path: string): Promise<void> {
  const tile = 64;
  const cols = 4;
  const rows = 4;
  const width = cols * tile;
  const height = rows * tile;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cx = Math.floor(x / tile);
      const cy = Math.floor(y / tile);
      const wall = cx === 3 || cy === 0;
      const offset = (y * width + x) * 3;
      data[offset] = wall ? 45 : 178;
      data[offset + 1] = wall ? 78 : 154;
      data[offset + 2] = wall ? 120 : 112;
    }
  }
  for (let y = 76; y < 116; y++) {
    for (let x = 76; x < 116; x++) {
      const offset = (y * width + x) * 3;
      data[offset] = 230;
      data[offset + 1] = 40;
      data[offset + 2] = 50;
    }
  }
  await sharp(data, { raw: { width, height, channels: 3 } }).png().toFile(path);
}
