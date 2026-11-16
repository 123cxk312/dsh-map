import { createHash } from 'node:crypto';

export type TextureKind = 'floor' | 'wall';

export interface DedupOptions {
  enabled?: boolean;
  ssimThreshold?: number;
  histogramThreshold?: number;
  phashThreshold?: number;
  bonusHistogramThreshold?: number;
  bonusSsimThreshold?: number;
  maxShiftPx?: number;
  thumbnailSize?: number;
  /**
   * Allow the "histogram plus moderate SSIM" shortcut.
   *
   * The shortcut exists to merge textures that look alike without being
   * pixel-similar. It is on by default for the automatic path, but a caller who
   * asks for an explicit SSIM threshold means it: `--dedup 100` must merge only
   * identical textures, and a response with SSIM 0.8 must not slip through on a
   * high histogram score alone.
   *
   * @default true
   */
  allowBonus?: boolean;
}

export interface TextureSignature {
  kind: TextureKind;
  hash: string;
  thumb: Float32Array;
  thumbSize: number;
  histogram: Float32Array;
  phash: bigint;
  variance: number;
}

export interface TextureSimilarity {
  same: boolean;
  ssim: number;
  histogram: number;
  phashDistance: number;
}

export interface TextureClusterResult {
  clusters: number[];
  representativeIndices: number[];
  representativeHashes: string[];
  merged: number;
  auditPairs: number;
  pairsCompared: number;
}

const DEFAULT_OPTIONS: Required<Omit<DedupOptions, 'enabled'>> = {
  allowBonus: true,
  ssimThreshold: 0.95,
  histogramThreshold: 0.9,
  phashThreshold: 24,
  bonusHistogramThreshold: 0.96,
  bonusSsimThreshold: 0.8,
  maxShiftPx: 4,
  thumbnailSize: 32,
};

function clamp01(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function optionsOf(options: DedupOptions | undefined): Required<Omit<DedupOptions, 'enabled'>> {
  return {
    allowBonus: options?.allowBonus ?? true,
    ssimThreshold: clamp01(options?.ssimThreshold ?? DEFAULT_OPTIONS.ssimThreshold, DEFAULT_OPTIONS.ssimThreshold),
    histogramThreshold: clamp01(
      options?.histogramThreshold ?? DEFAULT_OPTIONS.histogramThreshold,
      DEFAULT_OPTIONS.histogramThreshold,
    ),
    phashThreshold: Math.max(
      0,
      Math.floor(options?.phashThreshold ?? DEFAULT_OPTIONS.phashThreshold),
    ),
    bonusHistogramThreshold: clamp01(
      options?.bonusHistogramThreshold ?? DEFAULT_OPTIONS.bonusHistogramThreshold,
      DEFAULT_OPTIONS.bonusHistogramThreshold,
    ),
    bonusSsimThreshold: clamp01(
      options?.bonusSsimThreshold ?? DEFAULT_OPTIONS.bonusSsimThreshold,
      DEFAULT_OPTIONS.bonusSsimThreshold,
    ),
    maxShiftPx: Math.max(0, Math.floor(options?.maxShiftPx ?? DEFAULT_OPTIONS.maxShiftPx)),
    thumbnailSize: Math.max(8, Math.floor(options?.thumbnailSize ?? DEFAULT_OPTIONS.thumbnailSize)),
  };
}

function grayThumb(cell: Buffer, tileSize: number, size: number): Float32Array {
  const out = new Float32Array(size * size);
  const scale = tileSize / size;
  for (let oy = 0; oy < size; oy++) {
    const y0 = Math.floor(oy * scale);
    const y1 = Math.max(y0 + 1, Math.min(tileSize, Math.ceil((oy + 1) * scale)));
    for (let ox = 0; ox < size; ox++) {
      const x0 = Math.floor(ox * scale);
      const x1 = Math.max(x0 + 1, Math.min(tileSize, Math.ceil((ox + 1) * scale)));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const offset = (y * tileSize + x) * 3;
          sum += cell[offset]! * 0.299 + cell[offset + 1]! * 0.587 + cell[offset + 2]! * 0.114;
          count++;
        }
      }
      out[oy * size + ox] = count === 0 ? 0 : sum / count;
    }
  }
  return out;
}

function histogram(cell: Buffer, tileSize: number): Float32Array {
  const bins = new Float32Array(64);
  const total = tileSize * tileSize;
  for (let pixel = 0; pixel < total; pixel++) {
    const offset = pixel * 3;
    const r = Math.min(3, cell[offset]! >> 6);
    const g = Math.min(3, cell[offset + 1]! >> 6);
    const b = Math.min(3, cell[offset + 2]! >> 6);
    bins[r * 16 + g * 4 + b] = bins[r * 16 + g * 4 + b]! + 1;
  }
  for (let index = 0; index < bins.length; index++) bins[index] = bins[index]! / total;
  return bins;
}

function dct2d(input: Float32Array, size: number): Float32Array {
  const cos = new Float64Array(size * size);
  for (let u = 0; u < size; u++) {
    for (let x = 0; x < size; x++) {
      cos[u * size + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * size));
    }
  }
  const rows = new Float64Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let u = 0; u < size; u++) {
      let sum = 0;
      for (let x = 0; x < size; x++) sum += input[y * size + x]! * cos[u * size + x]!;
      rows[y * size + u] = sum;
    }
  }
  const out = new Float32Array(size * size);
  for (let v = 0; v < size; v++) {
    for (let u = 0; u < size; u++) {
      let sum = 0;
      for (let y = 0; y < size; y++) sum += rows[y * size + u]! * cos[v * size + y]!;
      out[v * size + u] = sum;
    }
  }
  return out;
}

function perceptualHash(thumb: Float32Array, size: number): bigint {
  const dct = dct2d(thumb, size);
  const side = Math.min(8, size);
  const values: number[] = [];
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (x === 0 && y === 0) continue;
      values.push(dct[y * size + x]!);
    }
  }
  if (values.length === 0) return 0n;
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  let hash = 0n;
  for (let index = 0; index < values.length; index++) {
    if (values[index]! > median) hash |= 1n << BigInt(index);
  }
  return hash;
}

function varianceOf(thumb: Float32Array): number {
  let sum = 0;
  for (const value of thumb) sum += value;
  const mean = sum / thumb.length;
  let variance = 0;
  for (const value of thumb) {
    const delta = value - mean;
    variance += delta * delta;
  }
  return variance / thumb.length;
}

export function buildTextureSignature(
  cell: Buffer,
  tileSize: number,
  kind: TextureKind,
  options: DedupOptions = {},
): TextureSignature {
  const settings = optionsOf(options);
  const size = Math.min(settings.thumbnailSize, tileSize);
  const thumb = grayThumb(cell, tileSize, size);
  return {
    kind,
    hash: createHash('sha256').update(cell).digest('hex'),
    thumb,
    thumbSize: size,
    histogram: histogram(cell, tileSize),
    phash: perceptualHash(thumb, size),
    variance: varianceOf(thumb),
  };
}

function histogramIntersection(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < a.length; index++) sum += Math.min(a[index]!, b[index]!);
  return sum;
}

function hammingDistance(a: bigint, b: bigint): number {
  let value = a ^ b;
  let count = 0;
  while (value !== 0n) {
    count += Number(value & 1n);
    value >>= 1n;
  }
  return count;
}

function ssimAt(a: Float32Array, b: Float32Array, size: number, dx: number, dy: number): number {
  const x0 = Math.max(0, dx);
  const x1 = Math.min(size, size + dx);
  const y0 = Math.max(0, dy);
  const y1 = Math.min(size, size + dy);
  const width = x1 - x0;
  const height = y1 - y0;
  if (width <= 0 || height <= 0) return -1;
  const C1 = 6.5025;
  const C2 = 58.5225;
  let sumA = 0;
  let sumB = 0;
  let sumAA = 0;
  let sumBB = 0;
  let sumAB = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const aValue = a[(y - dy) * size + (x - dx)]!;
      const bValue = b[y * size + x]!;
      sumA += aValue;
      sumB += bValue;
      sumAA += aValue * aValue;
      sumBB += bValue * bValue;
      sumAB += aValue * bValue;
      count++;
    }
  }
  const meanA = sumA / count;
  const meanB = sumB / count;
  const varA = sumAA / count - meanA * meanA;
  const varB = sumBB / count - meanB * meanB;
  const covariance = sumAB / count - meanA * meanB;
  return (
    ((2 * meanA * meanB + C1) * (2 * covariance + C2)) /
    ((meanA * meanA + meanB * meanB + C1) * (varA + varB + C2))
  );
}

function maxSsim(a: Float32Array, b: Float32Array, size: number, shift: number): number {
  let best = -1;
  for (let dy = -shift; dy <= shift; dy++) {
    for (let dx = -shift; dx <= shift; dx++) {
      const value = ssimAt(a, b, size, dx, dy);
      if (value > best) best = value;
    }
  }
  return best;
}

export function textureSimilarity(
  a: TextureSignature,
  b: TextureSignature,
  tileSize: number,
  options: DedupOptions = {},
): TextureSimilarity {
  const settings = optionsOf(options);
  if (a.kind !== b.kind) {
    return { same: false, ssim: 0, histogram: 0, phashDistance: 64 };
  }
  const histogram = histogramIntersection(a.histogram, b.histogram);
  if (histogram < settings.histogramThreshold) {
    return { same: false, ssim: 0, histogram, phashDistance: 64 };
  }
  const phashDistance = hammingDistance(a.phash, b.phash);
  if (phashDistance > settings.phashThreshold) {
    return { same: false, ssim: 0, histogram, phashDistance };
  }
  const shift = Math.max(
    0,
    Math.round((settings.maxShiftPx * a.thumbSize) / Math.max(1, tileSize)),
  );
  const ssim = maxSsim(a.thumb, b.thumb, a.thumbSize, shift);
  const same =
    ssim >= settings.ssimThreshold ||
    (settings.allowBonus &&
      histogram >= settings.bonusHistogramThreshold &&
      ssim >= settings.bonusSsimThreshold);
  return { same, ssim, histogram, phashDistance };
}

function representativeForCluster(
  members: number[],
  signatures: TextureSignature[],
): number {
  const counts = new Map<string, { count: number; first: number }>();
  for (const index of members) {
    const signature = signatures[index]!;
    const existing = counts.get(signature.hash);
    if (existing) existing.count++;
    else counts.set(signature.hash, { count: 1, first: index });
  }
  let best = members[0]!;
  let bestCount = 0;
  for (const entry of counts.values()) {
    if (entry.count > bestCount) {
      best = entry.first;
      bestCount = entry.count;
    }
  }
  return best;
}

export function clusterTextureCells(
  cells: Buffer[],
  kinds: TextureKind[],
  tileSize: number,
  options: DedupOptions = {},
): TextureClusterResult {
  if (cells.length !== kinds.length) {
    throw new Error('cells and kinds must have the same length');
  }
  const settings = optionsOf(options);
  const signatures = cells.map((cell, index) =>
    buildTextureSignature(cell, tileSize, kinds[index]!, options),
  );
  const parent = signatures.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[index] !== root) {
      const next = parent[index]!;
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };

  let pairsCompared = 0;
  if (options.enabled === false) {
    const byHash = new Map<string, number>();
    for (let index = 0; index < signatures.length; index++) {
      const hash = signatures[index]!.hash;
      const existing = byHash.get(hash);
      if (existing === undefined) byHash.set(hash, index);
      else union(existing, index);
    }
  } else {
    for (let i = 0; i < signatures.length; i++) {
      for (let j = i + 1; j < signatures.length; j++) {
        if (signatures[i]!.kind !== signatures[j]!.kind) continue;
        pairsCompared++;
        if (textureSimilarity(signatures[i]!, signatures[j]!, tileSize, options).same) {
          union(i, j);
        }
      }
    }
  }

  const buildClusters = (): {
    clusters: number[];
    representativeIndices: number[];
    representativeHashes: string[];
    auditPairs: number;
  } => {
    const rootToCluster = new Map<number, number>();
    const membersByCluster: number[][] = [];
    const clusters = new Array<number>(signatures.length).fill(-1);
    for (let index = 0; index < signatures.length; index++) {
      const root = find(index);
      let cluster = rootToCluster.get(root);
      if (cluster === undefined) {
        cluster = membersByCluster.length;
        rootToCluster.set(root, cluster);
        membersByCluster.push([]);
      }
      clusters[index] = cluster;
      membersByCluster[cluster]!.push(index);
    }
    const representativeIndices: number[] = [];
    const representativeHashes: string[] = [];
    for (const members of membersByCluster) {
      const representative = representativeForCluster(members, signatures);
      representativeIndices.push(representative);
      representativeHashes.push(signatures[representative]!.hash);
    }
    let auditPairs = 0;
    if (options.enabled !== false) {
      for (let i = 0; i < representativeIndices.length; i++) {
        for (let j = i + 1; j < representativeIndices.length; j++) {
          const a = signatures[representativeIndices[i]!]!;
          const b = signatures[representativeIndices[j]!]!;
          if (textureSimilarity(a, b, tileSize, options).same) auditPairs++;
        }
      }
    }
    return { clusters, representativeIndices, representativeHashes, auditPairs };
  };

  let result = buildClusters();
  if (options.enabled !== false) {
    for (let guard = 0; guard < signatures.length && result.auditPairs > 0; guard++) {
      for (let i = 0; i < result.representativeIndices.length; i++) {
        for (let j = i + 1; j < result.representativeIndices.length; j++) {
          const a = signatures[result.representativeIndices[i]!]!;
          const b = signatures[result.representativeIndices[j]!]!;
          if (textureSimilarity(a, b, tileSize, options).same) {
            union(result.representativeIndices[i]!, result.representativeIndices[j]!);
          }
        }
      }
      result = buildClusters();
    }
  }

  return {
    clusters: result.clusters,
    representativeIndices: result.representativeIndices,
    representativeHashes: result.representativeHashes,
    merged: signatures.length - result.representativeIndices.length,
    auditPairs: result.auditPairs,
    pairsCompared,
  };
}
