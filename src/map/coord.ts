import type { Calibration, CoordSpec, CoordType, Pos } from './types.ts';

const GRID_TYPES = new Set<CoordType>(['grid2d', 'isometric2d', 'hex2d']);
export function isGridType(type: CoordType): boolean {
  return GRID_TYPES.has(type);
}

export function isIntegerPos(pos: Pos): boolean {
  return Number.isInteger(pos[0]) && Number.isInteger(pos[1]);
}

export function inBounds(coord: CoordSpec | undefined, pos: Pos): boolean {
  if (!coord || !Array.isArray(coord.size)) return true;
  if (!Array.isArray(pos) || pos.length !== 2 || !pos.every(Number.isFinite)) return false;
  if (coord.type === 'graph2d') return true;
  if (isGridType(coord.type) && !isIntegerPos(pos)) return false;
  const [w, h] = coord.size;
  return pos[0] >= 0 && pos[1] >= 0 && pos[0] < w && pos[1] < h;
}

export function affineForward(matrix: number[], p: Pos): Pos {
  const [a = 0, b = 0, tx = 0, c = 0, d = 0, ty = 0] = matrix;
  return [a * p[0] + b * p[1] + tx, c * p[0] + d * p[1] + ty];
}

export function affineInverse(matrix: number[], p: Pos): Pos {
  const [a = 0, b = 0, tx = 0, c = 0, d = 0, ty = 0] = matrix;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-12) throw new Error('affine matrix is singular');
  const x = p[0] - tx;
  const y = p[1] - ty;
  return [(d * x - b * y) / det, (-c * x + a * y) / det];
}

export function homographyForward(matrix: number[], p: Pos): Pos {
  if (matrix.length !== 9) throw new Error('homography matrix must have 9 values');
  const [h11 = 0, h12 = 0, h13 = 0, h21 = 0, h22 = 0, h23 = 0, h31 = 0, h32 = 0, h33 = 1] = matrix;
  const w = h31 * p[0] + h32 * p[1] + h33;
  if (Math.abs(w) < 1e-12) throw new Error('homography maps point to infinity');
  return [(h11 * p[0] + h12 * p[1] + h13) / w, (h21 * p[0] + h22 * p[1] + h23) / w];
}

export function homographyInverse(matrix: number[], p: Pos): Pos {
  if (matrix.length !== 9) throw new Error('homography matrix must have 9 values');
  const inv = invert3(matrix);
  const [i11 = 0, i12 = 0, i13 = 0, i21 = 0, i22 = 0, i23 = 0, i31 = 0, i32 = 0, i33 = 1] = inv;
  const w = i31 * p[0] + i32 * p[1] + i33;
  if (Math.abs(w) < 1e-12) throw new Error('homography inverse maps point to infinity');
  return [(i11 * p[0] + i12 * p[1] + i13) / w, (i21 * p[0] + i22 * p[1] + i23) / w];
}

export function invert3(m: number[]): number[] {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0, i = 1] = m;
  const A = e * i - f * h;
  const B = f * g - d * i;
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) throw new Error('homography matrix is singular');
  const invDet = 1 / det;
  return [
    A * invDet,
    (c * h - b * i) * invDet,
    (b * f - c * e) * invDet,
    B * invDet,
    (a * i - c * g) * invDet,
    (c * d - a * f) * invDet,
    C * invDet,
    (b * g - a * h) * invDet,
    (a * e - b * d) * invDet,
  ];
}

export function gridToIso(p: Pos, tileW: number, tileH: number): Pos {
  return [((p[0] - p[1]) * tileW) / 2, ((p[0] + p[1]) * tileH) / 2];
}

export function isoToGrid(p: Pos, tileW: number, tileH: number): Pos {
  return [p[0] / tileW + p[1] / tileH, p[1] / tileH - p[0] / tileW];
}

export function hexDistance(a: Pos, b: Pos): number {
  const dq = a[0] - b[0];
  const dr = a[1] - b[1];
  const ds = -dq - dr;
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(ds)) / 2;
}

export function affineCalibration(
  tileWidth: number,
  tileHeight: number,
  origin: Pos,
  options: { rmse?: number; method?: Calibration['method'] } = {},
): Calibration {
  return {
    type: 'affine2d',
    matrix: [tileWidth, 0, origin[0], 0, tileHeight, origin[1]],
    rmse: options.rmse ?? 0,
    method: options.method ?? 'grid',
  };
}

export function calibrationFromGrid(grid: { tileSize: number; origin: Pos }): Calibration {
  return affineCalibration(grid.tileSize, grid.tileSize, grid.origin);
}

export function isMetricCalibration(cal: Calibration | undefined): boolean {
  return cal !== undefined && (cal.type === 'affine2d' || cal.type === 'homography3x3');
}

export function project(coord: CoordSpec, p: Pos): Pos {
  const cal = coord.calibration;
  if (cal && cal.type !== 'none') {
    return cal.type === 'homography3x3' ? homographyForward(cal.matrix, p) : affineForward(cal.matrix, p);
  }
  if (coord.type === 'isometric2d' && coord.screen) {
    return gridToIso(p, coord.screen[0] / coord.size[0], coord.screen[1] / coord.size[1]);
  }
  return [p[0], p[1]];
}

export function unproject(coord: CoordSpec, p: Pos): Pos {
  const cal = coord.calibration;
  if (cal && cal.type !== 'none') {
    return cal.type === 'homography3x3' ? homographyInverse(cal.matrix, p) : affineInverse(cal.matrix, p);
  }
  if (coord.type === 'isometric2d' && coord.screen) {
    return isoToGrid(p, coord.screen[0] / coord.size[0], coord.screen[1] / coord.size[1]);
  }
  return [p[0], p[1]];
}

export interface RoundTripStats {
  max: number;
  p95: number;
  samples: number;
}

function samplePoints(size: Pos, samples: number): Pos[] {
  const [w, h] = size;
  const points: Pos[] = [
    [0, 0],
    [w - 1, 0],
    [0, h - 1],
    [w - 1, h - 1],
  ];
  let seed = 0x9e3779b9;
  for (let i = 0; i < samples; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const x = seed % Math.max(1, w);
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const y = seed % Math.max(1, h);
    points.push([x, y]);
  }
  return points;
}

export function roundTripStats(coord: CoordSpec, samples = 1000): RoundTripStats {
  const hasCal = isMetricCalibration(coord.calibration);
  const hasIso = coord.type === 'isometric2d' && coord.screen !== undefined;
  if (!hasCal && !hasIso) return { max: 0, p95: 0, samples: 0 };

  const points = samplePoints(coord.size, Math.max(0, Math.floor(samples)));
  const errors: number[] = [];
  for (const p of points) {
    const back = unproject(coord, project(coord, p));
    errors.push(Math.hypot(back[0] - p[0], back[1] - p[1]));
  }
  errors.sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(errors.length * 0.95) - 1);
  return {
    max: errors[errors.length - 1] ?? 0,
    p95: errors[index] ?? 0,
    samples: points.length,
  };
}

export function maxRoundTripError(coord: CoordSpec, samples = 64): number {
  return roundTripStats(coord, samples).max;
}

export function validateCalibration(cal: Calibration | undefined): string[] {
  if (!cal || typeof cal !== 'object' || Array.isArray(cal)) {
    return ['calibration must be an object'];
  }
  const errors: string[] = [];
  if (!Array.isArray(cal.matrix)) {
    return ['calibration matrix must be an array'];
  }
  if (!cal.matrix.every(Number.isFinite)) errors.push('calibration matrix must contain finite numbers');
  const rmse = (cal as { rmse?: unknown }).rmse;
  if (typeof rmse !== 'number' || !Number.isFinite(rmse) || rmse < 0) {
    errors.push('calibration rmse must be a non-negative number');
  }
  if (cal.type === 'none') {
    if (cal.matrix.length !== 0) errors.push('none calibration must have an empty matrix');
    return errors;
  }
  if (cal.type === 'affine2d') {
    if (cal.matrix.length !== 6) {
      errors.push('affine2d matrix must have 6 values');
    } else {
      const [a = 0, b = 0, , c = 0, d = 0] = cal.matrix;
      if (Math.abs(a * d - b * c) < 1e-12) errors.push('affine2d matrix is singular');
    }
    return errors;
  }
  if (cal.type === 'homography3x3') {
    if (cal.matrix.length !== 9) {
      errors.push('homography3x3 matrix must have 9 values');
    } else {
      try {
        invert3(cal.matrix);
      } catch {
        errors.push('homography3x3 matrix is singular');
      }
    }
    return errors;
  }
  errors.push('calibration type must be affine2d|homography3x3|none');
  return errors;
}
