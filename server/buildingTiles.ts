import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import type { CityBbox, DatasetMeta } from '../shared/types.js';
import type { RawBuilding } from './shadows.js';
import { fetchIgnWfsJson } from './ignClient.js';
import { getCombinedZ14OverpassEnrichment, type OverpassResponse } from './overpass.js';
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
const BUILDINGS_TILE_VERSION = 'bldg-v7';
const TTL_FULL_SECONDS = 7 * 24 * 3600; // 7 days when LoD1 + S3DB succeeded
const TTL_PARTIAL_SECONDS = 600; // 10 min when S3DB enrichment timed out so retries recover quickly

interface CachedGeoBuilding {
  h: number;
  /** Flat [lon_u6, lat_u6, ...] closed ring in integer microdegrees */
  r: number[];
  /** Flat closed courtyard rings, same encoding as `r` */
  holes?: number[][];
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

/** Smaller openings are light wells: invisible at map scale and never walkable */
const MIN_COURTYARD_M2 = 14;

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

interface LocalWorkingBuilding extends Omit<RawBuilding, 'holes'> {
  geoRing: number[];
  /** Courtyards stay in microdegrees: tile enrichment only compares outer footprints */
  holes?: number[][];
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
export interface IgnBuildingProps {
  cleabs?: string;
  hauteur?: number | null;
  nombre_d_etages?: number | null;
  altitude_minimale_sol?: number | null;
  altitude_maximale_sol?: number | null;
  altitude_minimale_toit?: number | null;
  altitude_maximale_toit?: number | null;
  materiaux_des_murs?: string | null;
  materiaux_de_la_toiture?: string | null;
  nature?: string | null;
  usage_1?: string | null;
  construction_legere?: boolean | string | null;
}

const MAX_PLAUSIBLE_IGN_HEIGHT_M = 350;
const MAX_PLAUSIBLE_IGN_FLOORS = 100;
const MAX_PLAUSIBLE_IGN_ROOF_RISE_M = 25;
const MAX_PLAUSIBLE_GLOBAL_HEIGHT_M = 600;

/**
 * Converts a nullable JSON property to a finite number without JavaScript's
 * `Number(null) === 0` / `Number("") === 0` coercion trap.
 */
function toFiniteNumber(val: unknown): number {
  if (val === null || val === undefined || val === '') return NaN;
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Resolves eave height and roof rise from IGN BD TOPO v3 attributes, guarding against
 * null altitudes (which previously coerced to 0 m ASL and turned flat-roofed buildings
 * in elevated cities into ~150-400 m skyscrapers) and unclamped roof-altitude outliers.
 */
export function resolveIgnBuildingHeights(props: IgnBuildingProps): {
  eaveH: number;
  measuredRise: number;
  hasAltMaxToit: boolean;
} {
  const isLight =
    props.construction_legere === true || String(props.construction_legere) === 'true';

  const rawH = toFiniteNumber(props.hauteur);
  const floors = toFiniteNumber(props.nombre_d_etages);
  const altMinSol = toFiniteNumber(props.altitude_minimale_sol);
  const altMinToit = toFiniteNumber(props.altitude_minimale_toit);
  const altMaxToit = toFiniteNumber(props.altitude_maximale_toit);

  const hasValidH = Number.isFinite(rawH) && rawH > 0 && rawH <= MAX_PLAUSIBLE_IGN_HEIGHT_M;
  const hasValidFloors =
    Number.isFinite(floors) && floors > 0 && floors <= MAX_PLAUSIBLE_IGN_FLOORS;
  const hasAltSol = Number.isFinite(altMinSol) && altMinSol > -50 && altMinSol < 4500;
  const hasAltMinToit = Number.isFinite(altMinToit) && altMinToit > -50 && altMinToit < 4500;
  const hasAltMaxToit = Number.isFinite(altMaxToit) && altMaxToit > -50 && altMaxToit < 4500;

  let eaveH = hasValidH ? rawH : NaN;
  if (!Number.isFinite(eaveH) && hasAltMinToit && hasAltSol) {
    const diff = altMinToit - altMinSol;
    if (diff >= 2.0 && diff <= MAX_PLAUSIBLE_IGN_HEIGHT_M) {
      eaveH = diff;
    }
  }
  if (!Number.isFinite(eaveH) && hasValidFloors) {
    eaveH = floors * 3.1;
  }
  if (!Number.isFinite(eaveH) && hasAltMaxToit && hasAltSol) {
    const diff = altMaxToit - altMinSol;
    if (diff >= 2.5 && diff <= MAX_PLAUSIBLE_IGN_HEIGHT_M) {
      eaveH = Math.max(2.5, diff * 0.85);
    }
  }
  if (!Number.isFinite(eaveH)) {
    eaveH = isLight ? 3.0 : 7.5;
  }

  if (hasAltMaxToit && hasAltSol && hasValidFloors && floors >= 2 && eaveH < floors * 2.2) {
    const altTotal = altMaxToit - altMinSol;
    if (altTotal > eaveH + 3.0 && altTotal < 180) {
      eaveH = Math.max(eaveH, Math.min(floors * 3.1, altTotal * 0.86));
    }
  }

  let measuredRise = 0;
  if (hasAltMaxToit && hasAltMinToit && altMaxToit > altMinToit + 0.3) {
    const diff = altMaxToit - altMinToit;
    if (diff <= MAX_PLAUSIBLE_IGN_ROOF_RISE_M) {
      measuredRise = diff;
    }
  } else if (hasAltMaxToit && hasAltSol && altMaxToit - altMinSol > eaveH + 0.6) {
    const diff = altMaxToit - altMinSol - eaveH;
    if (diff <= 14) measuredRise = diff;
  }

  return { eaveH, measuredRise, hasAltMaxToit };
}

interface IgnWfsResponse {
  totalFeatures?: number;
  numberMatched?: number;
  features?: {
    id?: string;
    properties?: IgnBuildingProps;
    geometry?: { type: string; coordinates: unknown };
  }[];
}

/** Codes list two materials ("01" = stone alone, "14" = brick and stone), 0 meaning undetermined */
export function mainMaterialDigit(code: string | null | undefined): string {
  const digits = String(code ?? '').trim();
  return digits[0] && digits[0] !== '0' ? digits[0] : (digits[1] ?? '0');
}

function parseIgnWallColor(code: string | null | undefined): number {
  switch (mainMaterialDigit(code)) {
    case '1':
      return 0xefe5d4; // Pierre -> warm limestone
    case '2':
      return 0xdfd0b8; // Meulière -> ochre-stone
    case '3':
    case '5':
      return 0xdedad2; // Béton, aggloméré -> cool light grey-beige
    case '4':
      return 0xd6b29a; // Briques -> warm muted brick
    case '6':
      return 0xcbb89d; // Bois -> warm timber
    default:
      return 0;
  }
}

function parseIgnRoofMaterial(code: string | null | undefined, eaveH: number): number {
  // Tall buildings mixing tiles and zinc carry the zinc on the street side
  if (eaveH >= 13 && String(code ?? '').includes('3')) return 3;
  switch (mainMaterialDigit(code)) {
    case '1':
      return 2; // Tuiles -> terracotta
    case '2':
      return 1; // Ardoises -> slate
    case '3':
      return 3; // Zinc / alu
    case '4':
      return 4; // Béton / terrasse
    default:
      return 0;
  }
}

/** Closed flat ring in integer microdegrees, without repeated points; `null` when degenerate */
function toFlatU6Ring(points: Iterable<readonly [number, number]>): number[] | null {
  const flat: number[] = [];
  for (const [lon, lat] of points) {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const lonU6 = Math.round(lon * 1e6);
    const latU6 = Math.round(lat * 1e6);
    if (flat.length >= 2 && flat[flat.length - 2] === lonU6 && flat[flat.length - 1] === latU6) continue;
    flat.push(lonU6, latU6);
  }
  if (flat.length < 6) return null;
  if (flat[0] !== flat[flat.length - 2] || flat[1] !== flat[flat.length - 1]) flat.push(flat[0], flat[1]);
  return flat.length >= 8 ? flat : null;
}

function flatRingAreaM2(flat: number[], refLat: number): number {
  let area2 = 0;
  for (let i = 0; i + 3 < flat.length; i += 2) {
    area2 +=
      (flat[i] - flat[0]) * (flat[i + 3] - flat[1]) - (flat[i + 2] - flat[0]) * (flat[i + 1] - flat[1]);
  }
  return Math.abs(area2) * 0.5e-12 * metersPerDegLonAt(refLat) * METERS_PER_DEG_LAT;
}

function toCourtyards(rings: Iterable<readonly [number, number]>[], refLat: number): number[][] {
  const out: number[][] = [];
  for (const ring of rings) {
    const flat = toFlatU6Ring(ring);
    if (flat && flatRingAreaM2(flat, refLat) >= MIN_COURTYARD_M2) {
      out.push(simplifyClosedGeoRing(flat, refLat, 0.35));
    }
  }
  return out;
}

const MATERIAL_CELL_M = 40;
/** Large level roofs are usually gravel or concrete terraces: they keep their neutral tone */
const MAX_BLENDED_ROOF_M2 = 1500;
/** Old city blocks around a courtyard, churches: large, yet roofed like their street */
const MAX_INHERITING_PITCHED_ROOF_M2 = 4000;
const MAX_INHERITING_FLAT_ROOF_M2 = 260;
const DISTRICT_MAJORITY = 0.5;
const STRAY_SHARE = 0.35;

/**
 * Gives each district one dominant roof family. Declared materials are patchy: many roofs have none,
 * and stray codes sprinkle orange over zinc streets. An unknown roof takes the dominant material
 * around it, and a small roof at odds with nearly all its neighbours follows them.
 */
export function harmonizeRoofMaterials(buildings: CachedGeoBuilding[], refLat: number): void {
  const cellLat = (MATERIAL_CELL_M / METERS_PER_DEG_LAT) * 1e6;
  const cellLon = (MATERIAL_CELL_M / metersPerDegLonAt(refLat)) * 1e6;
  const cellOf = (b: CachedGeoBuilding): [number, number] => [
    Math.floor(b.r[0] / cellLon),
    Math.floor(b.r[1] / cellLat),
  ];
  const isRoofing = (material: number | undefined) => material === 1 || material === 2 || material === 3;

  /** Buildings per cell and material (index 1 = slate, 2 = tiles, 3 = metal) */
  const counts = new Map<string, number[]>();
  for (const b of buildings) {
    if (!isRoofing(b.rm)) continue;
    const key = cellOf(b).join('_');
    const cell = counts.get(key) ?? [0, 0, 0, 0];
    cell[b.rm ?? 0]++;
    counts.set(key, cell);
  }

  const decided = buildings.map((b): number | undefined => {
    if (b.rm && !isRoofing(b.rm)) return b.rm;
    const areaM2 = flatRingAreaM2(b.r, refLat);
    const isTraditional = Boolean(b.rs) || Boolean(b.holes);
    const maxAreaM2 = b.rm
      ? MAX_BLENDED_ROOF_M2
      : isTraditional
        ? MAX_INHERITING_PITCHED_ROOF_M2
        : MAX_INHERITING_FLAT_ROOF_M2;
    if (areaM2 > maxAreaM2) return b.rm;

    const [x, y] = cellOf(b);
    const around = [0, 0, 0, 0];
    for (let cx = x - 1; cx <= x + 1; cx++) {
      for (let cy = y - 1; cy <= y + 1; cy++) {
        const cell = counts.get(`${cx}_${cy}`);
        if (cell) for (let m = 1; m <= 3; m++) around[m] += cell[m];
      }
    }
    const total = around[1] + around[2] + around[3];
    if (total === 0) return b.rm;
    const dominant = [1, 2, 3].reduce((best, m) => (around[m] > around[best] ? m : best), 1);
    if (!b.rm) return dominant;
    const isStray =
      around[b.rm] <= total * STRAY_SHARE && around[dominant] >= total * DISTRICT_MAJORITY && total >= 6;
    return isStray ? dominant : b.rm;
  });
  buildings.forEach((b, i) => {
    if (decided[i]) b.rm = decided[i];
  });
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
    `&PROPERTYNAME=cleabs,hauteur,nombre_d_etages,altitude_minimale_sol,altitude_minimale_toit,altitude_maximale_toit,materiaux_des_murs,materiaux_de_la_toiture,nature,usage_1,construction_legere,geometrie` +
    `&BBOX=${bboxStr},CRS:84`;

  return await fetchIgnWfsJson<IgnWfsResponse>(url, { timeoutMs: 5_000, maxRetries: 1 });
}

interface IgnParentZ14Buckets {
  /** Keyed by z=15 tileKey (`15_x_y`) -> buildings owned by that child tile */
  byZ15: Record<string, CachedGeoBuilding[]>;
}

const ignParentMemo = new Map<string, Promise<IgnParentZ14Buckets>>();

/**
 * Fetches IGN BD TOPO v3 buildings once per z=14 parent tile (~1.7 km x 1.7 km) and slices
 * into its 4 z=15 children by centroid — cutting IGN WFS requests by 3.35x-4x and eliminating 429 bursts!
 */
async function fetchIgnParentZ14(parentTile: TileCoord): Promise<IgnParentZ14Buckets> {
  const memoKey = parentTile.key;
  const inflight = ignParentMemo.get(memoKey);
  if (inflight) return inflight;

  const task = (async (): Promise<IgnParentZ14Buckets> => {
    const mPerLon = metersPerDegLonAt(parentTile.centerLat);
    const padLat = 15 / METERS_PER_DEG_LAT;
    const padLon = 15 / mPerLon;
    const bboxStr = `${(parentTile.bbox.west - padLon).toFixed(6)},${(parentTile.bbox.south - padLat).toFixed(6)},${(parentTile.bbox.east + padLon).toFixed(6)},${(parentTile.bbox.north + padLat).toFixed(6)}`;

    const pageSize = 5000;
    const firstPage = await fetchIgnWfsPage(bboxStr, pageSize, 0);
    const firstFeats = firstPage.features ?? [];
    const step = firstFeats.length;
    const rawTotal = firstPage.numberMatched ?? firstPage.totalFeatures;
    const totalMatched = rawTotal !== undefined ? Number(rawTotal) : NaN;

    const allPages: IgnWfsResponse['features'][] = [firstFeats];
    if (step > 0 && Number.isFinite(totalMatched) && totalMatched > step) {
      const remainingOffsets: number[] = [];
      for (let offset = step; offset < Math.min(totalMatched, 25_000) && remainingOffsets.length < 4; offset += step) {
        remainingOffsets.push(offset);
      }
      const extraPages = await Promise.all(
        remainingOffsets.map((offset) => fetchIgnWfsPage(bboxStr, pageSize, offset))
      );
      for (const ep of extraPages) {
        if (ep.features && ep.features.length > 0) allPages.push(ep.features);
      }
    } else if (step >= pageSize && !Number.isFinite(totalMatched)) {
      for (let offset = step; offset < 25_000; offset += step) {
        const nextPage = await fetchIgnWfsPage(bboxStr, pageSize, offset);
        const feats = nextPage.features ?? [];
        if (feats.length === 0) break;
        allPages.push(feats);
        if (feats.length < step) break;
      }
    }

    const seen = new Set<string>();
    const byZ15: Record<string, CachedGeoBuilding[]> = {};
    const z15MinX = parentTile.x << 1;
    const z15MaxX = z15MinX + 1;
    const z15MinY = parentTile.y << 1;
    const z15MaxY = z15MinY + 1;

    for (const feats of allPages) {
      if (!feats) continue;
      for (const f of feats) {
        const id = f.properties?.cleabs || f.id;
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }

        const props = f.properties ?? {};
        const isLight =
          props.construction_legere === true || String(props.construction_legere) === 'true';
        const nature = String(props.nature ?? '').toLowerCase();
        const usage = String(props.usage_1 ?? '').toLowerCase();
        const roofDigit = mainMaterialDigit(props.materiaux_de_la_toiture);

        const { eaveH, measuredRise, hasAltMaxToit } = resolveIgnBuildingHeights(props);
        const roofMat = parseIgnRoofMaterial(props.materiaux_de_la_toiture, eaveH);
        const wallCol = parseIgnWallColor(props.materiaux_des_murs);

        if (eaveH + measuredRise < 2.5) continue;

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
          const flat = toFlatU6Ring(outer);
          if (!flat) continue;
          let minLon = Infinity;
          let maxLon = -Infinity;
          let minLat = Infinity;
          let maxLat = -Infinity;
          for (const [lon, lat] of outer) {
            if (lon < minLon) minLon = lon;
            if (lon > maxLon) maxLon = lon;
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
          }

          const cLon = (minLon + maxLon) * 0.5;
          const cLat = (minLat + maxLat) * 0.5;
          const owner = lonLatToTile(cLon, cLat, BUILDING_TILE_ZOOM);
          if (
            owner.x < z15MinX ||
            owner.x > z15MaxX ||
            owner.y < z15MinY ||
            owner.y > z15MaxY
          ) {
            continue;
          }

          const spanX = (maxLon - minLon) * mPerLon;
          const spanY = (maxLat - minLat) * METERS_PER_DEG_LAT;
          if (spanX < 1.5 && spanY < 1.5) continue;

          const shortSpan = Math.min(spanX, spanY);
          const longSpan = Math.max(spanX, spanY);
          const aspect = shortSpan > 0.5 ? longSpan / shortSpan : 1.0;

          const maxPlausibleRise = Math.min(12.0, Math.max(2.2, shortSpan * 0.62));
          let roofH = Math.min(measuredRise, maxPlausibleRise);
          let roofShape = 0;

          const isFlatMaterial =
            roofDigit === '4' || (usage.includes('industriel') && roofH < 1.3);
          const isPitchedMaterial = roofDigit === '1' || roofDigit === '2' || roofDigit === '3';
          const courtyards = toCourtyards(poly.slice(1), cLat);

          if (!isLight && !isFlatMaterial) {
            if (
              nature.includes('eglise') ||
              nature.includes('église') ||
              nature.includes('chapelle')
            ) {
              roofShape = 2;
              if (roofH < 2.2) roofH = Math.min(Math.max(2.6, shortSpan * 0.34), 8.0);
            } else if ((nature.includes('tour') || nature.includes('donjon')) && longSpan < 16) {
              roofShape = 1;
              if (roofH < 1.8) roofH = Math.min(Math.max(2.2, shortSpan * 0.45), 7.0);
            } else if (roofH >= 0.9) {
              if (eaveH >= 13.0 && (roofMat === 1 || roofMat === 3)) {
                roofShape = 6;
              } else if (aspect > 1.35) {
                roofShape = 2;
              } else {
                roofShape = 3;
              }
            } else if (!hasAltMaxToit && isPitchedMaterial && shortSpan >= 4.0) {
              if (eaveH >= 12.0 && (roofMat === 1 || roofMat === 3)) {
                roofShape = 6;
                roofH = 2.4;
              } else if (eaveH < 12.5 && (roofMat === 1 || roofMat === 2)) {
                roofShape = aspect > 1.35 ? 2 : 3;
                roofH = Math.min(Math.max(1.4, shortSpan * 0.2), 2.8);
              }
            }
          }

          // Roof volumes are solid shapes: around a courtyard, a level roof at mid-rise is closer
          if (courtyards.length > 0) roofShape = 0;

          const clampedRise = Math.min(measuredRise, maxPlausibleRise);
          const totalH = Math.max(2.5, eaveH + (roofShape > 0 ? roofH : clampedRise * 0.35));
          const simplified = simplifyClosedGeoRing(flat, cLat, 0.35);
          const entry: CachedGeoBuilding = {
            h: Math.round(totalH * 10) / 10,
            r: simplified,
          };
          if (courtyards.length > 0) entry.holes = courtyards;
          if (roofShape > 0 && roofH >= 0.8) {
            entry.rs = roofShape;
            entry.rh = Math.round(roofH * 10) / 10;
          }
          if (roofMat > 0) {
            entry.rm = roofMat;
          } else if (isLight) {
            entry.rm = 3;
          }
          if (wallCol > 0) {
            entry.wc = wallCol;
          } else if (isLight) {
            entry.wc = 0xd6d1c8;
          }

          const childKey = `${BUILDING_TILE_ZOOM}_${owner.x}_${owner.y}`;
          let arr = byZ15[childKey];
          if (!arr) {
            arr = [];
            byZ15[childKey] = arr;
          }
          arr.push(entry);
        }
      }
    }

    harmonizeRoofMaterials(Object.values(byZ15).flat(), parentTile.centerLat);
    return { byZ15 };
  })();

  ignParentMemo.set(memoKey, task);
  try {
    const result = await task;
    // Keep parent slice warm for 30s so sibling z=15 requests coalesce with 0 extra WFS calls
    const timer = setTimeout(() => ignParentMemo.delete(memoKey), 30_000);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    return result;
  } catch (err) {
    ignParentMemo.delete(memoKey);
    throw err;
  }
}

/** Building outlines of a z=14 tile in France, as flat microdegree rings (shares the buildings request) */
export async function loadIgnFootprints(z14Tile: TileCoord): Promise<number[][]> {
  const { byZ15 } = await fetchIgnParentZ14(z14Tile);
  return Object.values(byZ15).flatMap((list) => list.map((b) => b.r));
}

async function fetchIgnTileBuildings(tile: TileCoord): Promise<CachedGeoBuilding[]> {
  const z14x = tile.z === 15 ? tile.x >> 1 : tile.x;
  const z14y = tile.z === 15 ? tile.y >> 1 : tile.y;
  const parentTile = makeTileCoord(z14x, z14y, TILE_ZOOM);
  const buckets = await fetchIgnParentZ14(parentTile);
  if (tile.z === 15) {
    return buckets.byZ15[tile.key] ?? [];
  }
  const all: CachedGeoBuilding[] = [];
  for (const list of Object.values(buckets.byZ15)) {
    for (const b of list) all.push(b);
  }
  return all;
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

const ofmRawMvtMemo = new Map<string, Promise<Uint8Array | null>>();

/**
 * Shared memoized OpenFreeMap Planet z=14 MVT buffer fetch (eliminates duplicate downloads
 * between buildingTiles.ts and vegetationTiles.ts on the same parent tile).
 */
export async function fetchOpenFreeMapRawMvtZ14(z14x: number, z14y: number): Promise<Uint8Array | null> {
  const key = `14_${z14x}_${z14y}`;
  const existing = ofmRawMvtMemo.get(key);
  if (existing) return existing;

  const task = (async (): Promise<Uint8Array | null> => {
    const template = await getOpenFreeMapTileTemplate();
    const url = template
      .replace('{z}', '14')
      .replace('{x}', String(z14x))
      .replace('{y}', String(z14y));
    const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (res.status === 404 || res.status === 204) return null;
    if (!res.ok) throw new Error(`OpenFreeMap tile HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > 0 ? buf : null;
  })();

  ofmRawMvtMemo.set(key, task);
  try {
    const result = await task;
    const timer = setTimeout(() => ofmRawMvtMemo.delete(key), 20_000);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    return result;
  } catch (err) {
    ofmRawMvtMemo.delete(key);
    throw err;
  }
}

const ofmParentMemo = new Map<string, Promise<CachedGeoBuilding[]>>();

async function fetchOpenFreeMapParentZ14(z14x: number, z14y: number): Promise<CachedGeoBuilding[]> {
  const memoKey = `14_${z14x}_${z14y}`;
  const inflight = ofmParentMemo.get(memoKey);
  if (inflight) return inflight;

  const task = (async () => {
    const buf = await fetchOpenFreeMapRawMvtZ14(z14x, z14y);
    if (!buf || buf.byteLength === 0) return [];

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

      let h = toFiniteNumber(props.render_height);
      if (!Number.isFinite(h) || h <= 0 || h > MAX_PLAUSIBLE_GLOBAL_HEIGHT_M) h = 8.0;
      if (h < 2.2) continue;

      const mhRaw = toFiniteNumber(props.render_min_height);
      const mh =
        Number.isFinite(mhRaw) && mhRaw > 0.1 && mhRaw < h ? Math.round(mhRaw * 10) / 10 : 0;
      const wc = typeof props.colour === 'string' ? parseColorHex(props.colour) : 0;

      const toLonLat = (pt: { x: number; y: number }): [number, number] => {
        const mercY = Math.PI * (1 - (2 * (z14y + pt.y / extent)) / n);
        return [((z14x + pt.x / extent) / n) * 360 - 180, (Math.atan(Math.sinh(mercY)) * 180) / Math.PI];
      };

      const geom = feat.loadGeometry();
      for (let ringIdx = 0; ringIdx < geom.length; ringIdx++) {
        const ring = geom[ringIdx];
        if (ring.length < 4) continue;
        if (mvtRingSignedArea(ring) <= 0) continue;

        // MVT lists the inner rings of a polygon right after its outer ring
        const innerRings: [number, number][][] = [];
        for (let k = ringIdx + 1; k < geom.length && mvtRingSignedArea(geom[k]) <= 0; k++) {
          innerRings.push(geom[k].map(toLonLat));
        }

        const lonLats = ring.map(toLonLat);
        const flat = toFlatU6Ring(lonLats);
        if (!flat) continue;
        let minLon = Infinity;
        let maxLon = -Infinity;
        let minLat = Infinity;
        let maxLat = -Infinity;
        for (const [lon, lat] of lonLats) {
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
        const cLat = (minLat + maxLat) * 0.5;
        const mPerLonAtLat = metersPerDegLonAt(cLat);
        const spanX = (maxLon - minLon) * mPerLonAtLat;
        const spanY = (maxLat - minLat) * METERS_PER_DEG_LAT;
        if (spanX < 1.5 && spanY < 1.5) continue;

        // OpenMapTiles sets untagged buildings to a uniform 5 m default.
        // Infer realistic footprint-scaled heights + gentle deterministic variation so non-France cities aren't flat pancakes.
        let finalH = h;
        if (Math.abs(h - 5.0) < 0.05 && mh <= 0.1) {
          const approxArea = spanX * spanY * 0.72;
          const seed = Math.abs(Math.sin(minLon * 12731.7 + minLat * 31177.3) * 43758.5453) % 1;
          if (approxArea < 45) {
            finalH = 3.4 + seed * 1.4; // garage / shed / annex
          } else if (approxArea < 160) {
            finalH = 6.2 + seed * 2.4; // townhouse / detached house
          } else if (approxArea < 450) {
            finalH = 8.8 + seed * 3.6; // small urban block
          } else {
            finalH = 11.5 + seed * 4.5; // larger urban / commercial building
          }
        }

        const b: CachedGeoBuilding = {
          h: Math.round(finalH * 10) / 10,
          r: simplifyClosedGeoRing(flat, cLat, 0.35),
        };
        const courtyards = toCourtyards(innerRings, cLat);
        if (courtyards.length > 0) b.holes = courtyards;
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
  if (b.holes) out.holes = b.holes;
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

async function getCachedParentS3db(z14Tile: TileCoord): Promise<OverpassResponse | null> {
  const includeWoods = !isInFranceCoverage(z14Tile.centerLat, z14Tile.centerLon);
  return getCombinedZ14OverpassEnrichment(z14Tile, includeWoods);
}

const SPIRE_MAX_SPAN_M = 26;
const SPIRE_MIN_SLENDERNESS = 3.5;
const SPIRE_SHARE = 0.48;
const MAX_ROOF_WITHOUT_HEIGHT_M = 30;

/** Bell towers rarely have a mapped roof height: slender ones end in a long spire, not a small cap */
function isSpire(heightM: number, spanM: number): boolean {
  return spanM <= SPIRE_MAX_SPAN_M && heightM >= spanM * SPIRE_MIN_SLENDERNESS;
}

/**
 * Roof height of an OSM building. A tagged value is only checked against the building itself: any
 * fixed ceiling flattens real spires (some exceed 60 m) into a tall shaft with a tiny cap.
 */
export function resolveOsmRoofHeight(roof: {
  taggedM: number;
  levels: number;
  shape: number;
  totalM: number;
  spanM: number;
}): number {
  const { taggedM, levels, shape, totalM, spanM } = roof;
  const maxM = totalM > 0 ? totalM : MAX_ROOF_WITHOUT_HEIGHT_M;
  if (Number.isFinite(taggedM) && taggedM >= 0 && taggedM <= maxM) return taggedM;
  if (Number.isFinite(levels)) return levels * 2.6;
  if (shape === 0) return 0;
  if (shape === 1) return isSpire(totalM, spanM) ? totalM * SPIRE_SHARE : Math.min(spanM * 0.75, 10);
  if (shape === 4) return Math.min(spanM * 0.5, 12);
  return Math.min(Math.max(1.8, spanM * 0.24), 5.5);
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
    if (!isPart && (!tags.building || tags.building === 'no')) continue;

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
    if (Number.isFinite(h) && h > MAX_PLAUSIBLE_GLOBAL_HEIGHT_M) h = NaN;
    const levels = parseFloat(tags['building:levels'] ?? '');
    const validLevels = Number.isFinite(levels) && levels > 0 && levels <= 150 ? levels : NaN;
    const roofLevels = parseFloat(tags['roof:levels'] ?? '');
    const validRoofLevels =
      Number.isFinite(roofLevels) && roofLevels > 0 && roofLevels <= 10 ? roofLevels : NaN;
    let minH = parseMeters(tags.min_height);
    if (!Number.isFinite(minH) || minH < 0 || minH > MAX_PLAUSIBLE_GLOBAL_HEIGHT_M) {
      const minLevels = parseFloat(tags['building:min_level'] ?? '');
      minH = Number.isFinite(minLevels) && minLevels > 0 && minLevels <= 150 ? minLevels * 3.1 : 0;
    }

    const roofShape = parseRoofShape(tags);
    const span = Math.min(stats.bbox[2] - stats.bbox[0], stats.bbox[3] - stats.bbox[1]);
    const roofH = resolveOsmRoofHeight({
      taggedM: parseMeters(tags['roof:height']),
      levels: validRoofLevels,
      shape: roofShape,
      totalM: h,
      spanM: span,
    });

    const hasExplicitHeight = Number.isFinite(h) && h > 0;
    if (!hasExplicitHeight) {
      if (Number.isFinite(validLevels)) {
        h = validLevels * 3.1 + (roofH > 0 ? roofH : 0);
      } else if (isPart) {
        continue;
      } else {
        h = 0;
      }
    }


    const cappedRoofH = h > 0 ? Math.min(roofH, Math.max(0, h - minH)) : roofH;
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
      rh: cappedRoofH > 0.1 ? Math.round(cappedRoofH * 10) / 10 : 0,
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
      (ob.hasExplicitHeight && (bestIdx < 0 || ob.h > baseWorking[bestIdx].h * 1.08 + 1.5));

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
          rm: ob.rm || base.rm,
          rc: ob.rc || base.rc,
          wc: ob.wc || base.wc,
          osm: 1,
        };
        // OSM ways carry no courtyard: keep the base ones when both outlines describe the same building
        if (base.holes && bestScore > 1.1) baseUpgraded[bestIdx].holes = base.holes;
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

  const inFrance = isInFranceCoverage(tile.centerLat, tile.centerLon);
  const basePromise = (async () => {
    if (inFrance) {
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
  // Never pin a degraded France OpenFreeMap fallback for 7 days, but do cache legitimately empty
  // tiles (ocean, forest, rural) for the full TTL once all upstream sources succeeded.
  const resolvedSource = source as 'ign' | 'openfreemap';
  const degradedFranceFallback = inFrance && resolvedSource !== 'ign';
  const fullyEnriched = enriched && !degradedFranceFallback;
  const ttlSeconds = fullyEnriched ? TTL_FULL_SECONDS : TTL_PARTIAL_SECONDS;

  return {
    data: {
      source,
      s3db: fullyEnriched,
      buildings,
    },
    ttlSeconds,
  };
}

function toLocalRing(flat: number[], meta: DatasetMeta): [number, number][] {
  const ring: [number, number][] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    ring.push([
      Math.round((flat[i] / 1e6 - meta.center.lon) * meta.metersPerDegLon * 10) / 10,
      Math.round((flat[i + 1] / 1e6 - meta.center.lat) * meta.metersPerDegLat * 10) / 10,
    ]);
  }
  return ring;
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
  circleRadiusMeters?: number,
  explicitTiles?: TileCoord[]
): Promise<{
  meta: DatasetMeta;
  buildings: RawBuilding[];
  cacheStatus: 'HIT' | 'PARTIAL' | 'MISS';
  tileKeys: string[];
}> {
  let tiles = explicitTiles ?? getTilesForBbox(bbox, originLat, originLon, maxTiles, BUILDING_TILE_ZOOM);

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
      if (gb.holes) rb.holes = gb.holes.map((hole) => toLocalRing(hole, meta));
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
    if (gb.holes) rb.holes = gb.holes.map((hole) => toLocalRing(hole, meta));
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

/**
 * Loads the exact 4 z=15 building child tiles for every z=14 parent tile so the
 * routing graph never contains a truncated building quadrant.
 */
export async function loadBuildingsForZ14Tiles(
  originLat: number,
  originLon: number,
  bbox: CityBbox,
  z14Tiles: TileCoord[]
): Promise<{
  meta: DatasetMeta;
  buildings: RawBuilding[];
  cacheStatus: 'HIT' | 'PARTIAL' | 'MISS';
  tileKeys: string[];
}> {
  const childTiles: TileCoord[] = [];
  const seen = new Set<string>();
  for (const pt of z14Tiles) {
    const cx0 = pt.x << 1;
    const cy0 = pt.y << 1;
    for (let dx = 0; dx <= 1; dx++) {
      for (let dy = 0; dy <= 1; dy++) {
        const child = makeTileCoord(cx0 + dx, cy0 + dy, BUILDING_TILE_ZOOM);
        if (seen.has(child.key)) continue;
        seen.add(child.key);
        childTiles.push(child);
      }
    }
  }
  return loadBuildingsForBbox(originLat, originLon, bbox, childTiles.length, undefined, childTiles);
}
