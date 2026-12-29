/**
 * Height of a pitched roof above the building base, for any point of its footprint.
 * Mirrors the roof volumes of `src/lib/tileGeometryBuilder.ts`, so the shade computed for a walk
 * matches the shadow drawn on the 3D map (checked by `tests/shadowParity.test.ts`).
 */
export interface RoofSpec {
  /** Closed or open ring in local meters (x = East, y = North) */
  ring: readonly (readonly [number, number])[];
  /** RoofShapeCode */
  shape: number;
  /** Total height, ridge included */
  totalH: number;
  roofH: number;
  /** Down-slope compass degrees, -1 = along the longest side, -2 = across it */
  directionDeg: number;
}

export type RoofHeightFn = (x: number, y: number) => number;

const MANSARD_INSET = 0.22;
const COMPLEX_HIP_INSET = 0.72;

/** 0 at the centroid, 1 on the footprint boundary, following the fan of triangles used to draw the roof */
function radialGauge(xs: number[], ys: number[], cx: number, cy: number): (x: number, y: number) => number {
  const n = xs.length;
  return (x, y) => {
    let gauge = 0;
    const px = x - cx;
    const py = y - cy;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = xs[i] - cx;
      const ay = ys[i] - cy;
      const bx = xs[j] - cx;
      const by = ys[j] - cy;
      const det = ax * by - ay * bx;
      if (Math.abs(det) < 1e-9) continue;
      const s = (px * by - py * bx) / det;
      const t = (ax * py - ay * px) / det;
      if (s < -1e-6 || t < -1e-6) continue;
      if (s + t > gauge) gauge = s + t;
    }
    return Math.min(1, gauge);
  };
}

export function createRoofHeightFn(spec: RoofSpec): RoofHeightFn {
  const { shape, totalH, roofH, directionDeg } = spec;
  if (shape === 0 || roofH <= 0.2) return () => totalH;

  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of spec.ring) {
    const last = xs.length - 1;
    if (last >= 0 && Math.abs(xs[last] - x) < 1e-4 && Math.abs(ys[last] - y) < 1e-4) continue;
    xs.push(x);
    ys.push(y);
  }
  while (
    xs.length > 2 &&
    Math.abs(xs[0] - xs[xs.length - 1]) < 1e-4 &&
    Math.abs(ys[0] - ys[ys.length - 1]) < 1e-4
  ) {
    xs.pop();
    ys.pop();
  }
  const n = xs.length;
  if (n < 3) return () => totalH;

  const eaveH = totalH - roofH;

  // Ridge axis u, and v across it
  let ux = 1;
  let uy = 0;
  if (directionDeg >= 0) {
    const rad = (directionDeg * Math.PI) / 180;
    ux = Math.cos(rad);
    uy = -Math.sin(rad);
  } else {
    let best = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const dx = xs[j] - xs[i];
      const dy = ys[j] - ys[i];
      const len = Math.hypot(dx, dy);
      // Tolerance: equal opposite sides must not flip the axis with the ring direction
      if (len > best + 1e-6) {
        best = len;
        ux = dx / len;
        uy = dy / len;
      }
    }
    if (directionDeg === -2) [ux, uy] = [-uy, ux];
  }
  const vx = uy;
  const vy = -ux;

  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < n; i++) {
    const u = xs[i] * ux + ys[i] * uy;
    const v = xs[i] * vx + ys[i] * vy;
    uMin = Math.min(uMin, u);
    uMax = Math.max(uMax, u);
    vMin = Math.min(vMin, v);
    vMax = Math.max(vMax, v);
  }
  const vMid = (vMin + vMax) / 2;
  const vHalf = Math.max(0.25, (vMax - vMin) / 2);
  const across = (x: number, y: number) => Math.min(1, Math.abs(x * vx + y * vy - vMid) / vHalf);

  if (shape === 2) return (x, y) => eaveH + roofH * (1 - across(x, y));
  if (shape === 7) return (x, y) => eaveH + roofH * Math.sqrt(1 - across(x, y) ** 2);
  if (shape === 5) {
    const vSpan = Math.max(0.25, vMax - vMin);
    return (x, y) =>
      eaveH + roofH * Math.min(1, Math.max(0, (x * vx + y * vy - vMin) / vSpan));
  }

  let area2 = 0;
  let cx = 0;
  let cy = 0;
  let turns = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const k = (i + 2) % n;
    const cross = xs[i] * ys[j] - xs[j] * ys[i];
    area2 += cross;
    cx += (xs[i] + xs[j]) * cross;
    cy += (ys[i] + ys[j]) * cross;
    const turn = (xs[j] - xs[i]) * (ys[k] - ys[j]) - (ys[j] - ys[i]) * (xs[k] - xs[j]);
    if (Math.abs(turn) > 0.25) turns |= turn > 0 ? 1 : 2;
  }
  if (Math.abs(area2) < 1e-6) return () => totalH;
  cx /= 3 * area2;
  cy /= 3 * area2;

  if (shape === 3 && n <= 8 && turns !== 3 && uMax - uMin > 1 && vMax - vMin > 1) {
    const hip = Math.min((uMax - uMin) * 0.45, (vMax - vMin) * 0.48);
    return (x, y) => {
      const u = x * ux + y * uy;
      const rise = Math.min(1 - across(x, y), (u - uMin) / hip, (uMax - u) / hip);
      return eaveH + roofH * Math.min(1, Math.max(0, rise));
    };
  }

  const gauge = radialGauge(xs, ys, cx, cy);
  if (shape === 4) return (x, y) => eaveH + roofH * Math.sqrt(1 - gauge(x, y) ** 2);
  const inset = shape === 6 ? MANSARD_INSET : shape === 3 ? COMPLEX_HIP_INSET : 1;
  return (x, y) => eaveH + roofH * Math.min(1, (1 - gauge(x, y)) / inset);
}
