import type { ColorFractions, TileObservation } from './types.ts';

function emptyFractions(): ColorFractions {
  return { blue: 0, brown: 0, brightGreen: 0, darkGreen: 0, white: 0, yellow: 0, red: 0, black: 0 };
}

export function classifyTile(
  frame: Buffer,
  frameWidth: number,
  x: number,
  y: number,
  width: number,
  height: number,
): TileObservation {
  const margin = 4;
  const x0 = Math.max(0, x + margin);
  const x1 = Math.min(frameWidth, x + width - margin);
  const y0 = Math.max(0, y + margin);
  const y1 = Math.max(y0, y + height - margin);
  const counts = emptyFractions();
  let total = 0;

  for (let py = y0; py < y1; py += 2) {
    let index = (py * frameWidth + x0) * 3;
    for (let px = x0; px < x1; px += 2) {
      const r = frame[index]!;
      const g = frame[index + 1]!;
      const b = frame[index + 2]!;
      index += 6;
      total++;
      if (b > 140 && b - r > 40 && b - g > 20) counts.blue++;
      else if (r > 150 && g < 100 && Math.abs(g - b) < 30 && r - g > 80) counts.red++;
      else if (r > 200 && g > 140 && b < 100 && g - b > 100) counts.yellow++;
      else if (r > 120 && g > 30 && b < 120 && r - b > 50 && g - b < 120) counts.brown++;
      else if (g > 200 && g - r > 60 && g - b > 40 && r > 50) counts.brightGreen++;
      else if (g > 100 && g - r > 40 && g - b > 20 && r < 80) counts.darkGreen++;
      else if (r > 200 && g > 200 && b > 200) counts.white++;
      else if (r > 150 && g < 120 && b < 120) counts.red++;
      else if (r < 70 && g < 70 && b < 70) counts.black++;
    }
  }

  if (total === 0) return { label: 'unknown', confidence: 0, fractions: counts };
  const blue = counts.blue / total;
  const brown = counts.brown / total;
  const brightGreen = counts.brightGreen / total;
  const darkGreen = counts.darkGreen / total;
  const white = counts.white / total;
  const yellow = counts.yellow / total;
  const red = counts.red / total;
  const black = counts.black / total;

  if (blue >= 0.55) return { label: 'empty', confidence: blue, fractions: counts };
  if (brown >= 0.2) return { label: 'solid', confidence: brown, fractions: counts };
  if (brightGreen >= 0.15) return { label: 'pipe', confidence: brightGreen, fractions: counts };
  if (darkGreen >= 0.2) return { label: 'hill', confidence: darkGreen, fractions: counts };
  if (white >= 0.3) return { label: 'cloud', confidence: white, fractions: counts };
  if (yellow >= 0.06) return { label: 'coin', confidence: yellow, fractions: counts };
  if (red >= 0.08) return { label: 'player', confidence: red, fractions: counts };
  if (black >= 0.45) return { label: 'unknown', confidence: black, fractions: counts };
  return { label: 'empty', confidence: blue, fractions: counts };
}
