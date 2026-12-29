import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import type { CanopyKind, CompactCanopy, CompactTrees } from '../shared/types.js';
import { fetchOpenFreeMapRawMvtZ14, loadIgnFootprints } from './buildingTiles.js';
import { fetchIgnWfsJson } from './ignClient.js';
import { loadHeightRaster, loadInfraredRaster } from './ignRasters.js';
import { coversWholeTile, detectTrees } from './lidarTrees.js';
import { getCombinedZ14OverpassEnrichment } from './overpass.js';
import { loadOrBuildCachedTile, peekOrWarmCachedTile } from './tileCache.js';
import {
  isInFranceCoverage,
  lonLatToTile,
  makeTileCoord,
  METERS_PER_DEG_LAT,
  metersPerDegLonAt,
  TILE_ZOOM,
  type TileCoord,
} from './tiles.js';

const VEG_TILE_VERSION = 'veg-v9';
const TTL_VEG_FULL_SECONDS = 7 * 24 * 3600;
const SURVEY_VERSION = 'lidar-v2';
const TTL_SURVEY_SECONDS = 60 * 24 * 3600;
const TTL_VEG_PARTIAL_SECONDS = 600; // 10 min on transient IGN/Overpass failure
const MAX_TREES_PER_Z15_TILE = 420;
/** LiDAR trees replace the scattered ones (up to 1,100 per tile), within the same GPU budget */
const MAX_LIDAR_TREES_PER_Z15_TILE = 1000;

interface CachedVegCanopy {
  /** Canopy height in meters */
  h: number;
  /** 0 = broadleaved, 1 = needleleaved, 2 = mixed */
  lt: 0 | 1 | 2;
  /** Botanical zone typology */
  kind?: CanopyKind;
  /** Flat [lon_u6, lat_u6, ...] closed outer ring */
  r: number[];
  /** Optional interior clearing rings [lon_u6, lat_u6, ...] */
  holes?: number[][];
  /** Bounding box [minLonU6, minLatU6, maxLonU6, maxLatU6] */
  b: [number, number, number, number];
}

interface CachedWaterPoly {
  /** Flat [lon_u6, lat_u6, ...] closed outer water ring */
  r: number[];
  /** Optional island rings [lon_u6, lat_u6, ...] inside the water body */
  islands?: number[][];
  /** Bounding box [minLonU6, minLatU6, maxLonU6, maxLatU6] */
  b: [number, number, number, number];
}

interface CachedVegTree {
  lonU6: number;
  latU6: number;
  h: number;
  rad: number;
  /** 0=broadleaf, 1=conifer, 2=columnar, 3=ornamental */
  sp: 0 | 1 | 2 | 3;
}

interface CachedParentVegTile {
  /** True when every upstream source (OSM, OpenFreeMap, IGN in France) answered */
  complete: boolean;
  /** True when `trees` lists every tree seen by LiDAR: canopies must then not be filled or shaded */
  surveyed?: boolean;
  canopies: CachedVegCanopy[];
  trees: CachedVegTree[];
  waters: CachedWaterPoly[];
}

function parseOsmTreeSpecies(tags: Record<string, string> | undefined): 0 | 1 | 2 | 3 {
  if (!tags) return 0;
  const leaf = String(tags.leaf_type ?? '').toLowerCase();
  const genus = String(tags.genus ?? tags.species ?? tags['species:en'] ?? tags.taxon ?? '').toLowerCase();
  if (
    genus.includes('cupress') ||
    genus.includes('populus') ||
    genus.includes('thuja') ||
    genus.includes('betula') ||
    genus.includes('cypr') ||
    genus.includes('peuplier')
  ) {
    return 2;
  }
  if (
    leaf === 'needleleaved' ||
    genus.includes('pinus') ||
    genus.includes('picea') ||
    genus.includes('abies') ||
    genus.includes('cedrus') ||
    genus.includes('larix') ||
    genus.includes('pseudotsuga') ||
    genus.includes('pin') ||
    genus.includes('sapin')
  ) {
    return 1;
  }
  if (
    genus.includes('prunus') ||
    genus.includes('magnolia') ||
    genus.includes('malus') ||
    genus.includes('olea') ||
    genus.includes('cercis') ||
    genus.includes('cerisier') ||
    genus.includes('olivier')
  ) {
    return 3;
  }
  return 0;
}

function deterministic01(a: number, b: number): number {
  const s = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

function parseTreeMeters(val: string | undefined): number {
  if (!val) return NaN;
  const n = parseFloat(String(val).trim().replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

function pointInFlatRingU6(lonU6: number, latU6: number, flat: number[]): boolean {
  let inside = false;
  const n = Math.floor(flat.length / 2);
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = flat[i * 2];
    const yi = flat[i * 2 + 1];
    const xj = flat[j * 2];
    const yj = flat[j * 2 + 1];
    const intersect =
      yi > latU6 !== yj > latU6 &&
      lonU6 < ((xj - xi) * (latU6 - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Perpendicular-distance simplification for closed geographic rings (preserves exact
 * clearing bays & concave contours without creating self-intersecting chords).
 */
function simplifyGeoRingU6(flat: number[], refLat: number, epsMeters = 3.0): number[] {
  const rawN = Math.floor(flat.length / 2);
  const n =
    rawN > 3 && flat[0] === flat[(rawN - 1) * 2] && flat[1] === flat[(rawN - 1) * 2 + 1]
      ? rawN - 1
      : rawN;
  if (n <= 5) return flat;

  const mPerLon = metersPerDegLonAt(refLat);
  const epsSq = epsMeters * epsMeters;
  let pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    pts.push([flat[i * 2], flat[i * 2 + 1]]);
  }

  for (let pass = 0; pass < 2 && pts.length > 5; pass++) {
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

function clipRingToBbox(
  pts: [number, number][],
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): [number, number][] {
  const clipEdge = (
    poly: [number, number][],
    inside: (p: [number, number]) => boolean,
    intersect: (a: [number, number], b: [number, number]) => [number, number]
  ): [number, number][] => {
    const out: [number, number][] = [];
    const n = poly.length;
    if (n < 3) return out;
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      const aIn = inside(a);
      const bIn = inside(b);
      if (aIn && bIn) {
        out.push(b);
      } else if (aIn && !bIn) {
        out.push(intersect(a, b));
      } else if (!aIn && bIn) {
        out.push(intersect(a, b));
        out.push(b);
      }
    }
    return out;
  };

  let res = pts;
  res = clipEdge(
    res,
    (p) => p[0] >= minX,
    (a, b) => {
      const t = (minX - a[0]) / (b[0] - a[0] || 1e-9);
      return [minX, a[1] + (b[1] - a[1]) * t];
    }
  );
  res = clipEdge(
    res,
    (p) => p[0] <= maxX,
    (a, b) => {
      const t = (maxX - a[0]) / (b[0] - a[0] || 1e-9);
      return [maxX, a[1] + (b[1] - a[1]) * t];
    }
  );
  res = clipEdge(
    res,
    (p) => p[1] >= minY,
    (a, b) => {
      const t = (minY - a[1]) / (b[1] - a[1] || 1e-9);
      return [a[0] + (b[0] - a[0]) * t, minY];
    }
  );
  res = clipEdge(
    res,
    (p) => p[1] <= maxY,
    (a, b) => {
      const t = (maxY - a[1]) / (b[1] - a[1] || 1e-9);
      return [a[0] + (b[0] - a[0]) * t, maxY];
    }
  );
  return res;
}

/**
 * Extracts forest/wood polygons (with clearing holes), urban park grass polygons,
 * AND water body polygons (with island holes) from OpenFreeMap Planet MVT z=14.
 * Note: deliberately skips `vt.layers.park`, which in OpenMapTiles encodes regional
 * administrative conservation/national-park boundaries that span lakes & oceans!
 */
async function fetchOpenFreeMapVegZ14(
  z14Tile: TileCoord
): Promise<{
  ok: boolean;
  woods: CachedVegCanopy[];
  parks: CachedVegCanopy[];
  waters: CachedWaterPoly[];
}> {
  try {
    const buf = await fetchOpenFreeMapRawMvtZ14(z14Tile.x, z14Tile.y);
    if (!buf || buf.byteLength === 0) return { ok: true, woods: [], parks: [], waters: [] };
    const vt = new VectorTile(new PbfReader(buf));

    const n = 2 ** z14Tile.z;
    const woods: CachedVegCanopy[] = [];
    const parks: CachedVegCanopy[] = [];
    const waters: CachedWaterPoly[] = [];

    const convertRing = (ring: { x: number; y: number }[], extent: number) => {
      const flat: number[] = [];
      let minLon = Infinity;
      let maxLon = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (let k = 0; k < ring.length; k++) {
        const lon = ((z14Tile.x + ring[k].x / extent) / n) * 360 - 180;
        const mercY = Math.PI * (1 - (2 * (z14Tile.y + ring[k].y / extent)) / n);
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
        if (lonU6 < minLon) minLon = lonU6;
        if (lonU6 > maxLon) maxLon = lonU6;
        if (latU6 < minLat) minLat = latU6;
        if (latU6 > maxLat) maxLat = latU6;
      }
      if (flat.length < 6) return null;
      if (flat[0] !== flat[flat.length - 2] || flat[1] !== flat[flat.length - 1]) {
        flat.push(flat[0], flat[1]);
      }
      if (flat.length < 8) return null;
      const simplified = simplifyGeoRingU6(flat, z14Tile.centerLat, 2.8);
      return {
        flat: simplified,
        bbox: [minLon, minLat, maxLon, maxLat] as [number, number, number, number],
      };
    };

    const lc = vt.layers.landcover;
    if (lc) {
      const extent = lc.extent || 4096;
      for (let i = 0; i < lc.length; i++) {
        const feat = lc.feature(i);
        if (feat.type !== 3) continue;
        const cls = feat.properties.class;
        const sub = feat.properties.subclass;
        const isWood = cls === 'wood';
        const isOrchard = cls === 'farmland' && sub === 'orchard';
        const isParkGrass =
          cls === 'grass' &&
          (sub === 'park' || sub === 'garden' || sub === 'recreation_ground');
        if (!isWood && !isParkGrass && !isOrchard) continue;

        const geom = feat.loadGeometry();
        let currentOuter: CachedVegCanopy | null = null;
        for (const ring of geom) {
          if (!ring || ring.length < 4) continue;
          let signed2 = 0;
          for (let k = 0; k < ring.length - 1; k++) {
            signed2 += ring[k].x * ring[k + 1].y - ring[k + 1].x * ring[k].y;
          }
          const absAreaPx = Math.abs(signed2) * 0.5;
          if (absAreaPx < (isWood ? 35 : 80)) continue;

          const converted = convertRing(ring, extent);
          if (!converted) continue;

          if (signed2 > 0) {
            const seed = deterministic01(converted.bbox[0] * 1e-4, converted.bbox[1] * 1e-4);
            currentOuter = {
              h: Math.round(
                ((isOrchard ? 5.2 : isWood ? 12.5 : 9.0) + seed * (isOrchard ? 1.8 : 3.0)) * 10
              ) / 10,
              lt: 0,
              kind: isOrchard ? 'orchard' : isWood ? 'wood' : 'park',
              r: converted.flat,
              b: converted.bbox,
            };
            (isWood || isOrchard ? woods : parks).push(currentOuter);
          } else if (currentOuter && absAreaPx >= 50) {
            if (!currentOuter.holes) currentOuter.holes = [];
            currentOuter.holes.push(converted.flat);
          }
        }
      }
    }

    // Extract cemeteries from landuse as leafy green park-like zones
    const lu = vt.layers.landuse;
    if (lu) {
      const extent = lu.extent || 4096;
      for (let i = 0; i < lu.length; i++) {
        const feat = lu.feature(i);
        if (feat.type !== 3) continue;
        const cls = feat.properties.class;
        if (cls !== 'cemetery') continue;
        const geom = feat.loadGeometry();
        let currentOuter: CachedVegCanopy | null = null;
        for (const ring of geom) {
          if (!ring || ring.length < 4) continue;
          let signed2 = 0;
          for (let k = 0; k < ring.length - 1; k++) {
            signed2 += ring[k].x * ring[k + 1].y - ring[k + 1].x * ring[k].y;
          }
          const absAreaPx = Math.abs(signed2) * 0.5;
          if (absAreaPx < 90) continue;
          const converted = convertRing(ring, extent);
          if (!converted) continue;
          if (signed2 > 0) {
            const seed = deterministic01(converted.bbox[0] * 1e-4, converted.bbox[1] * 1e-4);
            currentOuter = {
              h: Math.round((9.0 + seed * 3.0) * 10) / 10,
              lt: 0,
              kind: 'park',
              r: converted.flat,
              b: converted.bbox,
            };
            parks.push(currentOuter);
          } else if (currentOuter && absAreaPx >= 60) {
            if (!currentOuter.holes) currentOuter.holes = [];
            currentOuter.holes.push(converted.flat);
          }
        }
      }
    }

    // Extract water polygons (lakes, rivers, ponds, sea) to strictly mask out trees from water
    const waterLayer = vt.layers.water;
    if (waterLayer) {
      const extent = waterLayer.extent || 4096;
      for (let i = 0; i < waterLayer.length; i++) {
        const feat = waterLayer.feature(i);
        if (feat.type !== 3) continue;
        const geom = feat.loadGeometry();
        let currentWater: CachedWaterPoly | null = null;
        for (const ring of geom) {
          if (!ring || ring.length < 4) continue;
          let signed2 = 0;
          for (let k = 0; k < ring.length - 1; k++) {
            signed2 += ring[k].x * ring[k + 1].y - ring[k + 1].x * ring[k].y;
          }
          const absAreaPx = Math.abs(signed2) * 0.5;
          if (absAreaPx < 25) continue;
          const converted = convertRing(ring, extent);
          if (!converted) continue;
          if (signed2 > 0) {
            currentWater = {
              r: converted.flat,
              b: converted.bbox,
            };
            waters.push(currentWater);
          } else if (currentWater && absAreaPx >= 35) {
            if (!currentWater.islands) currentWater.islands = [];
            currentWater.islands.push(converted.flat);
          }
        }
      }
    }

    return { ok: true, woods, parks, waters };
  } catch (err) {
    console.warn(
      `[VegetationTile ${z14Tile.key}] OpenFreeMap failed:`,
      err instanceof Error ? err.message : err
    );
    return { ok: false, woods: [], parks: [], waters: [] };
  }
}

interface IgnVegWfsResponse {
  features?: {
    properties?: { nature?: string };
    geometry?: { type: string; coordinates: unknown };
  }[];
}

/**
 * Fetches IGN BD TOPO v3 `zone_de_vegetation` polygons for a parent z=14 tile in France.
 * Returns `null` when IGN is unavailable (as opposed to an area without vegetation).
 * Captures every forest, wood, park grove, wooded slope, orchard, and tree hedge from aerial + LiDAR.
 */
async function fetchIgnVegetationZ14(z14Tile: TileCoord): Promise<CachedVegCanopy[] | null> {
  if (!isInFranceCoverage(z14Tile.centerLat, z14Tile.centerLon)) return [];
  const { south, west, north, east } = z14Tile.bbox;
  const bboxStr = `${west.toFixed(6)},${south.toFixed(6)},${east.toFixed(6)},${north.toFixed(6)}`;
  const url =
    `https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature` +
    `&TYPENAMES=BDTOPO_V3:zone_de_vegetation&OUTPUTFORMAT=application/json` +
    `&COUNT=1500&PROPERTYNAME=nature,geometrie&BBOX=${bboxStr},CRS:84`;

  try {
    const json = await fetchIgnWfsJson<IgnVegWfsResponse>(url, { timeoutMs: 5_000, maxRetries: 1 });
    const feats = json.features ?? [];
    const out: CachedVegCanopy[] = [];

    const ringToU6 = (ring: [number, number][]) => {
      const flat: number[] = [];
      let minLon = Infinity;
      let maxLon = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (let k = 0; k < ring.length; k++) {
        const lon = ring[k][0];
        const lat = ring[k][1];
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
        if (lonU6 < minLon) minLon = lonU6;
        if (lonU6 > maxLon) maxLon = lonU6;
        if (latU6 < minLat) minLat = latU6;
        if (latU6 > maxLat) maxLat = latU6;
      }
      if (flat.length < 6) return null;
      if (flat[0] !== flat[flat.length - 2] || flat[1] !== flat[flat.length - 1]) {
        flat.push(flat[0], flat[1]);
      }
      if (flat.length < 8) return null;
      return {
        flat: simplifyGeoRingU6(flat, z14Tile.centerLat, 2.5),
        bbox: [minLon, minLat, maxLon, maxLat] as [number, number, number, number],
      };
    };

    for (const f of feats) {
      const nat = String(f.properties?.nature ?? '').toLowerCase();
      // Skip low non-tree landcover (vineyards, empty heath/scrub)
      if (nat.includes('vigne') || nat.includes('lande')) continue;

      const lt: 0 | 1 | 2 = nat.includes('conif')
        ? 1
        : nat.includes('mixte')
          ? 2
          : 0;
      const isPoplar = nat.includes('peupl');
      const isOrchard = nat.includes('verger');
      const isHedge = nat.includes('haie');
      const isOpenWood =
        !isPoplar &&
        !isOrchard &&
        !isHedge &&
        (nat.includes('ouvert') || (nat.includes('bois') && !nat.includes('ferm')));
      const kind: CanopyKind = isPoplar
        ? 'poplar'
        : isOrchard
          ? 'orchard'
          : isHedge
            ? 'hedge'
            : isOpenWood
              ? 'open'
              : 'wood';

      const geom = f.geometry;
      if (!geom) continue;
      const polys: [number, number][][][] =
        geom.type === 'MultiPolygon'
          ? (geom.coordinates as [number, number][][][])
          : geom.type === 'Polygon'
            ? [geom.coordinates as [number, number][][]]
            : [];

      for (const poly of polys) {
        if (!poly[0] || poly[0].length < 4) continue;
        const outer = ringToU6(poly[0]);
        if (!outer) continue;

        const holes: number[][] = [];
        for (let r = 1; r < poly.length; r++) {
          if (!poly[r] || poly[r].length < 4) continue;
          const h = ringToU6(poly[r]);
          if (h) holes.push(h.flat);
        }

        const seed = deterministic01(outer.bbox[0] * 1e-4, outer.bbox[1] * 1e-4);
        const h = isHedge
          ? 3.8 + seed * 2.0
          : isOrchard
            ? 4.8 + seed * 2.0
            : isPoplar
              ? 15.5 + seed * 4.0
              : isOpenWood
                ? 10.0 + seed * 3.5
                : lt === 1
                  ? 14.5 + seed * 4.0
                  : 12.5 + seed * 3.8;

        out.push({
          h: Math.round(h * 10) / 10,
          lt,
          kind,
          r: outer.flat,
          ...(holes.length > 0 ? { holes } : {}),
          b: outer.bbox,
        });
      }
    }
    return out;
  } catch (err) {
    console.warn(
      `[VegetationTile ${z14Tile.key}] IGN WFS failed:`,
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

/** Marks the pixels covered by flat microdegree rings (even-odd scanline fill) */
function rasterizeRings(rings: number[][], tile: TileCoord, size: number): Uint8Array {
  const mask = new Uint8Array(size * size);
  const { west, east, north, south } = tile.bbox;
  const toX = (lonU6: number) => ((lonU6 / 1e6 - west) / (east - west)) * size - 0.5;
  const toY = (latU6: number) => ((north - latU6 / 1e6) / (north - south)) * size - 0.5;
  for (const ring of rings) {
    let minY = Infinity;
    let maxY = -Infinity;
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i + 1 < ring.length; i += 2) {
      xs.push(toX(ring[i]));
      const y = toY(ring[i + 1]);
      ys.push(y);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    for (let y = Math.max(0, Math.ceil(minY)); y <= Math.min(size - 1, Math.floor(maxY)); y++) {
      const crossings: number[] = [];
      for (let i = 0; i + 1 < xs.length; i++) {
        if (ys[i] > y !== ys[i + 1] > y) {
          crossings.push(xs[i] + ((y - ys[i]) / (ys[i + 1] - ys[i])) * (xs[i + 1] - xs[i]));
        }
      }
      crossings.sort((a, b) => a - b);
      for (let c = 0; c + 1 < crossings.length; c += 2) {
        const from = Math.max(0, Math.ceil(crossings[c]));
        const to = Math.min(size - 1, Math.floor(crossings[c + 1]));
        for (let x = from; x <= to; x++) mask[y * size + x] = 1;
      }
    }
  }
  return mask;
}

/** Neighbouring crowns overlap, and a drawn crown is a bit narrower than its nominal radius */
const CROWN_SPREAD = 1.15;
const MAX_CROWN_RATIO = 0.52;

type TreeSurvey =
  | { status: 'surveyed'; trees: CachedVegTree[] }
  /** Outside France, or LiDAR HD not published here yet */
  | { status: 'uncovered' }
  | { status: 'failed' };

async function surveyLidarTrees(z14Tile: TileCoord): Promise<TreeSurvey> {
  try {
    // Buildings first: see `fetchIgnParentZ14`
    const footprints = await loadIgnFootprints(z14Tile);
    const [height, infrared] = await Promise.all([
      loadHeightRaster(z14Tile),
      loadInfraredRaster(z14Tile),
    ]);
    if (height === 'uncovered') return { status: 'uncovered' };
    // Without infrared, bridges and awnings would pass for trees
    if (!height || !infrared) return { status: 'failed' };
    // Border tiles keep the worldwide sources, which know both sides
    if (!coversWholeTile(height, infrared)) return { status: 'uncovered' };

    const { size } = height;
    const buildings = rasterizeRings(footprints, z14Tile, size);
    const { west, east, north, south } = z14Tile.bbox;
    const metersPerPixel = ((east - west) * metersPerDegLonAt(z14Tile.centerLat)) / size;
    const detected = detectTrees(
      height,
      infrared,
      (i) => buildings[i] === 1,
      metersPerPixel,
      MAX_LIDAR_TREES_PER_Z15_TILE
    );
    return {
      status: 'surveyed',
      trees: detected.map((t) => ({
        lonU6: Math.round((west + ((t.px + 0.5) / size) * (east - west)) * 1e6),
        latU6: Math.round((north - ((t.py + 0.5) / size) * (north - south)) * 1e6),
        h: Math.round(t.heightM * 10) / 10,
        // A crown wider than its tree is tall is a clump of small trees, not one flat tree
        rad: Math.round(Math.min(t.radiusM * CROWN_SPREAD, t.heightM * MAX_CROWN_RATIO) * 10) / 10,
        sp: 0,
      })),
    };
  } catch (err) {
    console.warn(
      `[VegetationTile ${z14Tile.key}] LiDAR tree survey failed:`,
      err instanceof Error ? err.message : err
    );
    return { status: 'failed' };
  }
}

const SAME_TREE_M = 6;
const MAX_CROWN_REACH_M = 11;

/**
 * Surveyed trees, given the species of the closest OSM tree or of the wood they stand in, plus the
 * OSM trees the survey missed (planted since the flight, or too slender to be measured).
 */
export function mergeTrees(
  surveyed: CachedVegTree[],
  osmTrees: CachedVegTree[],
  isConiferWood: (lonU6: number, latU6: number) => boolean,
  mPerLon: number
): CachedVegTree[] {
  const cellLon = (MAX_CROWN_REACH_M / mPerLon) * 1e6;
  const cellLat = (MAX_CROWN_REACH_M / METERS_PER_DEG_LAT) * 1e6;
  const merged: CachedVegTree[] = surveyed.map((t) => ({ ...t, sp: 0 }));
  const matchM = new Array<number>(merged.length).fill(SAME_TREE_M);
  const grid = new Map<string, number[]>();
  merged.forEach((t, i) => {
    const key = `${Math.floor(t.lonU6 / cellLon)}_${Math.floor(t.latU6 / cellLat)}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  });

  const missed: CachedVegTree[] = [];
  for (const osm of osmTrees) {
    const gx = Math.floor(osm.lonU6 / cellLon);
    const gy = Math.floor(osm.latU6 / cellLat);
    let isSeen = false;
    for (let x = gx - 1; x <= gx + 1; x++) {
      for (let y = gy - 1; y <= gy + 1; y++) {
        for (const i of grid.get(`${x}_${y}`) ?? []) {
          const d = Math.hypot(
            ((osm.lonU6 - merged[i].lonU6) / 1e6) * mPerLon,
            ((osm.latU6 - merged[i].latU6) / 1e6) * METERS_PER_DEG_LAT
          );
          // Already drawn: same trunk, or standing under this crown
          if (d < Math.max(SAME_TREE_M, merged[i].rad)) isSeen = true;
          if (d < matchM[i]) {
            matchM[i] = d;
            merged[i].sp = osm.sp;
          }
        }
      }
    }
    if (!isSeen) missed.push(osm);
  }

  merged.forEach((t, i) => {
    if (matchM[i] === SAME_TREE_M && isConiferWood(t.lonU6, t.latU6)) t.sp = 1;
  });
  return [...merged, ...missed];
}

function isInsideCanopy(lonU6: number, latU6: number, c: CachedVegCanopy): boolean {
  if (lonU6 < c.b[0] || lonU6 > c.b[2] || latU6 < c.b[1] || latU6 > c.b[3]) return false;
  if (!pointInFlatRingU6(lonU6, latU6, c.r)) return false;
  return !c.holes?.some((hole) => pointInFlatRingU6(lonU6, latU6, hole));
}

/**
 * Vegetation of a z=14 tile, with the LiDAR trees as soon as they are known. The survey takes a few
 * seconds and never delays the answer: until then `isSurveyPending` tells callers to ask again.
 */
async function loadParentVegTile(
  z14Tile: TileCoord
): Promise<{ value: CachedParentVegTile; hit: boolean; isSurveyPending: boolean }> {
  const baseKey = `${VEG_TILE_VERSION}/${z14Tile.key}`;
  const inFrance = isInFranceCoverage(z14Tile.centerLat, z14Tile.centerLon);
  const [base, survey] = await Promise.all([
    loadOrBuildCachedTile(baseKey, () => buildParentVegTile(z14Tile)),
    inFrance
      ? peekOrWarmCachedTile<TreeSurvey>(`${SURVEY_VERSION}/${z14Tile.key}`, async () => {
          const data = await surveyLidarTrees(z14Tile);
          const ttlSeconds = data.status === 'failed' ? TTL_VEG_PARTIAL_SECONDS : TTL_SURVEY_SECONDS;
          return { data, ttlSeconds };
        })
      : Promise.resolve<TreeSurvey>({ status: 'uncovered' }),
  ]);
  if (survey?.status !== 'surveyed') {
    const complete = base.value.complete && survey?.status === 'uncovered';
    return { value: { ...base.value, complete }, hit: base.hit, isSurveyPending: survey === null };
  }

  const { value: merged } = await loadOrBuildCachedTile(`${baseKey}_${SURVEY_VERSION}`, async () => {
    const conifers = base.value.canopies.filter((c) => c.lt === 1);
    const trees = mergeTrees(
      survey.trees,
      base.value.trees,
      (lonU6, latU6) => conifers.some((c) => isInsideCanopy(lonU6, latU6, c)),
      metersPerDegLonAt(z14Tile.centerLat)
    );
    return {
      data: { ...base.value, surveyed: true, trees },
      ttlSeconds: base.value.complete ? TTL_VEG_FULL_SECONDS : TTL_VEG_PARTIAL_SECONDS,
    };
  });
  return { value: merged, hit: base.hit, isSurveyPending: false };
}

async function buildParentVegTile(
  z14Tile: TileCoord
): Promise<{ data: CachedParentVegTile; ttlSeconds: number }> {
  const inFrance = isInFranceCoverage(z14Tile.centerLat, z14Tile.centerLon);

  const [ignResult, ofmVeg, osm] = await Promise.all([
    fetchIgnVegetationZ14(z14Tile),
    fetchOpenFreeMapVegZ14(z14Tile),
    getCombinedZ14OverpassEnrichment(z14Tile, !inFrance),
  ]);
  const ignWoods = ignResult ?? [];

  const waters = ofmVeg.waters;

  const isInsideWater = (lonU6: number, latU6: number): boolean => {
    for (let i = 0; i < waters.length; i++) {
      const w = waters[i];
      if (lonU6 < w.b[0] || lonU6 > w.b[2] || latU6 < w.b[1] || latU6 > w.b[3]) continue;
      if (!pointInFlatRingU6(lonU6, latU6, w.r)) continue;
      let onIsland = false;
      if (w.islands) {
        for (const isl of w.islands) {
          if (pointInFlatRingU6(lonU6, latU6, isl)) {
            onIsland = true;
            break;
          }
        }
      }
      if (!onIsland) return true;
    }
    return false;
  };

  // Merge IGN BD TOPO + non-overlapping OpenFreeMap woods so border tiles (Geneva/Strasbourg/Lille/Nice)
  // never lose cross-border forests while keeping IGN's high-detail vegetation in France.
  const baseWoods: CachedVegCanopy[] = [...ignWoods];
  for (const ow of ofmVeg.woods) {
    const cLon = Math.round((ow.b[0] + ow.b[2]) * 0.5);
    const cLat = Math.round((ow.b[1] + ow.b[3]) * 0.5);
    let coveredByIgn = false;
    for (let i = 0; i < ignWoods.length; i++) {
      if (isInsideCanopy(cLon, cLat, ignWoods[i])) {
        coveredByIgn = true;
        break;
      }
    }
    if (!coveredByIgn) baseWoods.push(ow);
  }

  const canopies: CachedVegCanopy[] = [...baseWoods];
  const trees: CachedVegTree[] = [];
  let addedOsmParks = 0;

  if (osm && osm.elements.length > 0) {
    const nodesById = new Map<number, { lon: number; lat: number }>();
    for (const el of osm.elements) {
      if (el.type === 'node' && el.lon !== undefined && el.lat !== undefined) {
        nodesById.set(el.id, { lon: el.lon, lat: el.lat });
      }
    }

    const mPerLon = metersPerDegLonAt(z14Tile.centerLat);

    // 1. Enrich woods with OSM leaf_type/height AND add small OSM woods + urban parks/gardens
    for (const el of osm.elements) {
      if (el.type !== 'way' || !el.tags || !el.nodes || el.nodes.length < 4) continue;
      const t = el.tags;
      const isWood = t.natural === 'wood' || t.landuse === 'forest';
      const isPark = t.leisure === 'park' || t.leisure === 'garden';
      if (!isWood && !isPark) continue;

      const rawLeaf = String(t.leaf_type ?? '').toLowerCase();
      const lt: 0 | 1 | 2 = rawLeaf === 'needleleaved' ? 1 : rawLeaf === 'mixed' ? 2 : 0;
      const flat: number[] = [];
      let minLon = Infinity;
      let maxLon = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;

      for (let i = 0; i < el.nodes.length; i++) {
        const nd = nodesById.get(el.nodes[i]);
        if (!nd) continue;
        const lonU6 = Math.round(nd.lon * 1e6);
        const latU6 = Math.round(nd.lat * 1e6);
        if (
          flat.length >= 2 &&
          flat[flat.length - 2] === lonU6 &&
          flat[flat.length - 1] === latU6
        ) {
          continue;
        }
        flat.push(lonU6, latU6);
        if (lonU6 < minLon) minLon = lonU6;
        if (lonU6 > maxLon) maxLon = lonU6;
        if (latU6 < minLat) minLat = latU6;
        if (latU6 > maxLat) maxLat = latU6;
      }
      if (flat.length < 6) continue;
      if (flat[0] !== flat[flat.length - 2] || flat[1] !== flat[flat.length - 1]) {
        flat.push(flat[0], flat[1]);
      }
      if (flat.length < 8) continue;

      const spanX = ((maxLon - minLon) / 1e6) * mPerLon;
      const spanY = ((maxLat - minLat) / 1e6) * METERS_PER_DEG_LAT;
      if (isWood && spanX < 10 && spanY < 10) continue;
      if (isPark && (spanX < 18 || spanY < 18)) continue;

      const cLonU6 = Math.round((minLon + maxLon) * 0.5);
      const cLatU6 = Math.round((minLat + maxLat) * 0.5);
      const parsedH = parseTreeMeters(t.height);

      // Check if an existing dense wood canopy already covers this polygon
      let matchedExisting: CachedVegCanopy | null = null;
      for (let i = 0; i < baseWoods.length; i++) {
        if (isInsideCanopy(cLonU6, cLatU6, baseWoods[i])) {
          matchedExisting = baseWoods[i];
          break;
        }
      }

      if (matchedExisting) {
        if (isWood) {
          if (lt > 0 && matchedExisting.lt === 0) matchedExisting.lt = lt;
          if (Number.isFinite(parsedH)) matchedExisting.h = Math.max(5, Math.min(24, parsedH));
        }
        continue;
      }

      const seed = deterministic01(minLon * 1e-4, minLat * 1e-4);
      const h = Number.isFinite(parsedH)
        ? Math.max(5, Math.min(24, parsedH))
        : isPark
          ? 8.5 + seed * 3.5
          : lt === 1
            ? 14.0 + seed * 3.5
            : 12.0 + seed * 3.5;

      if (isPark) addedOsmParks++;
      canopies.push({
        h: Math.round(h * 10) / 10,
        lt,
        kind: isPark ? 'park' : 'wood',
        r: simplifyGeoRingU6(flat, z14Tile.centerLat, 2.5),
        b: [minLon, minLat, maxLon, maxLat],
      });
    }

    const isInsideDenseWood = (lonU6: number, latU6: number): boolean => {
      for (let i = 0; i < canopies.length; i++) {
        if (canopies[i].kind === 'park') continue;
        if (isInsideCanopy(lonU6, latU6, canopies[i])) return true;
      }
      return false;
    };

    // 2. OSM natural=tree_row (sample evenly every ~9.5 m along the tree line)
    for (const el of osm.elements) {
      if (el.type !== 'way' || el.tags?.natural !== 'tree_row' || !el.nodes || el.nodes.length < 2) {
        continue;
      }
      const parsedH = parseTreeMeters(el.tags.height);
      const sp = parseOsmTreeSpecies(el.tags);
      let carryM = 0;
      for (let i = 0; i + 1 < el.nodes.length; i++) {
        const a = nodesById.get(el.nodes[i]);
        const b = nodesById.get(el.nodes[i + 1]);
        if (!a || !b) continue;
        const dx = (b.lon - a.lon) * mPerLon;
        const dy = (b.lat - a.lat) * METERS_PER_DEG_LAT;
        const segLen = Math.hypot(dx, dy);
        if (segLen < 1) continue;
        let dist = carryM;
        while (dist <= segLen) {
          const frac = dist / segLen;
          const lonU6 = Math.round((a.lon + (b.lon - a.lon) * frac) * 1e6);
          const latU6 = Math.round((a.lat + (b.lat - a.lat) * frac) * 1e6);
          if (!isInsideDenseWood(lonU6, latU6) && !isInsideWater(lonU6, latU6)) {
            const seed = deterministic01(lonU6 * 1e-3, latU6 * 1e-3);
            const h = Number.isFinite(parsedH)
              ? Math.max(4, Math.min(20, parsedH))
              : sp === 2
                ? 11.0 + seed * 4.5
                : 7.5 + seed * 3.5;
            const rad = sp === 2 ? 2.0 + seed * 0.9 : 2.8 + seed * 1.4;
            trees.push({
              lonU6,
              latU6,
              h: Math.round(h * 10) / 10,
              rad: Math.round(rad * 10) / 10,
              sp,
            });
          }
          dist += 9.5;
        }
        carryM = dist - segLen;
      }
    }

    // 3. OSM individual natural=tree nodes (skip those already inside dense forest canopies or water)
    const seenTreeCells = new Set<string>();
    for (const el of osm.elements) {
      if (el.type !== 'node' || el.tags?.natural !== 'tree' || el.lon === undefined || el.lat === undefined) {
        continue;
      }
      const lonU6 = Math.round(el.lon * 1e6);
      const latU6 = Math.round(el.lat * 1e6);
      const cellKey = `${Math.round(lonU6 / 45)}_${Math.round(latU6 / 35)}`;
      if (seenTreeCells.has(cellKey)) continue;
      if (isInsideDenseWood(lonU6, latU6) || isInsideWater(lonU6, latU6)) continue;
      seenTreeCells.add(cellKey);

      const parsedH = parseTreeMeters(el.tags.height);
      const parsedCrown = parseTreeMeters(el.tags.diameter_crown);
      const sp = parseOsmTreeSpecies(el.tags);
      const seed = deterministic01(lonU6 * 1e-3, latU6 * 1e-3);
      const h = Number.isFinite(parsedH)
        ? Math.max(3.5, Math.min(24, parsedH))
        : sp === 2
          ? 10.5 + seed * 4.5
          : 7.0 + seed * 4.5;
      const rad = Number.isFinite(parsedCrown)
        ? Math.max(1.8, Math.min(8.5, parsedCrown * 0.5))
        : sp === 2
          ? 1.9 + seed * 1.0
          : 2.6 + seed * 1.9;

      trees.push({
        lonU6,
        latU6,
        h: Math.round(h * 10) / 10,
        rad: Math.round(rad * 10) / 10,
        sp,
      });
    }
  }

  // Always add non-overlapping OpenFreeMap park polygons as fallback when OSM didn't return parks
  if (addedOsmParks === 0 && ofmVeg.parks.length > 0) {
    for (const op of ofmVeg.parks) {
      const cLon = Math.round((op.b[0] + op.b[2]) * 0.5);
      const cLat = Math.round((op.b[1] + op.b[3]) * 0.5);
      let covered = false;
      for (let i = 0; i < baseWoods.length; i++) {
        if (isInsideCanopy(cLon, cLat, baseWoods[i])) {
          covered = true;
          break;
        }
      }
      if (!covered) canopies.push(op);
    }
  }

  const complete = osm !== null && ofmVeg.ok && ignResult !== null;
  return {
    data: { complete, canopies, trees, waters },
    ttlSeconds: complete ? TTL_VEG_FULL_SECONDS : TTL_VEG_PARTIAL_SECONDS,
  };
}

function clipAndCompactLocalRing(
  geoFlat: number[],
  originLon: number,
  originLat: number,
  mPerLon: number,
  tileMinX: number,
  tileMinY: number,
  tileMaxX: number,
  tileMaxY: number,
  minAreaM2: number
): number[] | null {
  const localPts: [number, number][] = [];
  const nPairs = Math.floor(geoFlat.length / 2);
  for (let i = 0; i < nPairs; i++) {
    const x = (geoFlat[i * 2] / 1e6 - originLon) * mPerLon;
    const y = (geoFlat[i * 2 + 1] / 1e6 - originLat) * METERS_PER_DEG_LAT;
    if (
      localPts.length > 0 &&
      Math.abs(x - localPts[localPts.length - 1][0]) < 0.5 &&
      Math.abs(y - localPts[localPts.length - 1][1]) < 0.5
    ) {
      continue;
    }
    localPts.push([x, y]);
  }
  if (
    localPts.length > 2 &&
    Math.hypot(
      localPts[0][0] - localPts[localPts.length - 1][0],
      localPts[0][1] - localPts[localPts.length - 1][1]
    ) < 0.5
  ) {
    localPts.pop();
  }
  if (localPts.length < 3) return null;

  const clipped = clipRingToBbox(
    localPts,
    tileMinX - 1.5,
    tileMinY - 1.5,
    tileMaxX + 1.5,
    tileMaxY + 1.5
  );
  if (clipped.length < 3) return null;

  let area2 = 0;
  for (let i = 0; i < clipped.length; i++) {
    const j = (i + 1) % clipped.length;
    area2 += clipped[i][0] * clipped[j][1] - clipped[j][0] * clipped[i][1];
  }
  if (Math.abs(area2) * 0.5 < minAreaM2) return null;

  const flat: number[] = [];
  let prevX = Infinity;
  let prevY = Infinity;
  for (let i = 0; i < clipped.length; i++) {
    const x = Math.round(clipped[i][0] * 2) / 2;
    const y = Math.round(clipped[i][1] * 2) / 2;
    if (Math.hypot(x - prevX, y - prevY) < 1.0 && i > 0) continue;
    flat.push(x, y);
    prevX = x;
    prevY = y;
  }
  return flat.length >= 6 ? flat : null;
}

/**
 * Loads 3D canopy polygons (with interior clearings) + isolated/row trees for a single z=15 tile.
 */
export async function loadVegetationForZ15Tile(
  tile: TileCoord
): Promise<{ canopies: CompactCanopy[]; trees: CompactTrees; complete: boolean; isSurveyPending: boolean }> {
  const z14x = tile.z === 15 ? tile.x >> 1 : tile.x;
  const z14y = tile.z === 15 ? tile.y >> 1 : tile.y;
  const parentTile = makeTileCoord(z14x, z14y, TILE_ZOOM);

  try {
    const res = await loadParentVegTile(parentTile);
    const parent = res.value;

    const originLon = tile.centerLon;
    const originLat = tile.centerLat;
    const mPerLon = metersPerDegLonAt(originLat);

    const tileMinX = (tile.bbox.west - originLon) * mPerLon;
    const tileMaxX = (tile.bbox.east - originLon) * mPerLon;
    const tileMinY = (tile.bbox.south - originLat) * METERS_PER_DEG_LAT;
    const tileMaxY = (tile.bbox.north - originLat) * METERS_PER_DEG_LAT;
    const tileWestU6 = Math.round(tile.bbox.west * 1e6);
    const tileEastU6 = Math.round(tile.bbox.east * 1e6);
    const tileSouthU6 = Math.round(tile.bbox.south * 1e6);
    const tileNorthU6 = Math.round(tile.bbox.north * 1e6);

    // Pre-clip water polygons overlapping this z=15 tile so trees NEVER appear in lakes/rivers/ponds
    const tileWaters: { flat: number[]; b: [number, number, number, number]; islands?: number[][] }[] = [];
    for (const w of parent.waters ?? []) {
      if (
        w.b[2] < tileWestU6 ||
        w.b[0] > tileEastU6 ||
        w.b[3] < tileSouthU6 ||
        w.b[1] > tileNorthU6
      ) {
        continue;
      }
      const wFlat = clipAndCompactLocalRing(
        w.r,
        originLon,
        originLat,
        mPerLon,
        tileMinX,
        tileMinY,
        tileMaxX,
        tileMaxY,
        40
      );
      if (wFlat) {
        tileWaters.push({ flat: wFlat, b: w.b, islands: w.islands });
      }
    }

    const canopies: CompactCanopy[] = [];
    // Every surveyed tree is already listed one by one
    for (const c of parent.surveyed ? [] : parent.canopies) {
      if (
        c.b[2] < tileWestU6 ||
        c.b[0] > tileEastU6 ||
        c.b[3] < tileSouthU6 ||
        c.b[1] > tileNorthU6
      ) {
        continue;
      }

      const outerFlat = clipAndCompactLocalRing(
        c.r,
        originLon,
        originLat,
        mPerLon,
        tileMinX,
        tileMinY,
        tileMaxX,
        tileMaxY,
        60
      );
      if (!outerFlat) continue;

      let localHoles: number[][] | undefined;
      if (c.holes && c.holes.length > 0) {
        for (const h of c.holes) {
          const holeFlat = clipAndCompactLocalRing(
            h,
            originLon,
            originLat,
            mPerLon,
            tileMinX,
            tileMinY,
            tileMaxX,
            tileMaxY,
            80
          );
          if (holeFlat) {
            if (!localHoles) localHoles = [];
            localHoles.push(holeFlat);
          }
        }
      }

      // Apply overlapping water polygons as strict exclusion holes (preserving wooded islands!)
      if (tileWaters.length > 0) {
        const cLonMid = Math.round((c.b[0] + c.b[2]) * 0.5);
        const cLatMid = Math.round((c.b[1] + c.b[3]) * 0.5);
        for (let wi = 0; wi < tileWaters.length; wi++) {
          const tw = tileWaters[wi];
          if (
            tw.b[2] < c.b[0] ||
            tw.b[0] > c.b[2] ||
            tw.b[3] < c.b[1] ||
            tw.b[1] > c.b[3]
          ) {
            continue;
          }
          // Skip masking if this canopy is actually sitting on an island inside the water polygon
          let onIsland = false;
          if (tw.islands) {
            for (const isl of tw.islands) {
              if (pointInFlatRingU6(cLonMid, cLatMid, isl)) {
                onIsland = true;
                break;
              }
            }
          }
          if (onIsland) continue;
          if (!localHoles) localHoles = [];
          localHoles.push(tw.flat);
        }
      }

      canopies.push({
        h: c.h,
        lt: c.lt,
        ...(c.kind ? { kind: c.kind } : {}),
        r: outerFlat,
        ...(localHoles && localHoles.length > 0 ? { holes: localHoles } : {}),
      });
    }

    const ownedTrees: CachedVegTree[] = [];
    for (const tr of parent.trees) {
      const owner = lonLatToTile(tr.lonU6 / 1e6, tr.latU6 / 1e6, tile.z);
      if (owner.x === tile.x && owner.y === tile.y) {
        ownedTrees.push(tr);
      }
    }

    const maxTrees = parent.surveyed ? MAX_LIDAR_TREES_PER_Z15_TILE : MAX_TREES_PER_Z15_TILE;
    const stride =
      ownedTrees.length > maxTrees
        ? Math.ceil(ownedTrees.length / maxTrees)
        : 1;
    const trees: CompactTrees = [];
    for (let i = 0; i < ownedTrees.length; i += stride) {
      const tr = ownedTrees[i];
      const lx = Math.round(((tr.lonU6 / 1e6 - originLon) * mPerLon) * 2) / 2;
      const ly = Math.round(((tr.latU6 / 1e6 - originLat) * METERS_PER_DEG_LAT) * 2) / 2;
      trees.push(lx, ly, tr.h, tr.rad, tr.sp ?? 0);
    }

    return { canopies, trees, complete: parent.complete, isSurveyPending: res.isSurveyPending };
  } catch (err) {
    console.warn(`[VegetationTile] Failed for ${tile.key}:`, err instanceof Error ? err.message : err);
    return { canopies: [], trees: [], complete: false, isSurveyPending: false };
  }
}

export interface LocalVegetationCanopy {
  h: number;
  leafType: 'needleleaved' | 'broadleaved' | 'mixed';
  kind: CanopyKind;
  /** Trees of this area are listed one by one: the outline itself casts no shade */
  surveyed?: boolean;
  b: [number, number, number, number];
  r: [number, number][];
  holes?: [number, number][][];
}

export interface LocalVegetationTree {
  x: number;
  y: number;
  h: number;
  rad: number;
  sp: 0 | 1 | 2 | 3;
}

export interface LocalWaterPoly {
  b: [number, number, number, number];
  r: [number, number][];
  islands?: [number, number][][];
}

/**
 * Loads cached z=14 parent vegetation tiles (IGN BD TOPO canopies + holes + OSM trees/tree_rows
 * + OpenFreeMap water polygons) projected into the router's local meter coordinate frame — zero
 * extra network fetches when the 3D map has already loaded the same neighborhood.
 */
export async function loadVegetationForZ14Tiles(
  originLat: number,
  originLon: number,
  z14Tiles: TileCoord[]
): Promise<{
  canopies: LocalVegetationCanopy[];
  trees: LocalVegetationTree[];
  waters: LocalWaterPoly[];
  /** Local extents of the tiles whose trees all come from LiDAR */
  surveyedAreas: [number, number, number, number][];
  isSurveyPending: boolean;
  cacheStatus: 'HIT' | 'PARTIAL' | 'MISS';
}> {
  const loaded = await Promise.all(
    z14Tiles.map(async (t) => {
      const parentTile = t.z === TILE_ZOOM ? t : makeTileCoord(t.x >> 1, t.y >> 1, TILE_ZOOM);
          try {
        const res = await loadParentVegTile(parentTile);
        return { tile: parentTile, parent: res.value, hit: res.hit, isPending: res.isSurveyPending };
      } catch (err) {
        console.warn(`[VegetationTile z14] Skipped ${parentTile.key}:`, err instanceof Error ? err.message : err);
        return { tile: parentTile, parent: null, hit: false, isPending: false };
      }
    })
  );

  const hits = loaded.filter((x) => x.hit).length;
  const cacheStatus: 'HIT' | 'PARTIAL' | 'MISS' =
    hits === loaded.length ? 'HIT' : hits === 0 ? 'MISS' : 'PARTIAL';

  const mPerLon = metersPerDegLonAt(originLat);
  const canopies: LocalVegetationCanopy[] = [];
  const seenCanopySig = new Set<string>();
  const trees: LocalVegetationTree[] = [];
  const seenTreeCells = new Set<string>();
  const waters: LocalWaterPoly[] = [];
  const seenWaterSig = new Set<string>();

  const toLocalRing = (
    geoFlat: number[]
  ): { r: [number, number][]; b: [number, number, number, number] } | null => {
    const r: [number, number][] = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i + 1 < geoFlat.length; i += 2) {
      const x = Math.round(((geoFlat[i] / 1e6 - originLon) * mPerLon) * 10) / 10;
      const y = Math.round(((geoFlat[i + 1] / 1e6 - originLat) * METERS_PER_DEG_LAT) * 10) / 10;
      r.push([x, y]);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    if (r.length < 3) return null;
    return { r, b: [minX, minY, maxX, maxY] };
  };

  const surveyedAreas = loaded
    .filter((item) => item.parent?.surveyed)
    .map(({ tile: { bbox } }): [number, number, number, number] => [
      (bbox.west - originLon) * mPerLon,
      (bbox.south - originLat) * METERS_PER_DEG_LAT,
      (bbox.east - originLon) * mPerLon,
      (bbox.north - originLat) * METERS_PER_DEG_LAT,
    ]);

  for (const item of loaded) {
    if (!item.parent) continue;
    for (const c of item.parent.canopies) {
      const sig = `${c.kind ?? 'wood'}_${c.b[0]}_${c.b[1]}_${c.b[2]}_${c.b[3]}`;
      if (seenCanopySig.has(sig)) continue;
      seenCanopySig.add(sig);

      const outer = toLocalRing(c.r);
      if (!outer) continue;
      let holes: [number, number][][] | undefined;
      if (c.holes && c.holes.length > 0) {
        const list: [number, number][][] = [];
        for (const hr of c.holes) {
          const lh = toLocalRing(hr);
          if (lh) list.push(lh.r);
        }
        if (list.length > 0) holes = list;
      }
      canopies.push({
        h: c.h,
        leafType: c.lt === 1 ? 'needleleaved' : c.lt === 2 ? 'mixed' : 'broadleaved',
        kind: c.kind ?? 'wood',
        b: outer.b,
        r: outer.r,
        ...(holes ? { holes } : {}),
        ...(item.parent.surveyed ? { surveyed: true } : {}),
      });
    }

    for (const tr of item.parent.trees) {
      const x = Math.round(((tr.lonU6 / 1e6 - originLon) * mPerLon) * 10) / 10;
      const y = Math.round(((tr.latU6 / 1e6 - originLat) * METERS_PER_DEG_LAT) * 10) / 10;
      const cellKey = `${Math.round(x / 2)}_${Math.round(y / 2)}`;
      if (seenTreeCells.has(cellKey)) continue;
      seenTreeCells.add(cellKey);
      trees.push({ x, y, h: tr.h, rad: tr.rad, sp: tr.sp ?? 0 });
    }

    for (const w of item.parent.waters ?? []) {
      const sig = `${w.b[0]}_${w.b[1]}_${w.b[2]}_${w.b[3]}`;
      if (seenWaterSig.has(sig)) continue;
      seenWaterSig.add(sig);
      const outer = toLocalRing(w.r);
      if (!outer) continue;
      let islands: [number, number][][] | undefined;
      if (w.islands && w.islands.length > 0) {
        const list: [number, number][][] = [];
        for (const isl of w.islands) {
          const li = toLocalRing(isl);
          if (li) list.push(li.r);
        }
        if (list.length > 0) islands = list;
      }
      waters.push({ b: outer.b, r: outer.r, ...(islands ? { islands } : {}) });
    }
  }

  const isSurveyPending = loaded.some((item) => item.isPending);
  return { canopies, trees, waters, surveyedAreas, isSurveyPending, cacheStatus };
}
