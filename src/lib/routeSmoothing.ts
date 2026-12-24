import type { RouteLoop } from '../../shared/types';

export interface SmoothedRoutePoint {
  lon: number;
  lat: number;
  distM: number;
  r: number;
  g: number;
  b: number;
}

export interface SmoothedRouteResult {
  points: SmoothedRoutePoint[];
  totalLengthM: number;
  isClosed: boolean;
}

const COLOR_SUN: readonly [number, number, number] = [0xe8 / 255, 0x92 / 255, 0x1a / 255]; // #E8921A
const COLOR_PARK: readonly [number, number, number] = [0x4d / 255, 0x7c / 255, 0x5f / 255]; // #4D7C5F
const COLOR_SHADE: readonly [number, number, number] = [0x4a / 255, 0x5d / 255, 0x73 / 255]; // #4A5D73

interface RawVertex {
  lon: number;
  lat: number;
  x: number;
  y: number;
  r: number;
  g: number;
  b: number;
}

interface MetricSample {
  x: number;
  y: number;
  lon: number;
  lat: number;
  distM: number;
  r: number;
  g: number;
  b: number;
}

function segmentColor(inSun: boolean, inGreenery: boolean): readonly [number, number, number] {
  if (inGreenery) return COLOR_PARK;
  if (inSun) return COLOR_SUN;
  return COLOR_SHADE;
}

function rgbToHex(r: number, g: number, b: number): string {
  const cr = Math.max(0, Math.min(255, Math.round(r * 255)));
  const cg = Math.max(0, Math.min(255, Math.round(g * 255)));
  const cb = Math.max(0, Math.min(255, Math.round(b * 255)));
  return `#${cr.toString(16).padStart(2, '0')}${cg.toString(16).padStart(2, '0')}${cb.toString(16).padStart(2, '0')}`;
}

/**
 * Turns a segmented walk loop into a single continuous polyline with:
 *  1. Distance-clamped quadratic Bézier corner fillets (keeps straight streets exact, rounds sharp turns).
 *  2. Fine resampling around Sun / Shade / Park color transitions.
 *  3. Smooth arc-length color blending (~14 m transition window) so color changes melt softly.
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
  const raw: RawVertex[] = [];
  for (const seg of segs) {
    const coords = seg.coords;
    if (!coords || coords.length < 2) continue;
    const [r, g, b] = segmentColor(seg.inSun, Boolean(seg.inGreenery));
    for (let i = 0; i < coords.length; i++) {
      const [lon, lat] = coords[i];
      const [x, y] = toXY(lon, lat);
      const prev = raw[raw.length - 1];
      if (prev && Math.hypot(x - prev.x, y - prev.y) < 0.35) {
        // Keep the incoming segment's color on the shared vertex if it's the start of a new segment
        continue;
      }
      raw.push({ lon, lat, x, y, r, g, b });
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

  // 2. Round corners with distance-clamped quadratic Bézier fillets (max fillet 6.5 m)
  const MAX_FILLET_M = 6.5;
  const FILLET_STEPS = 4;
  const filleted: RawVertex[] = [];
  const n = raw.length;

  for (let i = 0; i < n; i++) {
    const isEndpoint = !isClosed && (i === 0 || i === n - 1);
    const curr = raw[i];
    if (isEndpoint) {
      filleted.push(curr);
      continue;
    }

    const prev = raw[(i - 1 + n) % n];
    const next = raw[(i + 1) % n];

    const vInX = curr.x - prev.x;
    const vInY = curr.y - prev.y;
    const lenIn = Math.hypot(vInX, vInY);

    const vOutX = next.x - curr.x;
    const vOutY = next.y - curr.y;
    const lenOut = Math.hypot(vOutX, vOutY);

    if (lenIn < 0.8 || lenOut < 0.8) {
      filleted.push(curr);
      continue;
    }

    const uxIn = vInX / lenIn;
    const uyIn = vInY / lenIn;
    const uxOut = vOutX / lenOut;
    const uyOut = vOutY / lenOut;
    const dot = uxIn * uxOut + uyIn * uyOut;

    // Straight or near-straight continuation (> ~170°): keep original vertex
    if (dot > 0.985) {
      filleted.push(curr);
      continue;
    }

    // Clamp fillet offset so we never overlap neighboring fillets or cut away tight switchbacks
    const fillet = Math.min(MAX_FILLET_M, lenIn * 0.36, lenOut * 0.36);
    if (fillet < 0.6) {
      filleted.push(curr);
      continue;
    }

    const p0x = curr.x - uxIn * fillet;
    const p0y = curr.y - uyIn * fillet;
    const p2x = curr.x + uxOut * fillet;
    const p2y = curr.y + uyOut * fillet;

    for (let s = 0; s <= FILLET_STEPS; s++) {
      const t = s / FILLET_STEPS;
      const mt = 1 - t;
      const bx = mt * mt * p0x + 2 * mt * t * curr.x + t * t * p2x;
      const by = mt * mt * p0y + 2 * mt * t * curr.y + t * t * p2y;
      const [lon, lat] = toLonLat(bx, by);
      const r = prev.r * (1 - t) + next.r * t;
      const g = prev.g * (1 - t) + next.g * t;
      const b = prev.b * (1 - t) + next.b * t;
      const last = filleted[filleted.length - 1];
      if (!last || Math.hypot(bx - last.x, by - last.y) >= 0.25) {
        filleted.push({ lon, lat, x: bx, y: by, r, g, b });
      }
    }
  }

  if (isClosed && filleted.length >= 3) {
    filleted.push({ ...filleted[0] });
  }

  // 3. Subdivide segments <= 4 m so color transitions & terrain draping have smooth resolution
  const MAX_STEP_M = 4.0;
  const dense: MetricSample[] = [];
  let cumDist = 0;

  for (let i = 0; i < filleted.length; i++) {
    const cur = filleted[i];
    if (i === 0) {
      dense.push({
        x: cur.x,
        y: cur.y,
        lon: cur.lon,
        lat: cur.lat,
        distM: 0,
        r: cur.r,
        g: cur.g,
        b: cur.b,
      });
      continue;
    }
    const prev = filleted[i - 1];
    const segLen = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    if (segLen < 0.15) continue;
    const steps = Math.max(1, Math.ceil(segLen / MAX_STEP_M));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const x = prev.x + (cur.x - prev.x) * t;
      const y = prev.y + (cur.y - prev.y) * t;
      const [lon, lat] = s === steps ? [cur.lon, cur.lat] : toLonLat(x, y);
      cumDist += segLen / steps;
      dense.push({
        x,
        y,
        lon,
        lat,
        distM: cumDist,
        r: cur.r,
        g: cur.g,
        b: cur.b,
      });
    }
  }

  const totalLengthM = cumDist;
  if (dense.length < 2 || totalLengthM < 0.5) {
    return { points: [], totalLengthM: 0, isClosed: false };
  }

  // 4. Smooth color transitions along arc length using a raised-cosine kernel (radius = 8 m -> 16 m soft blend)
  const BLEND_RADIUS_M = 8.0;
  const m = dense.length;
  const points: SmoothedRoutePoint[] = new Array(m);

  for (let i = 0; i < m; i++) {
    const centerDist = dense[i].distM;
    let wSum = 0;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;

    // Scan backward within BLEND_RADIUS_M
    for (let j = i; j >= 0; j--) {
      const d = centerDist - dense[j].distM;
      if (d > BLEND_RADIUS_M) break;
      const w = 0.5 * (1 + Math.cos((Math.PI * d) / BLEND_RADIUS_M));
      wSum += w;
      rSum += dense[j].r * w;
      gSum += dense[j].g * w;
      bSum += dense[j].b * w;
    }

    // Scan forward within BLEND_RADIUS_M
    for (let j = i + 1; j < m; j++) {
      const d = dense[j].distM - centerDist;
      if (d > BLEND_RADIUS_M) break;
      const w = 0.5 * (1 + Math.cos((Math.PI * d) / BLEND_RADIUS_M));
      wSum += w;
      rSum += dense[j].r * w;
      gSum += dense[j].g * w;
      bSum += dense[j].b * w;
    }

    // Wrap around closed loops so start/end join has a seamless color blend too
    if (isClosed && totalLengthM > BLEND_RADIUS_M * 2) {
      if (centerDist < BLEND_RADIUS_M) {
        for (let j = m - 2; j >= 0; j--) {
          const d = centerDist + (totalLengthM - dense[j].distM);
          if (d > BLEND_RADIUS_M) break;
          const w = 0.5 * (1 + Math.cos((Math.PI * d) / BLEND_RADIUS_M));
          wSum += w;
          rSum += dense[j].r * w;
          gSum += dense[j].g * w;
          bSum += dense[j].b * w;
        }
      } else if (totalLengthM - centerDist < BLEND_RADIUS_M) {
        for (let j = 1; j < m; j++) {
          const d = totalLengthM - centerDist + dense[j].distM;
          if (d > BLEND_RADIUS_M) break;
          const w = 0.5 * (1 + Math.cos((Math.PI * d) / BLEND_RADIUS_M));
          wSum += w;
          rSum += dense[j].r * w;
          gSum += dense[j].g * w;
          bSum += dense[j].b * w;
        }
      }
    }

    const invW = wSum > 0 ? 1 / wSum : 1;
    points[i] = {
      lon: dense[i].lon,
      lat: dense[i].lat,
      distM: centerDist,
      r: rSum * invW,
      g: gSum * invW,
      b: bSum * invW,
    };
  }

  return { points, totalLengthM, isClosed };
}

/**
 * Builds a single smoothed GeoJSON LineString + MapLibre `line-gradient` expression
 * for crisp 2D / zoomed-out rendering with rounded turns and smooth color transitions.
 */
export function buildMapLibreSmoothRoute(loop: RouteLoop): {
  featureCollection: GeoJSON.FeatureCollection;
  lineGradient: unknown[] | null;
} {
  const smoothed = buildSmoothedRoute(loop);
  if (smoothed.points.length < 2 || smoothed.totalLengthM <= 0) {
    return {
      featureCollection: { type: 'FeatureCollection', features: [] },
      lineGradient: null,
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

  // Sample strictly ascending progress stops (max ~80 stops to keep MapLibre expression fast & crisp)
  const MAX_STOPS = 80;
  const step = Math.max(1, Math.floor((smoothed.points.length - 1) / (MAX_STOPS - 1)));
  const expr: unknown[] = ['interpolate', ['linear'], ['line-progress']];
  let lastProgress = -1;

  for (let i = 0; i < smoothed.points.length; i += step) {
    const p = smoothed.points[i];
    const progress = Math.max(0, Math.min(1, p.distM / smoothed.totalLengthM));
    if (progress <= lastProgress + 1e-4) continue;
    expr.push(Number(progress.toFixed(4)), rgbToHex(p.r, p.g, p.b));
    lastProgress = progress;
  }

  const lastPt = smoothed.points[smoothed.points.length - 1];
  if (lastProgress < 0.9999) {
    expr.push(1, rgbToHex(lastPt.r, lastPt.g, lastPt.b));
  }

  // MapLibre requires at least 2 stops (length >= 7)
  if (expr.length < 7) {
    const firstPt = smoothed.points[0];
    return {
      featureCollection,
      lineGradient: [
        'interpolate',
        ['linear'],
        ['line-progress'],
        0,
        rgbToHex(firstPt.r, firstPt.g, firstPt.b),
        1,
        rgbToHex(lastPt.r, lastPt.g, lastPt.b),
      ],
    };
  }

  return { featureCollection, lineGradient: expr };
}
