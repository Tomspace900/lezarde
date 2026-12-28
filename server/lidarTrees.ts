/**
 * Finds individual trees in a height-above-ground raster: a tree top is a vegetation pixel higher
 * than its neighbourhood, and its crown is the set of canopy pixels closest to it.
 */
import type { HeightRaster, InfraredRaster } from './ignRasters.js';
import { ndviAt } from './ignRasters.js';

export interface DetectedTree {
  /** Pixel coordinates in the raster (row 0 = North) */
  px: number;
  py: number;
  heightM: number;
  radiusM: number;
}

const MIN_TREE_M = 3.5;
const MAX_TREE_M = 42;
const MIN_NDVI = 0.05;
const BASE_SPACING_M = 5;
const SPACING_GROWTH = 1.28;
const MIN_CROWN_M = 1.3;
const MAX_CROWN_M = 9;

const COVERAGE_BLOCK_PX = 16;
const MAX_UNMEASURED_GREENERY = 0.08;

/**
 * False when the LiDAR stops partway through the tile (borders, areas not published yet): greenery
 * then shows a height of exactly 0 over whole blocks, where measured lawns always carry some noise.
 */
export function coversWholeTile(height: HeightRaster, infrared: InfraredRaster): boolean {
  const { size, heightM } = height;
  let green = 0;
  let unmeasured = 0;
  for (let y0 = 0; y0 + COVERAGE_BLOCK_PX <= size; y0 += COVERAGE_BLOCK_PX) {
    for (let x0 = 0; x0 + COVERAGE_BLOCK_PX <= size; x0 += COVERAGE_BLOCK_PX) {
      let greenPixels = 0;
      let isMeasured = false;
      for (let y = y0; y < y0 + COVERAGE_BLOCK_PX; y++) {
        for (let x = x0; x < x0 + COVERAGE_BLOCK_PX; x++) {
          const i = y * size + x;
          if (heightM[i] !== 0) isMeasured = true;
          if (ndviAt(infrared, i) > MIN_NDVI) greenPixels++;
        }
      }
      if (greenPixels < (COVERAGE_BLOCK_PX * COVERAGE_BLOCK_PX) / 2) continue;
      green++;
      if (!isMeasured) unmeasured++;
    }
  }
  return unmeasured <= green * MAX_UNMEASURED_GREENERY;
}

/** `isExcluded` masks buildings and water (raster index) */
export function detectTrees(
  height: HeightRaster,
  infrared: InfraredRaster | null,
  isExcluded: (index: number) => boolean,
  metersPerPixel: number,
  /** Maximum trees per raster quadrant: denser canopies get fewer, wider crowns */
  maxPerQuadrant: number
): DetectedTree[] {
  const { size, heightM } = height;
  const canopy = new Float32Array(size * size);
  for (let i = 0; i < canopy.length; i++) {
    const h = heightM[i];
    if (h < MIN_TREE_M || h > MAX_TREE_M || isExcluded(i)) continue;
    if (infrared && ndviAt(infrared, i) < MIN_NDVI) continue;
    canopy[i] = h;
  }

  // 3x3 mean: one crown must not split into several noisy tops
  const smooth = new Float32Array(size * size);
  const tops: number[] = [];
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = y * size + x;
      if (canopy[i] === 0) continue;
      let sum = 0;
      let filled = 0;
      for (let dy = -size; dy <= size; dy += size) {
        for (let dx = -1; dx <= 1; dx++) {
          const v = canopy[i + dy + dx];
          sum += v;
          if (v > 0) filled++;
        }
      }
      // Isolated pixels are lamp posts, vehicles or façade noise
      if (filled >= 4) smooth[i] = sum / 9 + canopy[i] * 0.02;
    }
  }
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = y * size + x;
      const v = smooth[i];
      if (v === 0) continue;
      if (
        v >= smooth[i - 1] && v > smooth[i + 1] &&
        v >= smooth[i - size] && v > smooth[i + size] &&
        v >= smooth[i - size - 1] && v > smooth[i + size + 1] &&
        v >= smooth[i - size + 1] && v > smooth[i + size - 1]
      ) {
        tops.push(i);
      }
    }
  }
  tops.sort((a, b) => canopy[b] - canopy[a] || a - b);

  const half = size / 2;
  const quadrantOf = (i: number) => (i % size >= half ? 1 : 0) + (Math.floor(i / size) >= half ? 2 : 0);
  const kept: number[] = [];
  for (let quadrant = 0; quadrant < 4; quadrant++) {
    const candidates = tops.filter((i) => quadrantOf(i) === quadrant);
    for (let spacingM = BASE_SPACING_M; ; spacingM *= SPACING_GROWTH) {
      const picked = pickSpaced(candidates, size, spacingM / metersPerPixel);
      if (picked.length <= maxPerQuadrant) {
        kept.push(...picked);
        break;
      }
    }
  }

  return measureCrowns(kept, canopy, size, metersPerPixel);
}

/** Greedy selection, tallest first, at least `spacingPx` apart */
function pickSpaced(sorted: number[], size: number, spacingPx: number): number[] {
  const cell = Math.max(1, spacingPx);
  const cols = Math.ceil(size / cell) + 1;
  const grid = new Map<number, number[]>();
  const out: number[] = [];
  const minSq = spacingPx * spacingPx;
  next: for (const i of sorted) {
    const x = i % size;
    const y = Math.floor(i / size);
    const gx = Math.floor(x / cell);
    const gy = Math.floor(y / cell);
    for (let cy = gy - 1; cy <= gy + 1; cy++) {
      for (let cx = gx - 1; cx <= gx + 1; cx++) {
        for (const j of grid.get(cy * cols + cx) ?? []) {
          const dx = (j % size) - x;
          const dy = Math.floor(j / size) - y;
          if (dx * dx + dy * dy < minSq) continue next;
        }
      }
    }
    const key = gy * cols + gx;
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
    out.push(i);
  }
  return out;
}

function measureCrowns(
  tops: number[],
  canopy: Float32Array,
  size: number,
  metersPerPixel: number
): DetectedTree[] {
  const cell = MAX_CROWN_M / metersPerPixel;
  const cols = Math.ceil(size / cell) + 1;
  const grid = new Map<number, number[]>();
  tops.forEach((i, t) => {
    const key = Math.floor(Math.floor(i / size) / cell) * cols + Math.floor((i % size) / cell);
    const bucket = grid.get(key);
    if (bucket) bucket.push(t);
    else grid.set(key, [t]);
  });

  const area = new Uint32Array(tops.length);
  const maxSq = cell * cell;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const h = canopy[y * size + x];
      if (h === 0) continue;
      const gx = Math.floor(x / cell);
      const gy = Math.floor(y / cell);
      let owner = -1;
      let best = maxSq;
      for (let cy = gy - 1; cy <= gy + 1; cy++) {
        for (let cx = gx - 1; cx <= gx + 1; cx++) {
          const bucket = grid.get(cy * cols + cx);
          if (!bucket) continue;
          for (const t of bucket) {
            const dx = (tops[t] % size) - x;
            const dy = Math.floor(tops[t] / size) - y;
            const d = dx * dx + dy * dy;
            if (d < best) {
              best = d;
              owner = t;
            }
          }
        }
      }
      if (owner >= 0 && h > canopy[tops[owner]] * 0.35) area[owner]++;
    }
  }

  const out: DetectedTree[] = [];
  tops.forEach((i, t) => {
    const radiusM = Math.sqrt((area[t] * metersPerPixel * metersPerPixel) / Math.PI);
    if (radiusM < MIN_CROWN_M) return;
    out.push({
      px: i % size,
      py: Math.floor(i / size),
      heightM: canopy[i],
      radiusM: Math.min(MAX_CROWN_M, radiusM),
    });
  });
  return out;
}
