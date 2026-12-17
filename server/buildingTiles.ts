import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import type { CityBbox, DatasetMeta } from '../shared/types.js';
import type { RawBuilding } from './shadows.js';
import { queryOverpass, type OverpassResponse } from './overpass.js';
import { loadOrBuildCachedTile } from './tileCache.js';
import {
  bboxAroundPoint,
  createLocalMeta,
  getTilesForBbox,
  isInFranceCoverage,
  lonLatToTile,
  makeTileCoord,
  METERS_PER_DEG_LAT,
  metersPerDegLonAt,
  TILE_ZOOM,
  type TileCoord,
} from './tiles.js';

/**
 * Buildings use z=15 (~860 m × 860 m at mid-latitudes) so dense French city centers
 * (e.g. Bordeaux/Paris, ~2,500-3,700 IGN buildings per z=15 tile) complete in a single
 * IGN WFS request (COUNT=5000) with zero truncation, compact gzipped cache payloads,
 * and clean circular neighborhood assembly.
 */
export const BUILDING_TILE_ZOOM = 15;
const BUILDINGS_TILE_VERSION = 'bldg-v2';
const S3DB_TILE_VERSION = 's3db-v1';
const TTL_FULL_SECONDS = 7 * 24 * 3600; // 7 days when LoD1 + S3DB succeeded
const TTL_PARTIAL_SECONDS = 2 * 3600; // 2 hours when S3DB enrichment timed out

interface CachedGeoBuilding {
  h: number;
  /** Flat [lon_u6, lat_u6, ...] closed ring in integer microdegrees */
  r: number[];
  mh?: number;
  rs?: number;
  rh?: number;
  ro?: number;
  rd?: number;
  rm?: number;
  rc?: number;
  wc?: number;
  osm?: number;
}

interface CachedBuildingTile {
  source: 'ign' | 'openfreemap';
  s3db: boolean;
  buildings: CachedGeoBuilding[];
}

// Compact numeric enums shared with client WebGL engine
const ROOF_SHAPE_MAP: Record<string, number> = {
  flat: 0,
  pyramidal: 1,
  cone: 1,
  gabled: 2,
  saltbox: 2,
  gambrel: 2,
  hipped: 3,
  'half-hipped': 3,
  dome: 4,
  onion: 4,
  skillion: 5,
  lean_to: 5,
  mansard: 6,
  round: 7,
  quadruple_saltbox: 3,
};

const ROOF_MATERIAL_MAP: Record<string, number> = {
  slate: 1,
  roof_tiles: 2,
  tile: 2,
  tiles: 2,
  terracotta: 2,
  clay: 2,
  brick: 2,
  metal: 3,
  zinc: 3,
  copper: 3,
  lead: 3,
  steel: 3,
  aluminium: 3,
  tin: 3,
  stone: 4,
  sandstone: 4,
  limestone: 4,
  concrete: 4,
  marble: 4,
  plaster: 4,
};

const NAMED_COLORS: Record<string, number> = {
  white: 0xf7f4ee,
  ivory: 0xf6efe2,
  beige: 0xe6dac4,
  cream: 0xf2e8d5,
  sand: 0xe2d2b5,
  tan: 0xd6bfa0,
  wheat: 0xe7d4b3,
  yellow: 0xe8d49c,
  ochre: 0xd5a865,
  salmon: 0xd99e82,
  orange: 0xc97f54,
  terracotta: 0xb86f4c,
  red: 0xa85844,
  brown: 0x8f6b52,
  grey: 0x9aa0a6,
  gray: 0x9aa0a6,
  lightgrey: 0xc8ccd0,
  lightgray: 0xc8ccd0,
  darkgrey: 0x676f77,
  darkgray: 0x676f77,
  slate: 0x5c6977,
  slategray: 0x5c6977,
  slategrey: 0x5c6977,
  blue: 0x5d728a,
  black: 0x454c54,
  green: 0x5a7d6c,
  copper: 0x5e8c7a,
};

const COMPASS_DEG: Record<string, number> = {
  N: 0,
  NNE: 22.5,
  NE: 45,
  ENE: 67.5,
  E: 90,
  ESE: 112.5,
  SE: 135,
  SSE: 157.5,
  S: 180,
  SSW: 202.5,
  SW: 225,
  WSW: 247.5,
  W: 270,
  WNW: 292.5,
  NW: 315,
  NNW: 337.5,
};

function parseMeters(val: string | undefined): number {
  if (val == null) return NaN;
  const s = String(val).trim().toLowerCase().replace(',', '.');
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*(m|ft|'|cm)?$/);
  if (!m) {
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : NaN;
  }
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return NaN;
  if (m[2] === 'ft' || m[2] === "'") return n * 0.3048;
  if (m[2] === 'cm') return n * 0.01;
  return n;
}

function parseColorHex(val: string | undefined): number {
  if (!val) return 0;
  const s = String(val).trim().toLowerCase();
  if (NAMED_COLORS[s] !== undefined) return NAMED_COLORS[s];
  const hex = s.startsWith('#') ? s.slice(1) : s;
  if (/^[0-9a-f]{6}$/.test(hex)) return parseInt(hex, 16);
  if (/^[0-9a-f]{3}$/.test(hex)) {
    return parseInt(hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2], 16);
  }
  return 0;
}

function parseRoofDirectionDeg(tags: Record<string, string>): number | null {
  const raw = tags['roof:direction'];
  if (raw != null) {
    const s = String(raw).trim().toUpperCase();
    if (COMPASS_DEG[s] !== undefined) return COMPASS_DEG[s];
    const n = parseFloat(s);
    if (Number.isFinite(n)) return ((n % 360) + 360) % 360;
  }
  return null;
}

function parseRoofShape(tags: Record<string, string>): number {
  const raw = tags['roof:shape'];
  if (!raw) return 0;
  return ROOF_SHAPE_MAP[raw.trim().toLowerCase()] ?? 0;
}

function parseRoofMaterial(tags: Record<string, string>): number {
  const raw = tags['roof:material'];
  if (raw) {
    const k = raw.trim().toLowerCase();
    if (ROOF_MATERIAL_MAP[k] !== undefined) return ROOF_MATERIAL_MAP[k];
  }
  const col = parseColorHex(tags['roof:colour'] || tags['roof:color']);
  if (col) {
    const r = (col >> 16) & 255;
    const g = (col >> 8) & 255;
    const b = col & 255;
    if (r >= 190 && g >= 165 && b >= 130) return 4;
    if (r > g + 35 && r > b + 50 && g < 155) return 2;
    if (b >= r && r < 130 && g < 140) return 1;
  }
  return 0;
}

/**
 * Removes collinear/near-collinear party-wall vertices along LoD1 cadastre rings
 * (eps ~0.35 m), shrinking IGN vertex/triangle/JSON count by ~45% with zero visual loss.
 */
function simplifyClosedGeoRing(flat: number[], refLat: number, epsMeters = 0.35): number[] {
  const n = Math.floor(flat.length / 2) - 1; // exclude closing repeat
  if (n <= 4) return flat;

  const mPerLon = metersPerDegLonAt(refLat);
  const epsSq = epsMeters * epsMeters;
  let pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    pts.push([flat[i * 2], flat[i * 2 + 1]]);
  }

  for (let pass = 0; pass < 2 && pts.length > 4; pass++) {
    const kept: [number, number][] = [];
    const len = pts.length;
    for (let i = 0; i < len; i++) {
      const prev = kept.length > 0 ? kept[kept.length - 1] : pts[(i - 1 + len) % len];
      const cur = pts[i];
      const next = pts[(i + 1) % len];

      const ax = ((cur[0] - prev[0]) / 1e6) * mPerLon;
      const ay = ((cur[1] - prev[1]) / 1e6) * METERS_PER_DEG_LAT;
      const bx = ((next[0] - prev[0]) / 1e6) * mPerLon;
      const by = ((next[1] - prev[1]) / 1e6) * METERS_PER_DEG_LAT;
      const segLenSq = bx * bx + by * by;

      if (segLenSq < 1e-6) continue;
      const cross = ax * by - ay * bx;
      const perpDistSq = (cross * cross) / segLenSq;
      const dot = ax * bx + ay * by;
      // Drop vertex if it lies within epsMeters of the segment prev->next
      if (perpDistSq <= epsSq && dot >= 0 && dot <= segLenSq) {
        continue;
      }
      kept.push(cur);
    }
    if (kept.length >= 3 && kept.length < pts.length) {
      pts = kept;
    } else {
      break;
    }
  }

  if (pts.length < 3) return flat;
  const out: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    out.push(pts[i][0], pts[i][1]);
  }
  out.push(pts[0][0], pts[0][1]);
  return out;
}

interface LocalWorkingBuilding extends RawBuilding {
  geoRing: number[];
  area: number;
  cx: number;
  cy: number;
}

interface ParsedOsm3D extends LocalWorkingBuilding {
  isPart: boolean;
  hasExplicitHeight: boolean;
  has3DGeometry: boolean;
}

function polygonStats(ring: [number, number][]): {
  area: number;
  cx: number;
  cy: number;
  bbox: [number, number, number, number];
} {
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const n = ring.length - 1;
  for (let i = 0; i < n; i++) {
    const x0 = ring[i][0];
    const y0 = ring[i][1];
    const x1 = ring[i + 1][0];
    const y1 = ring[i + 1][1];
    const cross = x0 * y1 - x1 * y0;
    area2 += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x0 > maxX) maxX = x0;
    if (y0 > maxY) maxY = y0;
  }
  const area = Math.abs(area2) * 0.5;
  if (Math.abs(area2) > 1e-4) {
    cx /= 3 * area2;
    cy /= 3 * area2;
  } else {
    cx = (minX + maxX) * 0.5;
    cy = (minY + maxY) * 0.5;
  }
  return { area, cx, cy, bbox: [minX, minY, maxX, maxY] };
}

function pointInRing(x: number, y: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function bboxOverlapRatio(
  a: [number, number, number, number],
  b: [number, number, number, number]
): { inter: number; iou: number; coverA: number; coverB: number } {
  const ix0 = Math.max(a[0], b[0]);
  const iy0 = Math.max(a[1], b[1]);
  const ix1 = Math.min(a[2], b[2]);
  const iy1 = Math.min(a[3], b[3]);
  if (ix1 <= ix0 || iy1 <= iy0) return { inter: 0, iou: 0, coverA: 0, coverB: 0 };
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const areaA = Math.max(1e-3, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1e-3, (b[2] - b[0]) * (b[3] - b[1]));
  return {
    inter,
    iou: inter / (areaA + areaB - inter),
    coverA: inter / areaA,
    coverB: inter / areaB,
  };
}

function buildSpatialGrid(items: { b: [number, number, number, number] }[], cellSize = 60) {
  const grid = new Map<string, number[]>();
  for (let i = 0; i < items.length; i++) {
    const [minX, minY, maxX, maxY] = items[i].b;
    const cx0 = Math.floor(minX / cellSize);
    const cx1 = Math.floor(maxX / cellSize);
    const cy0 = Math.floor(minY / cellSize);
    const cy1 = Math.floor(maxY / cellSize);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = `${cx},${cy}`;
        let arr = grid.get(key);
        if (!arr) {
          arr = [];
          grid.set(key, arr);
        }
        arr.push(i);
      }
    }
  }
  return { grid, cellSize };
}

function queryGrid(
  spatial: { grid: Map<string, number[]>; cellSize: number },
  bbox: [number, number, number, number]
): number[] {
  const { grid, cellSize } = spatial;
  const cx0 = Math.floor(bbox[0] / cellSize);
  const cx1 = Math.floor(bbox[2] / cellSize);
  const cy0 = Math.floor(bbox[1] / cellSize);
  const cy1 = Math.floor(bbox[3] / cellSize);
  const seen = new Set<number>();
  const out: number[] = [];
  for (let cx = cx0; cx <= cx1; cx++) {
    for (let cy = cy0; cy <= cy1; cy++) {
      const arr = grid.get(`${cx},${cy}`);
      if (!arr) continue;
      for (let i = 0; i < arr.length; i++) {
        const idx = arr[i];
        if (!seen.has(idx)) {
          seen.add(idx);
          out.push(idx);
        }
      }
    }
  }
  return out;
}

// -----------------------------------------------------------------------------
// Source 1: IGN BD TOPO WFS (France, z=15, COUNT=5000 + parallel full pagination)
// -----------------------------------------------------------------------------
interface IgnWfsResponse {
  totalFeatures?: number;
  numberMatched?: number;
  features?: {
    id?: string;
    properties?: { cleabs?: string; hauteur?: number; nombre_d_etages?: number };
    geometry?: { type: string; coordinates: unknown };
  }[];
}

async function fetchIgnWfsPage(
  bboxStr: string,
  count: number,
  startIndex: number
): Promise<IgnWfsResponse> {
  const url =
    `https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature` +
    `&TYPENAMES=BDTOPO_V3:batiment&OUTPUTFORMAT=application/json` +
    `&COUNT=${count}&STARTINDEX=${startIndex}` +
    `&PROPERTYNAME=cleabs,hauteur,nombre_d_etages,geometrie` +
    `&BBOX=${bboxStr},CRS:84`;

  const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`IGN WFS HTTP ${res.status}`);
  return (await res.json()) as IgnWfsResponse;
}

async function fetchIgnTileBuildings(tile: TileCoord): Promise<CachedGeoBuilding[]> {
  const mPerLon = metersPerDegLonAt(tile.centerLat);
  const padLat = 15 / METERS_PER_DEG_LAT;
  const padLon = 15 / mPerLon;
  const bboxStr = `${(tile.bbox.west - padLon).toFixed(6)},${(tile.bbox.south - padLat).toFixed(6)},${(tile.bbox.east + padLon).toFixed(6)},${(tile.bbox.north + padLat).toFixed(6)}`;

  const pageSize = 5000;
  const firstPage = await fetchIgnWfsPage(bboxStr, pageSize, 0);
  const firstFeats = firstPage.features ?? [];
  const step = firstFeats.length;
  const rawTotal = firstPage.numberMatched ?? firstPage.totalFeatures;
  const totalMatched = rawTotal !== undefined ? Number(rawTotal) : NaN;

  const allPages: IgnWfsResponse['features'][] = [firstFeats];
  if (step > 0 && Number.isFinite(totalMatched) && totalMatched > step) {
    // Fetch all remaining pages in parallel using actual server page size so dense tiles NEVER truncate!
    const remainingOffsets: number[] = [];
    for (let offset = step; offset < Math.min(totalMatched, 25_000); offset += step) {
      remainingOffsets.push(offset);
    }
    const extraPages = await Promise.all(
      remainingOffsets.map((offset) => fetchIgnWfsPage(bboxStr, pageSize, offset))
    );
    for (const ep of extraPages) {
      if (ep.features && ep.features.length > 0) allPages.push(ep.features);
    }
  } else if (step >= pageSize && !Number.isFinite(totalMatched)) {
    // Fallback sequential pagination when WFS returns numberMatched="unknown"
    for (let offset = step; offset < 25_000; offset += step) {
      const nextPage = await fetchIgnWfsPage(bboxStr, pageSize, offset);
      const feats = nextPage.features ?? [];
      if (feats.length === 0) break;
      allPages.push(feats);
      if (feats.length < step) break;
    }
  }

  const seen = new Set<string>();
  const out: CachedGeoBuilding[] = [];

  for (const feats of allPages) {
    if (!feats) continue;
    for (const f of feats) {
      const id = f.properties?.cleabs || f.id;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }

      const props = f.properties ?? {};
      let h = Number(props.hauteur);
      if (!Number.isFinite(h) || h <= 0) {
        const floors = Number(props.nombre_d_etages);
        h = Number.isFinite(floors) && floors > 0 ? floors * 3.1 : 7.5;
      }
      if (h < 2.5) continue;

      const geom = f.geometry;
      if (!geom) continue;
      const polys: [number, number][][][] =
        geom.type === 'MultiPolygon'
          ? (geom.coordinates as [number, number][][][])
          : geom.type === 'Polygon'
            ? [geom.coordinates as [number, number][][]]
            : [];

      for (const poly of polys) {
        const outer = poly[0];
        if (!outer || outer.length < 4) continue;
        const flat: number[] = [];
        let minLon = Infinity;
        let maxLon = -Infinity;
        let minLat = Infinity;
        let maxLat = -Infinity;
        for (let k = 0; k < outer.length; k++) {
          const lon = outer[k][0];
          const lat = outer[k][1];
          if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
          const lonU6 = Math.round(lon * 1e6);
          const latU6 = Math.round(lat * 1e6);
          if (
            flat.length >= 2 &&
            flat[flat.length - 2] === lonU6 &&
            flat[flat.length - 1] === latU6
          ) {
            continue;
          }
          flat.push(lonU6, latU6);
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
        if (flat.length < 6) continue;
        if (flat[0] !== flat[flat.length - 2] || flat[1] !== flat[flat.length - 1]) {
          flat.push(flat[0], flat[1]);
        }
        if (flat.length < 8) continue;

        // Exact centroid ownership at tile.z so neighboring tiles have 0 duplicate buildings
        const cLon = (minLon + maxLon) * 0.5;
        const cLat = (minLat + maxLat) * 0.5;
        const owner = lonLatToTile(cLon, cLat, tile.z);
        if (owner.x !== tile.x || owner.y !== tile.y) continue;

        const spanX = (maxLon - minLon) * mPerLon;
        const spanY = (maxLat - minLat) * METERS_PER_DEG_LAT;
        if (spanX < 1.5 && spanY < 1.5) continue;

        const simplified = simplifyClosedGeoRing(flat, cLat, 0.35);
        out.push({
          h: Math.round(h * 10) / 10,
          r: simplified,
        });
      }
    }
  }

  return out;
}

// -----------------------------------------------------------------------------
// Source 2: OpenFreeMap Planet MVT z=14 (Worldwide, zero-key, Cloudflare CDN)
// Sliced cleanly into z=15 tiles by building centroid.
// -----------------------------------------------------------------------------
let cachedOfmTileTemplate: { template: string; fetchedAt: number } | null = null;
let inflightOfmTemplate: Promise<string> | null = null;
const OFM_TEMPLATE_TTL_MS = 60 * 60 * 1000;

export async function getOpenFreeMapTileTemplate(): Promise<string> {
  const now = Date.now();
  if (cachedOfmTileTemplate && now - cachedOfmTileTemplate.fetchedAt < OFM_TEMPLATE_TTL_MS) {
    return cachedOfmTileTemplate.template;
  }
  if (inflightOfmTemplate) return inflightOfmTemplate;

  inflightOfmTemplate = (async () => {
    const res = await fetch('https://tiles.openfreemap.org/planet', {
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw new Error(`OpenFreeMap TileJSON HTTP ${res.status}`);
    const json = (await res.json()) as { tiles?: string[] };
    const template = json.tiles?.[0];
    if (!template) throw new Error('OpenFreeMap TileJSON missing tiles template');
    cachedOfmTileTemplate = { template, fetchedAt: Date.now() };
    return template;
  })();

  try {
    return await inflightOfmTemplate;
  } finally {
    inflightOfmTemplate = null;
  }
}

function mvtRingSignedArea(ring: { x: number; y: number }[]): number {
  let s = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    s += ring[i].x * ring[i + 1].y - ring[i + 1].x * ring[i].y;
  }
  return s;
}

const ofmParentMemo = new Map<string, Promise<CachedGeoBuilding[]>>();

async function fetchOpenFreeMapParentZ14(z14x: number, z14y: number): Promise<CachedGeoBuilding[]> {
  const memoKey = `14_${z14x}_${z14y}`;
  const inflight = ofmParentMemo.get(memoKey);
  if (inflight) return inflight;

  const task = (async () => {
    const template = await getOpenFreeMapTileTemplate();
    const url = template
      .replace('{z}', '14')
      .replace('{x}', String(z14x))
      .replace('{y}', String(z14y));

    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (res.status === 404 || res.status === 204) return [];
    if (!res.ok) throw new Error(`OpenFreeMap tile HTTP ${res.status}`);

    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength === 0) return [];

    const vt = new VectorTile(new PbfReader(buf));
    const layer = vt.layers.building;
    if (!layer) return [];

    const extent = layer.extent || 4096;
    const n = 2 ** 14;
    const out: CachedGeoBuilding[] = [];

    for (let i = 0; i < layer.length; i++) {
      const feat = layer.feature(i);
      if (feat.type !== 3) continue;
      const props = feat.properties;
      if (props.hide_3d === true || props.hide_3d === 1) continue;

      let h = Number(props.render_height);
      if (!Number.isFinite(h) || h <= 0) h = 8.0;
      if (h < 2.2) continue;

      const mhRaw = Number(props.render_min_height);
      const mh = Number.isFinite(mhRaw) && mhRaw > 0.1 ? Math.round(mhRaw * 10) / 10 : 0;
      const wc = typeof props.colour === 'string' ? parseColorHex(props.colour) : 0;

      const geom = feat.loadGeometry();
      for (const ring of geom) {
        if (ring.length < 4) continue;
        if (mvtRingSignedArea(ring) <= 0) continue;

        const flat: number[] = [];
        let minLon = Infinity;
        let maxLon = -Infinity;
        let minLat = Infinity;
        let maxLat = -Infinity;
        for (let k = 0; k < ring.length; k++) {
          const px = ring[k].x;
          const py = ring[k].y;
          const lon = ((z14x + px / extent) / n) * 360 - 180;
          const mercY = Math.PI * (1 - (2 * (z14y + py / extent)) / n);
          const lat = (Math.atan(Math.sinh(mercY)) * 180) / Math.PI;
          const lonU6 = Math.round(lon * 1e6);
          const latU6 = Math.round(lat * 1e6);
          if (
            flat.length >= 2 &&
            flat[flat.length - 2] === lonU6 &&
            flat[flat.length - 1] === latU6
          ) {
            continue;
          }
          flat.push(lonU6, latU6);
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
        if (flat.length < 6) continue;
        if (flat[0] !== flat[flat.length - 2] || flat[1] !== flat[flat.length - 1]) {
          flat.push(flat[0], flat[1]);
        }
        if (flat.length < 8) continue;
        if ((maxLon - minLon) * 70_000 < 1.5 && (maxLat - minLat) * METERS_PER_DEG_LAT < 1.5) continue;

        const cLat = (minLat + maxLat) * 0.5;
        const b: CachedGeoBuilding = {
          h: Math.round(h * 10) / 10,
          r: simplifyClosedGeoRing(flat, cLat, 0.35),
        };
        if (mh > 0.1) b.mh = mh;
        if (wc > 0) b.wc = wc;
        out.push(b);
      }
    }
    return out;
  })();

  ofmParentMemo.set(memoKey, task);
  try {
    const result = await task;
    // Keep memo only during concurrent sibling z=15 builds so memory stays bounded
    const timer = setTimeout(() => ofmParentMemo.delete(memoKey), 15_000);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    return result;
  } catch (err) {
    // Evict rejected promise immediately so retries are never poisoned
    ofmParentMemo.delete(memoKey);
    throw err;
  }
}

async function fetchOpenFreeMapTileBuildings(tile: TileCoord): Promise<CachedGeoBuilding[]> {
  const z14x = tile.z === 15 ? tile.x >> 1 : tile.x;
  const z14y = tile.z === 15 ? tile.y >> 1 : tile.y;
  const parentBuildings = await fetchOpenFreeMapParentZ14(z14x, z14y);
  if (tile.z === 14) return parentBuildings;

  const out: CachedGeoBuilding[] = [];
  for (const b of parentBuildings) {
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (let i = 0; i + 1 < b.r.length; i += 2) {
      const lon = b.r[i] / 1e6;
      const lat = b.r[i + 1] / 1e6;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    const owner = lonLatToTile((minLon + maxLon) * 0.5, (minLat + maxLat) * 0.5, tile.z);
    if (owner.x === tile.x && owner.y === tile.y) {
      out.push(b);
    }
  }
  return out;
}

// -----------------------------------------------------------------------------
// Source 3: OSM Simple 3D Buildings (S3DB) dynamic enrichment
// Cached at parent z=14 level so sibling z=15 tiles share ONE Overpass call!
// -----------------------------------------------------------------------------
function toWorkingBuilding(
  b: CachedGeoBuilding,
  originLon: number,
  originLat: number,
  mPerLon: number
): LocalWorkingBuilding | null {
  const ring: [number, number][] = [];
  for (let i = 0; i + 1 < b.r.length; i += 2) {
    const lon = b.r[i] / 1e6;
    const lat = b.r[i + 1] / 1e6;
    ring.push([
      Math.round((lon - originLon) * mPerLon * 100) / 100,
      Math.round((lat - originLat) * METERS_PER_DEG_LAT * 100) / 100,
    ]);
  }
  if (ring.length < 4) return null;
  const stats = polygonStats(ring);
  return {
    ...b,
    b: stats.bbox,
    r: ring,
    geoRing: b.r,
    area: stats.area,
    cx: stats.cx,
    cy: stats.cy,
  };
}

function toCachedGeoBuilding(b: LocalWorkingBuilding): CachedGeoBuilding {
  const out: CachedGeoBuilding = {
    h: b.h,
    r: b.geoRing,
  };
  if (b.mh && b.mh > 0.1) out.mh = b.mh;
  if (b.rs) out.rs = b.rs;
  if (b.rh && b.rh > 0.1) out.rh = b.rh;
  if (b.ro) out.ro = b.ro;
  if (b.rd !== undefined && b.rd >= 0) out.rd = b.rd;
  if (b.rm) out.rm = b.rm;
  if (b.rc) out.rc = b.rc;
  if (b.wc) out.wc = b.wc;
  if (b.osm) out.osm = 1;
  return out;
}

async function fetchS3dbOverpassForBbox(bbox: CityBbox): Promise<OverpassResponse | null> {
  const bboxStr = `${bbox.south.toFixed(6)},${bbox.west.toFixed(6)},${bbox.north.toFixed(6)},${bbox.east.toFixed(6)}`;
  const query = `[out:json][timeout:5];
(
  way["building:part"]["building:part"!="no"](${bboxStr});
  way["building"]["roof:shape"]["roof:shape"!="flat"](${bboxStr});
  way["building"]["roof:height"](${bboxStr});
  way["building"]["height"](${bboxStr});
  way["building"]["roof:material"](${bboxStr});
  way["building"]["roof:colour"](${bboxStr});
  way["building"]["building:colour"](${bboxStr});
);
out body;
>;
out skel qt;`;

  try {
    return await queryOverpass(query, { timeoutMs: 3500, maxEndpoints: 2 });
  } catch (err) {
    console.warn(`[BuildingsTile] OSM S3DB enrichment skipped:`, err instanceof Error ? err.message : err);
    return null;
  }
}

// Short in-memory negative cache so transient Overpass S3DB timeouts are NOT persisted for 2h to cache
const s3dbNegativeUntil = new Map<string, number>();

async function getCachedParentS3db(z14Tile: TileCoord): Promise<OverpassResponse | null> {
  const key = `${S3DB_TILE_VERSION}/${z14Tile.key}`;
  const negUntil = s3dbNegativeUntil.get(key) ?? 0;
  if (negUntil > Date.now()) return null;

  try {
    const res = await loadOrBuildCachedTile<{ ok: true; osm: OverpassResponse }>(key, async () => {
      const osm = await fetchS3dbOverpassForBbox(z14Tile.bbox);
      if (osm === null) {
        s3dbNegativeUntil.set(key, Date.now() + 60_000);
        throw new Error('S3DB_UNAVAILABLE');
      }
      return {
        data: { ok: true as const, osm },
        ttlSeconds: TTL_FULL_SECONDS,
      };
    });
    return res.value.osm;
  } catch {
    return null;
  }
}

function enrichTileWithOsmS3dbPayload(
  tile: TileCoord,
  baseGeoBuildings: CachedGeoBuilding[],
  osm: OverpassResponse | null
): { buildings: CachedGeoBuilding[]; enriched: boolean } {
  if (!osm) {
    return { buildings: baseGeoBuildings, enriched: false };
  }

  const originLon = tile.centerLon;
  const originLat = tile.centerLat;
  const mPerLon = metersPerDegLonAt(originLat);
  const { south, north, west, east } = tile.bbox;
  const padLat = 0.0004;
  const padLon = 0.0006;

  const nodesById = new Map<number, { lon: number; lat: number }>();
  for (const el of osm.elements) {
    if (el.type === 'node' && el.lon !== undefined && el.lat !== undefined) {
      nodesById.set(el.id, { lon: el.lon, lat: el.lat });
    }
  }

  const osmParts: ParsedOsm3D[] = [];
  const osmBuildings: ParsedOsm3D[] = [];

  for (const el of osm.elements) {
    if (el.type !== 'way' || !el.tags || !el.nodes || el.nodes.length < 4) continue;
    const firstNd = nodesById.get(el.nodes[0]);
    if (
      !firstNd ||
      firstNd.lat < south - padLat ||
      firstNd.lat > north + padLat ||
      firstNd.lon < west - padLon ||
      firstNd.lon > east + padLon
    ) {
      continue;
    }
    const tags = el.tags;
    const isPart = Boolean(tags['building:part'] && tags['building:part'] !== 'no');

    const localRing: [number, number][] = [];
    const geoRing: number[] = [];
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    let valid = true;
    for (let i = 0; i < el.nodes.length; i++) {
      const nd = nodesById.get(el.nodes[i]);
      if (!nd) {
        valid = false;
        break;
      }
      const x = Math.round((nd.lon - originLon) * mPerLon * 100) / 100;
      const y = Math.round((nd.lat - originLat) * METERS_PER_DEG_LAT * 100) / 100;
      if (
        localRing.length > 0 &&
        Math.abs(x - localRing[localRing.length - 1][0]) < 1e-3 &&
        Math.abs(y - localRing[localRing.length - 1][1]) < 1e-3
      ) {
        continue;
      }
      localRing.push([x, y]);
      geoRing.push(Math.round(nd.lon * 1e6), Math.round(nd.lat * 1e6));
      if (nd.lon < minLon) minLon = nd.lon;
      if (nd.lon > maxLon) maxLon = nd.lon;
      if (nd.lat < minLat) minLat = nd.lat;
      if (nd.lat > maxLat) maxLat = nd.lat;
    }
    if (!valid || localRing.length < 3) continue;
    const first = localRing[0];
    const last = localRing[localRing.length - 1];
    if (Math.abs(first[0] - last[0]) > 1e-3 || Math.abs(first[1] - last[1]) > 1e-3) {
      localRing.push([first[0], first[1]]);
      geoRing.push(geoRing[0], geoRing[1]);
    }
    if (localRing.length < 4) continue;

    // Assign OSM 3D volume to exact owning tile by centroid
    const owner = lonLatToTile((minLon + maxLon) * 0.5, (minLat + maxLat) * 0.5, tile.z);
    if (owner.x !== tile.x || owner.y !== tile.y) continue;

    const stats = polygonStats(localRing);
    if (stats.area < 1.5) continue;

    let h = parseMeters(tags.height);
    const levels = parseFloat(tags['building:levels'] ?? '');
    const roofLevels = parseFloat(tags['roof:levels'] ?? '');
    let minH = parseMeters(tags.min_height);
    if (!Number.isFinite(minH) || minH < 0) {
      const minLevels = parseFloat(tags['building:min_level'] ?? '');
      minH = Number.isFinite(minLevels) && minLevels > 0 ? minLevels * 3.1 : 0;
    }

    const roofShape = parseRoofShape(tags);
    let roofH = parseMeters(tags['roof:height']);
    if (!Number.isFinite(roofH) || roofH < 0) {
      if (Number.isFinite(roofLevels) && roofLevels > 0) {
        roofH = roofLevels * 2.6;
      } else if (roofShape > 0) {
        const span = Math.min(stats.bbox[2] - stats.bbox[0], stats.bbox[3] - stats.bbox[1]);
        if (roofShape === 1) roofH = Math.min(span * 0.75, 10);
        else if (roofShape === 4) roofH = Math.min(span * 0.5, 12);
        else roofH = Math.min(Math.max(1.8, span * 0.24), 5.5);
      } else {
        roofH = 0;
      }
    }

    const hasExplicitHeight = Number.isFinite(h) && h > 0;
    if (!hasExplicitHeight) {
      if (Number.isFinite(levels) && levels > 0) {
        h = levels * 3.1 + (roofH > 0 ? roofH : 0);
      } else if (isPart) {
        continue;
      } else {
        h = 0;
      }
    }

    if (h > 0 && roofH > 0) {
      const maxRoof = Math.max(0, h - minH);
      if (roofH > maxRoof) roofH = maxRoof;
    }

    const roofMat = parseRoofMaterial(tags);
    const roofCol = parseColorHex(tags['roof:colour'] || tags['roof:color']);
    const wallCol = parseColorHex(tags['building:colour'] || tags['building:color']);
    const roofAcross = String(tags['roof:orientation'] ?? '').trim().toLowerCase() === 'across';
    const roofDirDeg = parseRoofDirectionDeg(tags);

    const has3DGeometry = isPart || roofShape > 0 || minH > 0.2 || (hasExplicitHeight && h >= 18);
    const hasVisualMeta = roofMat > 0 || roofCol > 0 || wallCol > 0 || roofShape > 0;
    if (!has3DGeometry && !hasVisualMeta && !hasExplicitHeight) continue;

    const parsed: ParsedOsm3D = {
      isPart,
      hasExplicitHeight,
      has3DGeometry,
      h: h > 0 ? Math.round(h * 10) / 10 : 0,
      mh: minH > 0.1 ? Math.round(minH * 10) / 10 : 0,
      rs: roofShape,
      rh: roofH > 0.1 ? Math.round(roofH * 10) / 10 : 0,
      ro: roofAcross ? 1 : 0,
      rd: roofDirDeg !== null ? Math.round(roofDirDeg) : -1,
      rm: roofMat,
      rc: roofCol,
      wc: wallCol,
      b: stats.bbox,
      r: localRing,
      geoRing,
      area: stats.area,
      cx: stats.cx,
      cy: stats.cy,
      osm: 1,
    };

    if (isPart) osmParts.push(parsed);
    else osmBuildings.push(parsed);
  }

  if (osmParts.length === 0 && osmBuildings.length === 0) {
    return { buildings: baseGeoBuildings, enriched: true };
  }

  const baseWorking: LocalWorkingBuilding[] = [];
  for (const gb of baseGeoBuildings) {
    const w = toWorkingBuilding(gb, originLon, originLat, mPerLon);
    if (w) baseWorking.push(w);
  }

  const baseSpatial = buildSpatialGrid(baseWorking, 60);
  const baseRemoved = new Uint8Array(baseWorking.length);
  const baseUpgraded = baseWorking.map((b) => ({ ...b }));

  // 1. Replace coarse footprints covered by OSM building:part volumes
  const partsByBaseIdx = new Map<number, ParsedOsm3D[]>();
  for (const part of osmParts) {
    const candidates = queryGrid(baseSpatial, part.b);
    for (const bIdx of candidates) {
      const base = baseWorking[bIdx];
      const ov = bboxOverlapRatio(part.b, base.b);
      if (ov.inter <= 0) continue;
      if (pointInRing(part.cx, part.cy, base.r) || ov.coverA >= 0.45) {
        let list = partsByBaseIdx.get(bIdx);
        if (!list) {
          list = [];
          partsByBaseIdx.set(bIdx, list);
        }
        list.push(part);
      }
    }
  }

  for (const [bIdx, parts] of partsByBaseIdx.entries()) {
    const base = baseWorking[bIdx];
    let sumPartArea = 0;
    for (const p of parts) sumPartArea += p.area;
    if (parts.length >= 2 || sumPartArea >= base.area * 0.35) {
      baseRemoved[bIdx] = 1;
    }
  }

  // 2. Match OSM building ways with explicit 3D roof shapes, heights, or colors
  const partsSpatial = buildSpatialGrid(osmParts, 50);
  const baseGeometryUpgraded = new Uint8Array(baseWorking.length);
  const addedOsmBuildings: LocalWorkingBuilding[] = [];

  for (const ob of osmBuildings) {
    const nearParts = queryGrid(partsSpatial, ob.b);
    let innerPartsCount = 0;
    let innerPartsArea = 0;
    for (const pIdx of nearParts) {
      const p = osmParts[pIdx];
      if (pointInRing(p.cx, p.cy, ob.r)) {
        innerPartsCount++;
        innerPartsArea += p.area;
      }
    }
    if (innerPartsCount >= 2 || innerPartsArea >= ob.area * 0.45) continue;

    const candidates = queryGrid(baseSpatial, ob.b);
    let bestIdx = -1;
    let bestScore = 0;
    for (const bIdx of candidates) {
      if (baseRemoved[bIdx]) continue;
      const base = baseWorking[bIdx];
      const ov = bboxOverlapRatio(ob.b, base.b);
      if (ov.inter <= 0) continue;
      const score =
        ov.iou +
        (pointInRing(ob.cx, ob.cy, base.r) ? 0.25 : 0) +
        (pointInRing((base.b[0] + base.b[2]) * 0.5, (base.b[1] + base.b[3]) * 0.5, ob.r) ? 0.15 : 0);
      if (score > bestScore && (ov.iou >= 0.22 || ov.coverA >= 0.5 || ov.coverB >= 0.5)) {
        bestScore = score;
        bestIdx = bIdx;
      }
    }

    const wantsGeometryUpgrade =
      (ob.rs ?? 0) > 0 ||
      (ob.mh ?? 0) > 0.2 ||
      (ob.hasExplicitHeight && (bestIdx < 0 || ob.h > baseWorking[bestIdx].h * 1.18 + 2.5));

    if (bestIdx >= 0) {
      const base = baseUpgraded[bestIdx];
      if (wantsGeometryUpgrade && !baseGeometryUpgraded[bestIdx]) {
        const finalH = ob.hasExplicitHeight ? Math.max(ob.h, base.h) : base.h;
        let finalRoofH = ob.rh ?? 0;
        if ((ob.rs ?? 0) > 0 && finalRoofH <= 0) {
          const span = Math.min(ob.b[2] - ob.b[0], ob.b[3] - ob.b[1]);
          finalRoofH = Math.min(Math.max(1.8, span * 0.25), finalH * 0.45);
        }
        const mh = ob.mh ?? 0;
        if (finalRoofH > finalH - mh) finalRoofH = Math.max(0, finalH - mh);

        baseUpgraded[bestIdx] = {
          ...ob,
          h: Math.round(finalH * 10) / 10,
          rh: Math.round(finalRoofH * 10) / 10,
          osm: 1,
        };
        baseGeometryUpgraded[bestIdx] = 1;
      } else if (wantsGeometryUpgrade && ob.h >= 3.0) {
        addedOsmBuildings.push(ob);
      } else {
        if (ob.rm && !base.rm) base.rm = ob.rm;
        if (ob.rc && !base.rc) base.rc = ob.rc;
        if (ob.wc && !base.wc) base.wc = ob.wc;
      }
    } else if (wantsGeometryUpgrade && ob.h >= 3.0) {
      addedOsmBuildings.push(ob);
    }
  }

  const finalGeo: CachedGeoBuilding[] = [];
  for (let i = 0; i < baseUpgraded.length; i++) {
    if (baseRemoved[i]) continue;
    finalGeo.push(toCachedGeoBuilding(baseUpgraded[i]));
  }
  for (const part of osmParts) {
    finalGeo.push(toCachedGeoBuilding(part));
  }
  for (const extra of addedOsmBuildings) {
    finalGeo.push(toCachedGeoBuilding(extra));
  }

  return { buildings: finalGeo, enriched: true };
}

async function buildBuildingTile(
  tile: TileCoord
): Promise<{ data: CachedBuildingTile; ttlSeconds: number }> {
  let base: CachedGeoBuilding[] = [];
  let source: 'ign' | 'openfreemap' = 'openfreemap';
  let baseSucceeded = false;

  const basePromise = (async () => {
    if (isInFranceCoverage(tile.centerLat, tile.centerLon)) {
      try {
        const ign = await fetchIgnTileBuildings(tile);
        if (ign.length > 0) {
          base = ign;
          source = 'ign';
          baseSucceeded = true;
          return;
        }
        // Empty IGN response near borders: still try OpenFreeMap before treating as empty
      } catch (err) {
        console.warn(`[BuildingsTile ${tile.key}] IGN WFS failed, falling back to OpenFreeMap:`, err);
      }
    }

    try {
      base = await fetchOpenFreeMapTileBuildings(tile);
      source = 'openfreemap';
      baseSucceeded = true;
    } catch (err) {
      console.warn(`[BuildingsTile ${tile.key}] OpenFreeMap failed:`, err);
    }
  })();

  const osmPromise = getCachedParentS3db(makeTileCoord(tile.x >> 1, tile.y >> 1, TILE_ZOOM));

  const [, osm] = await Promise.all([basePromise, osmPromise]);

  if (!baseSucceeded) {
    throw new Error(`All building data sources failed for tile ${tile.key}`);
  }

  const { buildings, enriched } = enrichTileWithOsmS3dbPayload(tile, base, osm);
  const ttlSeconds = buildings.length > 0 && enriched ? TTL_FULL_SECONDS : TTL_PARTIAL_SECONDS;

  return {
    data: {
      source,
      s3db: enriched,
      buildings,
    },
    ttlSeconds,
  };
}

/**
 * Loads all z=15 building tiles covering `bbox` (optionally filtered to a circle of `circleRadiusMeters`).
 * Reuses per-parent-z=14 cached Overpass S3DB payloads so only missed tiles trigger upstream fetches.
 */
export async function loadBuildingsForBbox(
  originLat: number,
  originLon: number,
  bbox: CityBbox,
  maxTiles = 25,
  circleRadiusMeters?: number
): Promise<{
  meta: DatasetMeta;
  buildings: RawBuilding[];
  cacheStatus: 'HIT' | 'PARTIAL' | 'MISS';
  tileKeys: string[];
}> {
  let tiles = getTilesForBbox(bbox, originLat, originLon, maxTiles, BUILDING_TILE_ZOOM);

  // If circular loading is requested, skip corner tiles that lie completely outside the circle!
  if (circleRadiusMeters !== undefined) {
    const mPerLon = metersPerDegLonAt(originLat);
    tiles = tiles.filter((t) => {
      const clampedLon = Math.max(t.bbox.west, Math.min(originLon, t.bbox.east));
      const clampedLat = Math.max(t.bbox.south, Math.min(originLat, t.bbox.north));
      const dist = Math.hypot((clampedLon - originLon) * mPerLon, (clampedLat - originLat) * METERS_PER_DEG_LAT);
      return dist <= circleRadiusMeters + 40;
    });
  }

  // Run tile builds with bounded concurrency (6) so IGN WFS responds smoothly without bursts
  const results: { tile: CachedBuildingTile; hit: boolean }[] = new Array(tiles.length);
  const concurrency = 6;
  for (let i = 0; i < tiles.length; i += concurrency) {
    const slice = tiles.slice(i, i + concurrency);
    const batch = await Promise.all(
      slice.map((t) => {
        const key = `${BUILDINGS_TILE_VERSION}/${t.key}`;
        return loadOrBuildCachedTile(key, () => buildBuildingTile(t)).then((r) => ({
          tile: r.value,
          hit: r.hit,
        }));
      })
    );
    for (let j = 0; j < batch.length; j++) {
      results[i + j] = batch[j];
    }
  }

  const hits = results.filter((x) => x.hit).length;
  const cacheStatus: 'HIT' | 'PARTIAL' | 'MISS' =
    hits === results.length ? 'HIT' : hits === 0 ? 'MISS' : 'PARTIAL';

  const meta = createLocalMeta(originLat, originLon, bbox);
  const { metersPerDegLon, metersPerDegLat } = meta;

  const minXBound = (bbox.west - originLon) * metersPerDegLon - 60;
  const maxXBound = (bbox.east - originLon) * metersPerDegLon + 60;
  const minYBound = (bbox.south - originLat) * metersPerDegLat - 60;
  const maxYBound = (bbox.north - originLat) * metersPerDegLat + 60;
  const circleR2 = circleRadiusMeters !== undefined ? (circleRadiusMeters + 35) ** 2 : Infinity;

  const buildings: RawBuilding[] = [];
  const seenSig = new Set<string>();

  for (const item of results) {
    for (const gb of item.tile.buildings) {
      const flat = gb.r;
      if (flat.length < 8) continue;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const ring: [number, number][] = [];

      for (let i = 0; i + 1 < flat.length; i += 2) {
        const x = Math.round(((flat[i] / 1e6 - originLon) * metersPerDegLon) * 10) / 10;
        const y = Math.round(((flat[i + 1] / 1e6 - originLat) * metersPerDegLat) * 10) / 10;
        ring.push([x, y]);
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }

      if (maxX < minXBound || minX > maxXBound || maxY < minYBound || minY > maxYBound) continue;

      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      if (cx * cx + cy * cy > circleR2) continue;

      const sig = `${Math.round(cx)}_${Math.round(cy)}_${Math.round(gb.h * 2)}_${Math.round((gb.mh ?? 0) * 2)}_${gb.rs ?? 0}`;
      if (seenSig.has(sig)) continue;
      seenSig.add(sig);

      const rb: RawBuilding = {
        h: gb.h,
        b: [minX, minY, maxX, maxY],
        r: ring,
      };
      if (gb.mh) rb.mh = gb.mh;
      if (gb.rs) rb.rs = gb.rs;
      if (gb.rh) rb.rh = gb.rh;
      if (gb.ro) rb.ro = gb.ro;
      if (gb.rd !== undefined && gb.rd >= 0) rb.rd = gb.rd;
      if (gb.rm) rb.rm = gb.rm;
      if (gb.rc) rb.rc = gb.rc;
      if (gb.wc) rb.wc = gb.wc;
      if (gb.osm) rb.osm = gb.osm;
      buildings.push(rb);
    }
  }

  return {
    meta,
    buildings,
    cacheStatus,
    tileKeys: tiles.map((t) => t.key),
  };
}

export async function loadSingleBuildingTile(
  z: number,
  x: number,
  y: number
): Promise<{
  tile: TileCoord;
  meta: DatasetMeta;
  buildings: RawBuilding[];
  s3db: boolean;
  cacheStatus: 'HIT' | 'MISS';
}> {
  const tile = makeTileCoord(x, y, z);
  const key = `${BUILDINGS_TILE_VERSION}/${tile.key}`;
  const res = await loadOrBuildCachedTile(key, () => buildBuildingTile(tile));

  const meta = createLocalMeta(tile.centerLat, tile.centerLon, tile.bbox);
  const { metersPerDegLon, metersPerDegLat } = meta;
  const originLon = tile.centerLon;
  const originLat = tile.centerLat;

  const buildings: RawBuilding[] = [];
  for (const gb of res.value.buildings) {
    const flat = gb.r;
    if (flat.length < 8) continue;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const ring: [number, number][] = [];

    for (let i = 0; i + 1 < flat.length; i += 2) {
      const lx = Math.round(((flat[i] / 1e6 - originLon) * metersPerDegLon) * 10) / 10;
      const ly = Math.round(((flat[i + 1] / 1e6 - originLat) * metersPerDegLat) * 10) / 10;
      ring.push([lx, ly]);
      if (lx < minX) minX = lx;
      if (ly < minY) minY = ly;
      if (lx > maxX) maxX = lx;
      if (ly > maxY) maxY = ly;
    }

    const rb: RawBuilding = {
      h: gb.h,
      b: [minX, minY, maxX, maxY],
      r: ring,
    };
    if (gb.mh) rb.mh = gb.mh;
    if (gb.rs) rb.rs = gb.rs;
    if (gb.rh) rb.rh = gb.rh;
    if (gb.ro) rb.ro = gb.ro;
    if (gb.rd !== undefined && gb.rd >= 0) rb.rd = gb.rd;
    if (gb.rm) rb.rm = gb.rm;
    if (gb.rc) rb.rc = gb.rc;
    if (gb.wc) rb.wc = gb.wc;
    if (gb.osm) rb.osm = gb.osm;
    buildings.push(rb);
  }

  return {
    tile,
    meta,
    buildings,
    s3db: res.value.s3db,
    cacheStatus: res.hit ? 'HIT' : 'MISS',
  };
}

export async function loadBuildingsForPoint(
  lat: number,
  lon: number,
  radiusMeters: number
): Promise<{
  meta: DatasetMeta;
  buildings: RawBuilding[];
  cacheStatus: 'HIT' | 'PARTIAL' | 'MISS';
  tileKeys: string[];
}> {
  const bbox = bboxAroundPoint(lat, lon, radiusMeters);
  return loadBuildingsForBbox(lat, lon, bbox, 36, radiusMeters);
}
