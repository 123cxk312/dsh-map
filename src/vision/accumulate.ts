import type { TileLabel, TileStat } from './types.ts';

const LABELS: TileLabel[] = ['empty', 'solid', 'pipe', 'hill', 'cloud', 'coin', 'player', 'unknown'];

function keyOf(x: number, y: number): string {
  return `${x},${y}`;
}

export class TileAccumulator {
  private readonly observations = new Map<string, Map<TileLabel, number>>();
  maxX = 0;
  maxY = 0;

  observe(x: number, y: number, label: TileLabel): void {
    const key = keyOf(x, y);
    let counts = this.observations.get(key);
    if (!counts) {
      counts = new Map<TileLabel, number>();
      this.observations.set(key, counts);
    }
    counts.set(label, (counts.get(label) ?? 0) + 1);
    if (x > this.maxX) this.maxX = x;
    if (y > this.maxY) this.maxY = y;
  }

  resolve(minConfidence: number): Map<string, TileStat> {
    const result = new Map<string, TileStat>();
    for (const [key, counts] of this.observations) {
      let total = 0;
      let best: TileLabel = 'unknown';
      let bestCount = 0;
      const record: Partial<Record<TileLabel, number>> = {};
      for (const label of LABELS) {
        const count = counts.get(label) ?? 0;
        if (count > 0) record[label] = count;
        total += count;
        if (count > bestCount) {
          bestCount = count;
          best = label;
        }
      }
      const confidence = total === 0 ? 0 : bestCount / total;
      result.set(key, {
        label: confidence < minConfidence ? 'unknown' : best,
        confidence,
        total,
        counts: record,
      });
    }
    return result;
  }

  labelSummary(stats: Map<string, TileStat>): Partial<Record<TileLabel, number>> {
    const summary: Partial<Record<TileLabel, number>> = {};
    for (const stat of stats.values()) {
      summary[stat.label] = (summary[stat.label] ?? 0) + 1;
    }
    return summary;
  }
}
