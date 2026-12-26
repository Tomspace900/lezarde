import type { RouteLoop } from '../../shared/types';

export interface SmoothedRoutePoint {
  lon: number;
  lat: number;
  distM: number;
  r: number;
  g: number;
  b: number;
  /** 0 on streets, 1 in parks and woods */
  green: number;
}

export interface SmoothedRouteResult {
  points: SmoothedRoutePoint[];
  totalLengthM: number;
  isClosed: boolean;
}

const COLOR_SUN: readonly [number, number, number] = [0xe8 / 255, 0x92 / 255, 0x1a / 255]; // #E8921A
const COLOR_GREENERY: readonly [number, number, number] = [0x6b / 255, 0x9a / 255, 0x7c / 255]; // #6B9A7C
const COLOR_STREET: readonly [number, number, number] = [1, 1, 1];
const COLOR_SHADE: readonly [number, number, number] = [0x4a / 255, 0x5d / 255, 0x73 / 255]; // #4A5D73

interface RouteSample {
  x: number;
  y: number;
  r: number;
  g: number;
  b: number;
  /** 0 on streets, 1 in parks and woods */
  green: number;
}

const SAMPLE_STEP_M = 1.5;
/** Rounds a right-angle corner by about 2.5 m, and irons out the small jogs of street crossings */
const CURVE_RADIUS_M = 12;
const COLOR_BLEND_RADIUS_M = 8;
const MAX_POINT_GAP_M = 4;
const MAX_TURN_RAD = 0.05;

/** Weights by distance in samples: 1 at the center, 0 at `radiusM`. */
function raisedCosineWeights(radiusM: number, stepM: number, sampleCount: number): number[] {
  const reach = Math.min(Math.floor(radiusM / stepM), Math.floor((sampleCount - 1) / 2));
  return Array.from({ length: reach + 1 }, (_, k) => 0.5 * (1 + Math.cos((Math.PI * k * stepM) / radiusM)));
}

function weightedMean(
  samples: RouteSample[],
  center: number,
  weights: number[],
  wrap: boolean,
  maxReach: number,
  read: (sample: RouteSample) => number[]
): number[] {
  const n = samples.length;
  const sums = read(samples[center]);
  let total = 1;
  const reach = Math.min(weights.length - 1, maxReach);
  for (let k = -reach; k <= reach; k++) {
    const j = wrap ? (center + k + n) % n : center + k;
    if (k === 0 || j < 0 || j >= n) continue;
    const weight = weights[Math.abs(k)];
    read(samples[j]).forEach((v, c) => (sums[c] += v * weight));
    total += weight;
  }
  return sums.map((v) => v / total);
}

/** Base layer under the sun / shade line: white on streets, green in parks and woods. */
export function routeBaseColor(green: number): [number, number, number] {
  return [
    COLOR_STREET[0] + (COLOR_GREENERY[0] - COLOR_STREET[0]) * green,
    COLOR_STREET[1] + (COLOR_GREENERY[1] - COLOR_STREET[1]) * green,
    COLOR_STREET[2] + (COLOR_GREENERY[2] - COLOR_STREET[2]) * green,
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const cr = Math.max(0, Math.min(255, Math.round(r * 255)));
  const cg = Math.max(0, Math.min(255, Math.round(g * 255)));
  const cb = Math.max(0, Math.min(255, Math.round(b * 255)));
  return `#${cr.toString(16).padStart(2, '0')}${cg.toString(16).padStart(2, '0')}${cb.toString(16).padStart(2, '0')}`;
}

/**
 * Turns a segmented walk loop into a single continuous polyline with:
 *  1. Resampling at a constant step.
 *  2. Position smoothing along the path: straight streets stay exact, corners become even curves.
 *  3. Color blending along the path (~16 m window) so sun / shade and greenery changes melt softly.
 */
export function buildSmoothedRoute(loop: RouteLoop): SmoothedRouteResult {
  const segs = loop.segments;
  if (!segs || segs.length === 0) {
    return { points: [], totalLengthM: 0, isClosed: false };
  }

  // Reference equirectangular meter projection around the first coordinate
  let refLat = 0;
  let refLon = 0;
  let foundRef = false;
  for (const s of segs) {
    if (s.coords && s.coords.length > 0) {
      refLon = s.coords[0][0];
      refLat = s.coords[0][1];
      foundRef = true;
      break;
    }
  }
  if (!foundRef) return { points: [], totalLengthM: 0, isClosed: false };

  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos((refLat * Math.PI) / 180);
  const toXY = (lon: number, lat: number): [number, number] => [
    (lon - refLon) * mPerDegLon,
    (lat - refLat) * mPerDegLat,
  ];
  const toLonLat = (x: number, y: number): [number, number] => [
    refLon + x / mPerDegLon,
    refLat + y / mPerDegLat,
  ];

  // 1. Flatten segments into an ordered list of local-meter vertices carrying raw segment color
  const raw: RouteSample[] = [];
  for (const seg of segs) {
    const coords = seg.coords;
    if (!coords || coords.length < 2) continue;
    const [r, g, b] = seg.inSun ? COLOR_SUN : COLOR_SHADE;
    const green = seg.inGreenery ? 1 : 0;
    for (let i = 0; i < coords.length; i++) {
      const [lon, lat] = coords[i];
      const [x, y] = toXY(lon, lat);
      const prev = raw[raw.length - 1];
      if (prev && Math.hypot(x - prev.x, y - prev.y) < 0.35) {
        // Keep the incoming segment's color on the shared vertex if it's the start of a new segment
        continue;
      }
      raw.push({ x, y, r, g, b, green });
    }
  }

  if (raw.length < 2) {
    return { points: [], totalLengthM: 0, isClosed: false };
  }

  // Detect closed loop (start ~ end within 15 m)
  const endDist = Math.hypot(
    raw[raw.length - 1].x - raw[0].x,
    raw[raw.length - 1].y - raw[0].y
  );
  const isClosed = raw.length >= 4 && endDist < 15;
  if (isClosed && endDist < 0.5) {
    raw.pop();
  }

  // 2. Resample at a constant step, so the smoothing below weighs both sides of a corner equally
  const path = isClosed ? [...raw, raw[0]] : raw;
  let rawLengthM = 0;
  for (let i = 1; i < path.length; i++) {
    rawLengthM += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
  }
  if (rawLengthM < 0.5) return { points: [], totalLengthM: 0, isClosed: false };
  const stepCount = Math.max(2, Math.ceil(rawLengthM / SAMPLE_STEP_M));
  const step = rawLengthM / stepCount;
  const samples: RouteSample[] = [];
  let segEnd = 1;
  let segStartM = 0;
  // A closed loop leaves out its last sample, which is the first one again
  const sampleCount = isClosed ? stepCount : stepCount + 1;
  for (let i = 0; i < sampleCount; i++) {
    const distM = i * step;
    let from = path[segEnd - 1];
    let to = path[segEnd];
    let segLen = Math.hypot(to.x - from.x, to.y - from.y);
    while (segEnd < path.length - 1 && distM > segStartM + segLen) {
      segStartM += segLen;
      segEnd++;
      from = to;
      to = path[segEnd];
      segLen = Math.hypot(to.x - from.x, to.y - from.y);
    }
    const t = segLen > 0 ? Math.min(1, (distM - segStartM) / segLen) : 1;
    samples.push({
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      r: to.r,
      g: to.g,
      b: to.b,
      green: to.green,
    });
  }

  // 3. Smooth positions, then colors, along the path
  const curveWeights = raisedCosineWeights(CURVE_RADIUS_M, step, sampleCount);
  const colorWeights = raisedCosineWeights(COLOR_BLEND_RADIUS_M, step, sampleCount);
  const smooth = samples.map((_, i): RouteSample => {
    // Shrinking the window near the ends of an open route keeps its start and arrival in place
    const curveReach = isClosed ? Infinity : Math.min(i, sampleCount - 1 - i);
    const [x, y] = weightedMean(samples, i, curveWeights, isClosed, curveReach, (p) => [p.x, p.y]);
    const [r, g, b, green] = weightedMean(samples, i, colorWeights, isClosed, Infinity, (p) => [
      p.r,
      p.g,
      p.b,
      p.green,
    ]);
    return { x, y, r, g, b, green };
  });
  if (isClosed) smooth.push(smooth[0]);

  // 4. Straight, single-color stretches need few points: keep the detail for curves and blends
  const points: SmoothedRoutePoint[] = [];
  let totalLengthM = 0;
  let keptDistM = 0;
  let keptHeading = 0;
  for (let i = 0; i < smooth.length; i++) {
    const p = smooth[i];
    if (i > 0) totalLengthM += Math.hypot(p.x - smooth[i - 1].x, p.y - smooth[i - 1].y);
    const next = smooth[i + 1];
    if (i > 0 && next) {
      const heading = Math.atan2(next.y - p.y, next.x - p.x);
      const turn = Math.abs(Math.atan2(Math.sin(heading - keptHeading), Math.cos(heading - keptHeading)));
      const last = points[points.length - 1];
      const blending = Math.abs(p.r - last.r) + Math.abs(p.green - last.green) > 0.02;
      if (turn < MAX_TURN_RAD && !blending && totalLengthM - keptDistM < MAX_POINT_GAP_M) continue;
      keptHeading = heading;
    } else if (next) {
      keptHeading = Math.atan2(next.y - p.y, next.x - p.x);
    }
    const [lon, lat] = toLonLat(p.x, p.y);
    points.push({ lon, lat, distM: totalLengthM, r: p.r, g: p.g, b: p.b, green: p.green });
    keptDistM = totalLengthM;
  }

  return { points, totalLengthM, isClosed };
}

/**
 * Builds a single smoothed GeoJSON LineString + MapLibre `line-gradient` expressions (line and base)
 * for crisp 2D / zoomed-out rendering with rounded turns and smooth color transitions.
 */
export function buildMapLibreSmoothRoute(loop: RouteLoop): {
  featureCollection: GeoJSON.FeatureCollection;
  lineGradient: unknown[] | null;
  baseGradient: unknown[] | null;
} {
  const smoothed = buildSmoothedRoute(loop);
  if (smoothed.points.length < 2 || smoothed.totalLengthM <= 0) {
    return {
      featureCollection: { type: 'FeatureCollection', features: [] },
      lineGradient: null,
      baseGradient: null,
    };
  }

  const coords: [number, number][] = smoothed.points.map((p) => [p.lon, p.lat]);
  const featureCollection: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { loopId: loop.id },
        geometry: {
          type: 'LineString',
          coordinates: coords,
        },
      },
    ],
  };

  return {
    featureCollection,
    lineGradient: buildLineGradient(smoothed, (p) => rgbToHex(p.r, p.g, p.b)),
    baseGradient: buildLineGradient(smoothed, (p) => rgbToHex(...routeBaseColor(p.green))),
  };
}

/** `line-gradient` with a stop only where the color changes, so long routes keep every transition. */
function buildLineGradient(
  { points, totalLengthM }: SmoothedRouteResult,
  colorOf: (p: SmoothedRoutePoint) => string
): unknown[] {
  const colors = points.map(colorOf);
  const last = points.length - 1;
  const expr: unknown[] = ['interpolate', ['linear'], ['line-progress'], 0, colors[0]];
  let lastProgress = 0;
  for (let i = 1; i < last; i++) {
    if (colors[i] === colors[i - 1] && colors[i] === colors[i + 1]) continue;
    const progress = Number((points[i].distM / totalLengthM).toFixed(5));
    if (progress <= lastProgress || progress >= 1) continue;
    expr.push(progress, colors[i]);
    lastProgress = progress;
  }
  expr.push(1, colors[last]);
  return expr;
}

export interface RouteSamplePose {
  lon: number;
  lat: number;
  bearingDeg: number;
  green: number;
}

export interface DirectionChevronSample extends RouteSamplePose {
  isMidpoint: boolean;
}

function approxRouteDistM(a: { lon: number; lat: number }, b: { lon: number; lat: number }): number {
  const meanLatRad = (((a.lat + b.lat) * 0.5) * Math.PI) / 180;
  const dy = (b.lat - a.lat) * 111_320;
  const dx = (b.lon - a.lon) * 111_320 * Math.cos(meanLatRad);
  return Math.hypot(dx, dy);
}

function interpolateSmoothedPoint(
  { points, totalLengthM, isClosed }: SmoothedRouteResult,
  rawDistM: number
): { lon: number; lat: number; green: number } {
  const d = isClosed
    ? ((rawDistM % totalLengthM) + totalLengthM) % totalLengthM
    : Math.max(0, Math.min(totalLengthM, rawDistM));

  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].distM <= d) lo = mid;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[hi];
  const span = b.distM - a.distM;
  const t = span > 1e-6 ? Math.max(0, Math.min(1, (d - a.distM) / span)) : 0;
  return {
    lon: a.lon + (b.lon - a.lon) * t,
    lat: a.lat + (b.lat - a.lat) * t,
    green: a.green + (b.green - a.green) * t,
  };
}

/**
 * Samples a position, forward compass bearing (0 = North, clockwise), and greenery blend
 * (`0` street .. `1` park/wood) at `distM` along a smoothed route.
 */
export function sampleSmoothedRouteAt(
  smoothed: SmoothedRouteResult,
  distM: number,
  lookAheadM = 14
): RouteSamplePose | null {
  if (smoothed.points.length < 2 || smoothed.totalLengthM <= 0) return null;

  const p0 = interpolateSmoothedPoint(smoothed, distM);
  const clampedLook = Math.max(2, lookAheadM);
  const p1 = smoothed.isClosed
    ? interpolateSmoothedPoint(smoothed, distM + clampedLook)
    : distM + clampedLook <= smoothed.totalLengthM
      ? interpolateSmoothedPoint(smoothed, distM + clampedLook)
      : interpolateSmoothedPoint(smoothed, Math.max(0, distM - clampedLook));

  const usingBackward = !smoothed.isClosed && distM + clampedLook > smoothed.totalLengthM;
  const meanLatRad = (((p0.lat + p1.lat) * 0.5) * Math.PI) / 180;
  const dEast = (usingBackward ? p0.lon - p1.lon : p1.lon - p0.lon) * 111_320 * Math.cos(meanLatRad);
  const dNorth = (usingBackward ? p0.lat - p1.lat : p1.lat - p0.lat) * 111_320;
  const bearingDeg = ((Math.atan2(dEast, dNorth) * 180) / Math.PI + 360) % 360;

  return { lon: p0.lon, lat: p0.lat, bearingDeg, green: p0.green };
}

const HORIZON_OFFSETS = [25, 60, 100, 145];
const HORIZON_WEIGHTS = [0.35, 0.3, 0.22, 0.13];

/**
 * Vector-weighted forward compass bearing averaging 25–145 m ahead along a smoothed route
 * so chase cameras turn smoothly before tight corners.
 */
export function computeHorizonBearing(
  smoothed: SmoothedRouteResult,
  distM: number,
  fallbackBearingDeg = 0
): number {
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < HORIZON_OFFSETS.length; i++) {
    const s = sampleSmoothedRouteAt(smoothed, distM + HORIZON_OFFSETS[i], 45);
    if (!s) continue;
    const rad = (s.bearingDeg * Math.PI) / 180;
    sx += Math.sin(rad) * HORIZON_WEIGHTS[i];
    sy += Math.cos(rad) * HORIZON_WEIGHTS[i];
  }
  if (sx === 0 && sy === 0) return fallbackBearingDeg;
  return ((Math.atan2(sx, sy) * 180) / Math.PI + 360) % 360;
}

export interface SmoothedRouteProjection {
  distM: number;
  offTrackM: number;
  green: number;
  tangentBearingDeg: number;
  horizonBearingDeg: number;
}

/**
 * Projects a lat/lon point onto the nearest segment of a smoothed route.
 * When `hintDistM` is supplied, prefers a forward window (`[-60, +350]` m) if within 45 m
 * so closed loops and out-and-back stems stay locked to the walker's current pass.
 */
export function projectPointOntoSmoothedRoute(
  smoothed: SmoothedRouteResult,
  lat: number,
  lon: number,
  hintDistM?: number
): SmoothedRouteProjection | null {
  const { points, totalLengthM, isClosed } = smoothed;
  if (points.length < 2 || totalLengthM <= 0) return null;

  const cosLat = Math.max(0.05, Math.cos((lat * Math.PI) / 180));
  const mPerLon = 111_320 * cosLat;
  const mPerLat = 111_320;

  let bestGlobal = { distM: 0, offTrackM: Infinity, green: 0 };
  let bestWindow = { distM: 0, offTrackM: Infinity, green: 0, score: Infinity };

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const ax = (a.lon - lon) * mPerLon;
    const ay = (a.lat - lat) * mPerLat;
    const bx = (b.lon - lon) * mPerLon;
    const by = (b.lat - lat) * mPerLat;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-8 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq)) : 0;
    const px = ax + dx * t;
    const py = ay + dy * t;
    const offTrackM = Math.hypot(px, py);
    const segDistM = a.distM + (b.distM - a.distM) * t;
    const green = a.green + (b.green - a.green) * t;

    if (offTrackM < bestGlobal.offTrackM) {
      bestGlobal = { distM: segDistM, offTrackM, green };
    }

    if (hintDistM !== undefined && Number.isFinite(hintDistM)) {
      let delta = segDistM - hintDistM;
      if (isClosed) {
        if (delta < -totalLengthM / 2) delta += totalLengthM;
        else if (delta > totalLengthM / 2) delta -= totalLengthM;
      }
      if (delta >= -60 && delta <= 350) {
        // Tie-break near-overlapping outgoing/return stems toward the walker's current pass
        const score = offTrackM + 0.02 * Math.abs(delta);
        if (score < bestWindow.score) {
          bestWindow = { distM: segDistM, offTrackM, green, score };
        }
      }
    }
  }

  const best = bestWindow.offTrackM <= 45 ? bestWindow : bestGlobal;
  const tangentBearingDeg = sampleSmoothedRouteAt(smoothed, best.distM, 14)?.bearingDeg ?? 0;
  const horizonBearingDeg = computeHorizonBearing(smoothed, best.distM, tangentBearingDeg);

  return {
    distM: best.distM,
    offTrackM: best.offTrackM,
    green: best.green,
    tangentBearingDeg,
    horizonBearingDeg,
  };
}

/**
 * Computes subtle route direction chevrons: 1 departure chevron placed past any shared start stem,
 * plus 1 smaller midpoint chevron on longer routes (>= 1.5 km).
 */
export function computeDirectionChevronSamples(
  smoothed: SmoothedRouteResult
): DirectionChevronSample[] {
  const { totalLengthM, isClosed, points } = smoothed;
  if (points.length < 2 || totalLengthM < 80) return [];

  const startPt = points[0];
  const endPt = points[points.length - 1];
  const scanStart = Math.min(45, totalLengthM * 0.12);
  const scanEnd = Math.min(180, totalLengthM * 0.35);

  let depDist = Math.min(45, totalLengthM * 0.15);
  let foundClear = false;
  for (let d = scanStart; d <= scanEnd; d += 15) {
    const candidate = sampleSmoothedRouteAt(smoothed, d, 14);
    if (!candidate) continue;
    if (!isClosed) {
      depDist = d;
      foundClear = true;
      break;
    }
    const opposite = sampleSmoothedRouteAt(smoothed, totalLengthM - d, 14);
    if (opposite && approxRouteDistM(candidate, opposite) > 22) {
      depDist = d;
      foundClear = true;
      break;
    }
  }
  if (!foundClear) {
    depDist = Math.min(45, totalLengthM * 0.15);
  }

  const samples: DirectionChevronSample[] = [];
  const dep = sampleSmoothedRouteAt(smoothed, depDist, 14);
  if (dep) {
    samples.push({ ...dep, isMidpoint: false });
  }

  if (totalLengthM >= 1500) {
    const mid = sampleSmoothedRouteAt(smoothed, totalLengthM * 0.5, 14);
    if (
      mid &&
      approxRouteDistM(mid, startPt) >= 30 &&
      approxRouteDistM(mid, endPt) >= 30 &&
      (!dep || approxRouteDistM(mid, dep) >= 30)
    ) {
      samples.push({ ...mid, isMidpoint: true });
    }
  }

  return samples;
}
