import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import type { CityBbox, StopCategory } from '../shared/types.js';
import { getOpenFreeMapTileTemplate } from './buildingTiles.js';
import type { NetworkDataset, RawSpot, RawStop, RawWay } from './router.js';
import type { RawWood } from './shadows.js';
import { queryOverpass, type OverpassElement, type OverpassResponse } from './overpass.js';
import { loadOrBuildCachedTile } from './tileCache.js';
import {
  createLocalMeta,
  getTilesForBbox,
  METERS_PER_DEG_LAT,
  metersPerDegLonAt,
  type TileCoord,
} from './tiles.js';

const NETWORK_TILE_VERSION = 'net-v3';
const TTL_NETWORK_SECONDS = 7 * 24 * 3600; // 7 days for full Overpass OSM network
const TTL_FALLBACK_SECONDS = 300; // 5 min for OpenFreeMap fallback (auto-upgrades quickly when Overpass recovers)

interface CachedSpot {
  id: string;
  name: string | null;
  type: 'plaza' | 'park' | 'quai' | 'forest';
  lat: number;
  lon: number;
  radius: number;
  /** Simplified closed outer ring [lonU6, latU6, ...] for exact point-in-polygon detection */
  ring?: number[];
  /** Optional interior hole rings [lonU6, latU6, ...] (ponds, buildings, courtyards) */
  holes?: number[][];
}

interface CachedWood {
  id: string;
  name: string | null;
  leafType: 'needleleaved' | 'broadleaved' | 'mixed';
  /** Flat [lon_u6, lat_u6, ...] closed ring */
  ring: number[];
  /** Optional interior clearing/hole rings [lon_u6, lat_u6, ...] */
  holes?: number[][];
}

interface CachedStop {
  id: string | number;
  category: Exclude<StopCategory, 'none'>;
  name: string;
  lat: number;
  lon: number;
  outdoor: boolean;
  cuisine: string | null;
  hours: string | null;
}

interface CachedNetworkTile {
  /** OSM node ID -> [lon_u6, lat_u6] */
  nodes: Record<string, [number, number]>;
  ways: RawWay[];
  plazas: CachedSpot[];
  parks: CachedSpot[];
  stops: CachedStop[];
  woods?: CachedWood[];
}

const PEDESTRIAN_PASSAGE_HWS = new Set(['pedestrian', 'footway', 'path', 'steps', 'cycleway']);

function roundCoord(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function classifyStop(tags: Record<string, string> | undefined): Exclude<StopCategory, 'none'> | null {
  if (!tags || !tags.name) return null;
  if (tags.amenity === 'cafe' || tags.shop === 'coffee') return 'cafe';
  if (tags.amenity === 'restaurant') return 'restaurant';
  if (tags.shop === 'bakery' || tags.shop === 'pastry' || tags.amenity === 'ice_cream') return 'bakery';
  if (tags.amenity === 'bar' || tags.amenity === 'pub') return 'bar';
  return null;
}

/** Perpendicular-distance simplification for closed geographic rings in microdegrees. */
function simplifyGeoRingU6(flat: number[], refLat: number, epsMeters = 3.5, maxVerts = 64): number[] {
  const rawN = Math.floor(flat.length / 2);
  const n =
    rawN > 3 && flat[0] === flat[(rawN - 1) * 2] && flat[1] === flat[(rawN - 1) * 2 + 1]
      ? rawN - 1
      : rawN;
  if (n <= 5) {
    if (rawN >= 3 && (flat[0] !== flat[(rawN - 1) * 2] || flat[1] !== flat[(rawN - 1) * 2 + 1])) {
      return [...flat, flat[0], flat[1]];
    }
    return flat;
  }

  const mPerLon = metersPerDegLonAt(refLat);
  let pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    pts.push([flat[i * 2], flat[i * 2 + 1]]);
  }

  let eps = epsMeters;
  for (let pass = 0; pass < 4 && pts.length > 6; pass++) {
    const epsSq = eps * eps;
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
    }
    if (pts.length <= maxVerts) break;
    eps *= 1.75;
  }

  // Final guard if still over maxVerts
  if (pts.length > maxVerts) {
    const stride = Math.ceil(pts.length / maxVerts);
    const reduced: [number, number][] = [];
    for (let i = 0; i < pts.length; i += stride) reduced.push(pts[i]);
    if (reduced.length >= 3) pts = reduced;
  }

  const out: number[] = [];
  for (let i = 0; i < pts.length; i++) out.push(pts[i][0], pts[i][1]);
  out.push(pts[0][0], pts[0][1]);
  return out;
}

/** Area centroid of a closed ring (falls back to bounding-box center for degenerate rings). */
function computeRingStats(
  pts: { lat: number; lon: number }[],
  mPerLon: number,
  maxRadiusCap: number
): { clat: number; clon: number; radius: number; areaM2: number; ringU6: number[] } | null {
  if (pts.length < 3) return null;
  const openPts =
    pts.length > 3 &&
    pts[0].lat === pts[pts.length - 1].lat &&
    pts[0].lon === pts[pts.length - 1].lon
      ? pts.slice(0, -1)
      : pts;
  if (openPts.length < 3) return null;

  const refLon = openPts[0].lon;
  const refLat = openPts[0].lat;
  let area2 = 0;
  let cxAcc = 0;
  let cyAcc = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < openPts.length; i++) {
    const a = openPts[i];
    const b = openPts[(i + 1) % openPts.length];
    const ax = (a.lon - refLon) * mPerLon;
    const ay = (a.lat - refLat) * METERS_PER_DEG_LAT;
    const bx = (b.lon - refLon) * mPerLon;
    const by = (b.lat - refLat) * METERS_PER_DEG_LAT;
    const cross = ax * by - bx * ay;
    area2 += cross;
    cxAcc += (ax + bx) * cross;
    cyAcc += (ay + by) * cross;
    if (ax < minX) minX = ax;
    if (ax > maxX) maxX = ax;
    if (ay < minY) minY = ay;
    if (ay > maxY) maxY = ay;
  }

  const absArea2 = Math.abs(area2);
  let cxM: number;
  let cyM: number;
  if (absArea2 > 1.0) {
    cxM = cxAcc / (3 * area2);
    cyM = cyAcc / (3 * area2);
  } else {
    cxM = (minX + maxX) * 0.5;
    cyM = (minY + maxY) * 0.5;
  }

  const clon = roundCoord(refLon + cxM / mPerLon);
  const clat = roundCoord(refLat + cyM / METERS_PER_DEG_LAT);

  let maxR = 0;
  const flat: number[] = [];
  for (let i = 0; i < openPts.length; i++) {
    const p = openPts[i];
    const d = Math.hypot((p.lon - clon) * mPerLon, (p.lat - clat) * METERS_PER_DEG_LAT);
    if (d > maxR) maxR = d;
    flat.push(Math.round(p.lon * 1e6), Math.round(p.lat * 1e6));
  }
  flat.push(flat[0], flat[1]);

  return {
    clat,
    clon,
    radius: Math.min(Math.round(maxR), maxRadiusCap),
    areaM2: absArea2 * 0.5,
    ringU6: simplifyGeoRingU6(flat, refLat, 3.5, 64),
  };
}

/** Assembles OSM multipolygon relation member ways into closed outer/inner coordinate rings. */
function stitchRelationRings(
  members: { type: string; ref: number; role: string }[],
  waysById: Map<number, OverpassElement>,
  nodesById: Map<number, { lat: number; lon: number }>
): { outers: { lat: number; lon: number }[][]; inners: { lat: number; lon: number }[][] } {
  const chainRole = (role: string): { lat: number; lon: number }[][] => {
    const segs: number[][] = [];
    for (const m of members) {
      if (m.type !== 'way') continue;
      const r = m.role || 'outer';
      if (role === 'outer' ? r !== 'outer' && r !== '' : r !== 'inner') continue;
      const w = waysById.get(m.ref);
      if (!w?.nodes || w.nodes.length < 2) continue;
      segs.push(w.nodes);
    }
    const rings: { lat: number; lon: number }[][] = [];
    const used = new Uint8Array(segs.length);

    for (let i = 0; i < segs.length; i++) {
      if (used[i]) continue;
      used[i] = 1;
      const chain = [...segs[i]];
      let progressed = true;
      while (progressed && chain[0] !== chain[chain.length - 1]) {
        progressed = false;
        const head = chain[0];
        const tail = chain[chain.length - 1];
        for (let j = 0; j < segs.length; j++) {
          if (used[j]) continue;
          const s = segs[j];
          if (s[0] === tail) {
            for (let k = 1; k < s.length; k++) chain.push(s[k]);
            used[j] = 1;
            progressed = true;
            break;
          } else if (s[s.length - 1] === tail) {
            for (let k = s.length - 2; k >= 0; k--) chain.push(s[k]);
            used[j] = 1;
            progressed = true;
            break;
          } else if (s[s.length - 1] === head) {
            chain.unshift(...s.slice(0, -1));
            used[j] = 1;
            progressed = true;
            break;
          } else if (s[0] === head) {
            const rev = [...s.slice(1)].reverse();
            chain.unshift(...rev);
            used[j] = 1;
            progressed = true;
            break;
          }
        }
      }
      if (chain.length < 4 || chain[0] !== chain[chain.length - 1]) continue;
      const pts: { lat: number; lon: number }[] = [];
      for (const nid of chain) {
        const nd = nodesById.get(nid);
        if (nd) pts.push({ lat: nd.lat, lon: nd.lon });
      }
      if (pts.length >= 4) rings.push(pts);
    }
    return rings;
  };

  return { outers: chainRole('outer'), inners: chainRole('inner') };
}

function ptsTouchTile(
  pts: { lat: number; lon: number }[],
  minLat: number,
  maxLat: number,
  minLon: number,
  maxLon: number
): boolean {
  let pMinLat = Infinity;
  let pMaxLat = -Infinity;
  let pMinLon = Infinity;
  let pMaxLon = -Infinity;
  for (const p of pts) {
    if (p.lat >= minLat && p.lat <= maxLat && p.lon >= minLon && p.lon <= maxLon) return true;
    if (p.lat < pMinLat) pMinLat = p.lat;
    if (p.lat > pMaxLat) pMaxLat = p.lat;
    if (p.lon < pMinLon) pMinLon = p.lon;
    if (p.lon > pMaxLon) pMaxLon = p.lon;
  }
  return !(pMaxLat < minLat || pMinLat > maxLat || pMaxLon < minLon || pMinLon > maxLon);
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
      yi > latU6 !== yj > latU6 && lonU6 < ((xj - xi) * (latU6 - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function ringBboxCenterU6(flat: number[]): [number, number] {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const x = flat[i];
    const y = flat[i + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [Math.round((minX + maxX) * 0.5), Math.round((minY + maxY) * 0.5)];
}

async function fetchNetworkOverpassForBbox(bbox: CityBbox): Promise<OverpassResponse | null> {
  const padLat = 30 / METERS_PER_DEG_LAT;
  const padLon = 30 / metersPerDegLonAt((bbox.south + bbox.north) * 0.5);
  const s = bbox.south - padLat;
  const n = bbox.north + padLat;
  const w = bbox.west - padLon;
  const e = bbox.east + padLon;
  const bboxStr = `${s.toFixed(6)},${w.toFixed(6)},${n.toFixed(6)},${e.toFixed(6)}`;

  const query = `[out:json][timeout:16];
(
  way["highway"~"^(pedestrian|footway|path|track|living_street|residential|unclassified|tertiary|secondary|primary|steps|cycleway|service)$"]["foot"!~"^(no|private)$"]["access"!~"^(private|no)$"]["indoor"!="yes"](${bboxStr});
  way["place"="square"](${bboxStr});
  node["place"="square"](${bboxStr});
  relation["place"="square"](${bboxStr});
  way["highway"="pedestrian"]["area"="yes"](${bboxStr});
  way["leisure"~"^(park|garden|nature_reserve)$"]["access"!~"^(private|no)$"](${bboxStr});
  relation["leisure"~"^(park|garden|nature_reserve)$"]["access"!~"^(private|no)$"](${bboxStr});
  way["landuse"~"^(recreation_ground|village_green|meadow)$"]["access"!~"^(private|no)$"](${bboxStr});
  way["natural"="wood"](${bboxStr});
  relation["natural"="wood"](${bboxStr});
  way["landuse"="forest"](${bboxStr});
  relation["landuse"="forest"](${bboxStr});
  node["amenity"~"^(cafe|restaurant|bar|pub|ice_cream)$"](${bboxStr});
  way["amenity"~"^(cafe|restaurant|bar|pub|ice_cream)$"](${bboxStr});
  node["shop"~"^(coffee|bakery|pastry)$"](${bboxStr});
  way["shop"~"^(coffee|bakery|pastry)$"](${bboxStr});
);
out body;
>;
out skel qt;`;

  try {
    return await queryOverpass(query, { timeoutMs: 16_000, maxEndpoints: 4 });
  } catch (err) {
    console.warn('[NetworkTile] All Overpass mirrors failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

function sliceOverpassIntoTile(tile: TileCoord, osm: OverpassResponse): CachedNetworkTile {
  const mPerLon = metersPerDegLonAt(tile.centerLat);
  const padLat = 35 / METERS_PER_DEG_LAT;
  const padLon = 35 / mPerLon;
  const minLat = tile.bbox.south - padLat;
  const maxLat = tile.bbox.north + padLat;
  const minLon = tile.bbox.west - padLon;
  const maxLon = tile.bbox.east + padLon;

  const inTile = (lat: number, lon: number) =>
    lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon;

  const nodesById = new Map<number, { lat: number; lon: number; tags?: Record<string, string> }>();
  const waysById = new Map<number, OverpassElement>();
  for (const el of osm.elements) {
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      nodesById.set(el.id, {
        lat: roundCoord(el.lat),
        lon: roundCoord(el.lon),
        tags: el.tags,
      });
    } else if (el.type === 'way') {
      waysById.set(el.id, el);
    }
  }

  const ways: RawWay[] = [];
  const plazas: CachedSpot[] = [];
  const parks: CachedSpot[] = [];
  const stops: CachedStop[] = [];
  const woods: CachedWood[] = [];
  const seenStopKeys = new Set<string>();

  const registerStop = (id: string | number, lat: number, lon: number, tags: Record<string, string>) => {
    if (!inTile(lat, lon)) return;
    const category = classifyStop(tags);
    if (!category) return;
    const name = tags.name?.trim();
    if (!name) return;
    const key = `${category}_${name.toLowerCase()}_${Math.round(lat * 2000)}_${Math.round(lon * 2000)}`;
    if (seenStopKeys.has(key)) return;
    seenStopKeys.add(key);
    stops.push({
      id,
      category,
      name,
      lat: roundCoord(lat),
      lon: roundCoord(lon),
      outdoor: tags.outdoor_seating === 'yes' || tags.outdoor_seating === 'terrace',
      cuisine: tags.cuisine ? String(tags.cuisine).split(';')[0].replace(/_/g, ' ') : null,
      hours: tags.opening_hours || null,
    });
  };

  for (const el of osm.elements) {
    if (el.type === 'node' && el.tags && el.lat !== undefined && el.lon !== undefined) {
      registerStop(el.id, el.lat, el.lon, el.tags);
      if (el.tags.place === 'square' && el.tags.name && inTile(el.lat, el.lon)) {
        plazas.push({
          id: `n${el.id}`,
          name: el.tags.name,
          type: 'plaza',
          lat: roundCoord(el.lat),
          lon: roundCoord(el.lon),
          radius: 38,
        });
      }
    }
  }

  const addPolygonSpot = (
    id: string,
    t: Record<string, string>,
    pts: { lat: number; lon: number }[],
    holeRings?: { lat: number; lon: number }[][]
  ) => {
    if (!ptsTouchTile(pts, minLat, maxLat, minLon, maxLon)) return;
    const isPlaza = t.place === 'square' || (t.highway === 'pedestrian' && t.area === 'yes');
    const isPark =
      t.leisure === 'park' ||
      t.leisure === 'garden' ||
      t.leisure === 'nature_reserve' ||
      t.landuse === 'recreation_ground' ||
      t.landuse === 'village_green' ||
      t.landuse === 'meadow';
    const isWood = t.natural === 'wood' || t.landuse === 'forest';

    if (isPlaza) {
      const stats = computeRingStats(pts, mPerLon, 220);
      if (stats && stats.radius >= 14 && stats.areaM2 >= 180) {
        const holes = holeRings
          ?.map((hr) => computeRingStats(hr, mPerLon, 200)?.ringU6)
          .filter((h): h is number[] => Boolean(h));
        plazas.push({
          id,
          name: t.name || null,
          type: 'plaza',
          lat: stats.clat,
          lon: stats.clon,
          radius: stats.radius,
          ring: stats.ringU6,
          ...(holes && holes.length > 0 ? { holes } : {}),
        });
      }
    }

    if (isPark) {
      const stats = computeRingStats(pts, mPerLon, 900);
      // Skip tiny grass triangles (< 400 m²) unless explicitly tagged park/garden with a name
      const minArea = t.leisure === 'park' || t.leisure === 'garden' ? 250 : 900;
      if (stats && stats.radius >= 14 && stats.areaM2 >= minArea) {
        const holes = holeRings
          ?.map((hr) => computeRingStats(hr, mPerLon, 500)?.ringU6)
          .filter((h): h is number[] => Boolean(h));
        parks.push({
          id,
          name: t.name || null,
          type: 'park',
          lat: stats.clat,
          lon: stats.clon,
          radius: stats.radius,
          ring: stats.ringU6,
          ...(holes && holes.length > 0 ? { holes } : {}),
        });
      }
    }

    if (isWood && pts.length >= 3) {
      const stats = computeRingStats(pts, mPerLon, 1200);
      if (stats && stats.areaM2 >= 150) {
        const rawLeaf = String(t.leaf_type ?? '').toLowerCase();
        const leafType: CachedWood['leafType'] =
          rawLeaf === 'needleleaved' ? 'needleleaved' : rawLeaf === 'mixed' ? 'mixed' : 'broadleaved';
        const holes = holeRings
          ?.map((hr) => computeRingStats(hr, mPerLon, 800)?.ringU6)
          .filter((h): h is number[] => Boolean(h));
        woods.push({
          id,
          name: t.name || null,
          leafType,
          ring: stats.ringU6,
          ...(holes && holes.length > 0 ? { holes } : {}),
        });
        if (t.name && stats.radius >= 25) {
          parks.push({
            id: `f${id}`,
            name: t.name,
            type: 'forest',
            lat: stats.clat,
            lon: stats.clon,
            radius: stats.radius,
            ring: stats.ringU6,
            ...(holes && holes.length > 0 ? { holes } : {}),
          });
        }
      }
    }
  };

  for (const el of osm.elements) {
    if (el.type === 'way' && el.nodes && el.nodes.length >= 2) {
      const t = el.tags ?? {};
      const pts: { lat: number; lon: number }[] = [];
      let touchesTile = false;
      for (const nid of el.nodes) {
        const nd = nodesById.get(nid);
        if (nd) {
          pts.push(nd);
          if (!touchesTile && inTile(nd.lat, nd.lon)) touchesTile = true;
        }
      }
      if (pts.length < 2) continue;

      if (touchesTile && classifyStop(t)) {
        const clat = pts.reduce((acc, p) => acc + p.lat, 0) / pts.length;
        const clon = pts.reduce((acc, p) => acc + p.lon, 0) / pts.length;
        registerStop(el.id, clat, clon, t);
      }

      if (pts.length >= 3 && (t.place === 'square' || t.leisure || t.landuse || t.natural || t.area === 'yes')) {
        addPolygonSpot(`w${el.id}`, t, pts);
      }

      if (t.highway && touchesTile) {
        if (
          t.highway === 'service' &&
          (t.service === 'parking_aisle' || t.service === 'driveway' || t.service === 'alley')
        ) {
          continue;
        }
        if (t.highway === 'cycleway' && t.foot === 'no') continue;
        if (t.area === 'yes' && t.highway !== 'pedestrian') continue;
        // Preserve pedestrian underpasses / river-bank passages under bridges so parks stay connected
        const isMotorTunnel =
          !PEDESTRIAN_PASSAGE_HWS.has(t.highway) && (t.tunnel === 'yes' || t.layer === '-1');
        if (isMotorTunnel) continue;

        ways.push({
          id: el.id,
          hw: t.highway,
          name: t.name || null,
          area: t.area === 'yes' ? 1 : 0,
          nodes: el.nodes,
        });
      }
    } else if (el.type === 'relation' && el.tags && el.members && el.members.length > 0) {
      const t = el.tags;
      const { outers, inners } = stitchRelationRings(el.members, waysById, nodesById);
      if (outers.length === 0) continue;
      for (let oi = 0; oi < outers.length; oi++) {
        const outer = outers[oi];
        const attachedInners = inners.filter((hr) => {
          const outerFlat: number[] = [];
          for (const p of outer) outerFlat.push(Math.round(p.lon * 1e6), Math.round(p.lat * 1e6));
          return pointInFlatRingU6(
            Math.round(hr[0].lon * 1e6),
            Math.round(hr[0].lat * 1e6),
            outerFlat
          );
        });
        addPolygonSpot(`r${el.id}_${oi}`, t, outer, attachedInners);
      }
    }
  }

  const usedNodeIds = new Set<number>();
  for (const way of ways) {
    for (const nid of way.nodes) usedNodeIds.add(nid);
  }
  const compactNodes: Record<string, [number, number]> = {};
  for (const nid of usedNodeIds) {
    const nd = nodesById.get(nid);
    if (nd) {
      compactNodes[String(nid)] = [Math.round(nd.lon * 1e6), Math.round(nd.lat * 1e6)];
    }
  }

  return {
    nodes: compactNodes,
    ways,
    plazas,
    parks,
    stops,
    woods,
  };
}

// -----------------------------------------------------------------------------
// Ultra-resilient fallback + OpenFreeMap landcover woods & park extractor
// -----------------------------------------------------------------------------
const MVT_CLASS_TO_HW: Record<string, string> = {
  path: 'footway',
  track: 'track',
  minor: 'residential',
  service: 'service',
  tertiary: 'tertiary',
  secondary: 'secondary',
  primary: 'primary',
};

function convertMvtRing(
  ring: { x: number; y: number }[],
  extent: number,
  tile: TileCoord
): { flat: number[]; signed2: number; absAreaPx: number } | null {
  if (!ring || ring.length < 4) return null;
  let signed2 = 0;
  for (let k = 0; k < ring.length - 1; k++) {
    signed2 += ring[k].x * ring[k + 1].y - ring[k + 1].x * ring[k].y;
  }
  const absAreaPx = Math.abs(signed2) * 0.5;
  const n = 2 ** tile.z;
  const rawFlat: number[] = [];
  for (let k = 0; k < ring.length; k++) {
    const lon = ((tile.x + ring[k].x / extent) / n) * 360 - 180;
    const mercY = Math.PI * (1 - (2 * (tile.y + ring[k].y / extent)) / n);
    const lat = (Math.atan(Math.sinh(mercY)) * 180) / Math.PI;
    const lonU6 = Math.round(lon * 1e6);
    const latU6 = Math.round(lat * 1e6);
    if (
      rawFlat.length >= 2 &&
      rawFlat[rawFlat.length - 2] === lonU6 &&
      rawFlat[rawFlat.length - 1] === latU6
    ) {
      continue;
    }
    rawFlat.push(lonU6, latU6);
  }
  if (rawFlat.length < 6) return null;
  if (rawFlat[0] !== rawFlat[rawFlat.length - 2] || rawFlat[1] !== rawFlat[rawFlat.length - 1]) {
    rawFlat.push(rawFlat[0], rawFlat[1]);
  }
  const flat = simplifyGeoRingU6(rawFlat, tile.centerLat, 3.5, 64);
  return { flat, signed2, absAreaPx };
}

function extractOpenFreeMapWoods(vt: VectorTile, tile: TileCoord): CachedWood[] {
  const woods: CachedWood[] = [];
  const lc = vt.layers.landcover;
  if (!lc) return woods;
  const extent = lc.extent || 4096;

  for (let i = 0; i < lc.length; i++) {
    const feat = lc.feature(i);
    if (feat.type !== 3 || feat.properties.class !== 'wood') continue;
    const geom = feat.loadGeometry();
    let currentOuter: CachedWood | null = null;
    for (let rIdx = 0; rIdx < geom.length; rIdx++) {
      const converted = convertMvtRing(geom[rIdx], extent, tile);
      if (!converted || converted.absAreaPx < 40) continue;
      if (converted.signed2 > 0) {
        currentOuter = {
          id: `ofm-w-${tile.key}-${i}-${rIdx}`,
          name: typeof feat.properties.name === 'string' ? feat.properties.name : null,
          leafType: 'broadleaved',
          ring: converted.flat,
        };
        woods.push(currentOuter);
      } else if (currentOuter) {
        // Interior clearing hole (negative signed area in MVT winding order)
        if (!currentOuter.holes) currentOuter.holes = [];
        currentOuter.holes.push(converted.flat);
      }
    }
  }
  return woods;
}

async function fetchOpenFreeMapVectorTile(tile: TileCoord): Promise<VectorTile | null> {
  try {
    const template = await getOpenFreeMapTileTemplate();
    const url = template
      .replace('{z}', String(tile.z))
      .replace('{x}', String(tile.x))
      .replace('{y}', String(tile.y));
    const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
    if (!res.ok || res.status === 204) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength === 0) return null;
    return new VectorTile(new PbfReader(buf));
  } catch {
    return null;
  }
}

async function buildNetworkTileFromOpenFreeMap(
  tile: TileCoord,
  preloadedVt?: VectorTile | null
): Promise<CachedNetworkTile> {
  const vt = preloadedVt !== undefined ? preloadedVt : await fetchOpenFreeMapVectorTile(tile);
  if (!vt) {
    return { nodes: {}, ways: [], plazas: [], parks: [], stops: [], woods: [] };
  }

  const mPerLon = metersPerDegLonAt(tile.centerLat);
  const n = 2 ** tile.z;
  const toLonLat = (px: number, py: number, extent: number): [number, number] => {
    const lon = ((tile.x + px / extent) / n) * 360 - 180;
    const mercY = Math.PI * (1 - (2 * (tile.y + py / extent)) / n);
    const lat = (Math.atan(Math.sinh(mercY)) * 180) / Math.PI;
    return [lon, lat];
  };

  // Global deterministic negative coordinate-hash node IDs (~4m grid snap)
  const nodes: Record<string, [number, number]> = {};
  const internNode = (lon: number, lat: number): number => {
    const qLon = Math.round((lon + 180) * 25_000);
    const qLat = Math.round((lat + 90) * 25_000);
    const id = -(qLon * 5_000_000 + qLat + 1);
    const key = String(id);
    if (!nodes[key]) {
      nodes[key] = [Math.round(lon * 1e6), Math.round(lat * 1e6)];
    }
    return id;
  };
  let nextWayId = -((tile.x * 16_384 + tile.y) * 50_000 + 1);

  const ways: RawWay[] = [];
  const trans = vt.layers.transportation;
  if (trans) {
    const extent = trans.extent || 4096;
    for (let i = 0; i < trans.length; i++) {
      const feat = trans.feature(i);
      if (feat.type !== 2) continue; // LineString
      const p = feat.properties;
      if (p.foot === 'no' || p.access === 'no' || p.indoor === 1) continue;
      const cls = String(p.class ?? '');
      const sub = String(p.subclass ?? '');
      const hw =
        sub === 'pedestrian' || sub === 'footway' || sub === 'steps' || sub === 'living_street'
          ? sub
          : MVT_CLASS_TO_HW[cls];
      if (!hw) continue;
      if (p.brunnel === 'tunnel' && !PEDESTRIAN_PASSAGE_HWS.has(hw)) continue;

      const lines = feat.loadGeometry();
      for (const line of lines) {
        if (line.length < 2) continue;
        const nodeIds: number[] = [];
        for (const pt of line) {
          const [lon, lat] = toLonLat(pt.x, pt.y, extent);
          const nid = internNode(lon, lat);
          if (nodeIds[nodeIds.length - 1] !== nid) nodeIds.push(nid);
        }
        if (nodeIds.length >= 2) {
          ways.push({
            id: nextWayId--,
            hw,
            name: null,
            area: 0,
            nodes: nodeIds,
          });
        }
      }
    }
  }

  const parks: CachedSpot[] = [];
  const pushMvtParkFeature = (
    idPrefix: string,
    idx: number,
    name: string | null,
    geom: { x: number; y: number }[][],
    extent: number,
    minAreaPx: number
  ) => {
    let currentOuter: CachedSpot | null = null;
    for (let rIdx = 0; rIdx < geom.length; rIdx++) {
      const converted = convertMvtRing(geom[rIdx], extent, tile);
      if (!converted || converted.absAreaPx < minAreaPx) continue;
      if (converted.signed2 > 0) {
        const pts: { lat: number; lon: number }[] = [];
        for (let k = 0; k + 1 < converted.flat.length; k += 2) {
          pts.push({ lon: converted.flat[k] / 1e6, lat: converted.flat[k + 1] / 1e6 });
        }
        const stats = computeRingStats(pts, mPerLon, 900);
        if (!stats || stats.radius < 14) continue;
        currentOuter = {
          id: `${idPrefix}-${tile.key}-${idx}-${rIdx}`,
          name,
          type: 'park',
          lat: stats.clat,
          lon: stats.clon,
          radius: stats.radius,
          ring: converted.flat,
        };
        parks.push(currentOuter);
      } else if (currentOuter) {
        if (!currentOuter.holes) currentOuter.holes = [];
        currentOuter.holes.push(converted.flat);
      }
    }
  };

  const lc = vt.layers.landcover;
  if (lc) {
    const extent = lc.extent || 4096;
    for (let i = 0; i < lc.length; i++) {
      const feat = lc.feature(i);
      if (feat.type !== 3) continue;
      const cls = feat.properties.class;
      const sub = feat.properties.subclass;
      if (
        cls === 'grass' &&
        (sub === 'park' || sub === 'garden' || sub === 'recreation_ground')
      ) {
        const name = typeof feat.properties.name === 'string' ? feat.properties.name : null;
        pushMvtParkFeature('ofm-lc-p', i, name, feat.loadGeometry(), extent, 50);
      }
    }
  }

  const lu = vt.layers.landuse;
  if (lu) {
    const extent = lu.extent || 4096;
    for (let i = 0; i < lu.length; i++) {
      const feat = lu.feature(i);
      if (feat.type !== 3) continue;
      const cls = feat.properties.class;
      if (cls === 'park' || cls === 'cemetery' || cls === 'recreation_ground') {
        const name = typeof feat.properties.name === 'string' ? feat.properties.name : null;
        pushMvtParkFeature('ofm-lu-p', i, name, feat.loadGeometry(), extent, 60);
      }
    }
  }

  const stops: CachedStop[] = [];
  const poiLayer = vt.layers.poi;
  if (poiLayer) {
    const extent = poiLayer.extent || 4096;
    for (let i = 0; i < poiLayer.length; i++) {
      const feat = poiLayer.feature(i);
      const p = feat.properties;
      const name = typeof p.name === 'string' ? p.name.trim() : '';
      if (!name) continue;
      const sub = String(p.subclass ?? p.class ?? '');
      let category: Exclude<StopCategory, 'none'> | null = null;
      if (sub === 'cafe') category = 'cafe';
      else if (sub === 'restaurant') category = 'restaurant';
      else if (sub === 'bakery' || sub === 'ice_cream') category = 'bakery';
      else if (sub === 'bar' || sub === 'pub') category = 'bar';
      if (!category) continue;
      const pt = feat.loadGeometry()[0]?.[0];
      if (!pt) continue;
      const [lon, lat] = toLonLat(pt.x, pt.y, extent);
      stops.push({
        id: `ofm-poi-${tile.key}-${i}`,
        category,
        name,
        lat: roundCoord(lat),
        lon: roundCoord(lon),
        outdoor: false,
        cuisine: null,
        hours: null,
      });
    }
  }

  const woods = extractOpenFreeMapWoods(vt, tile);
  return { nodes, ways, plazas: [], parks, stops, woods };
}

function mergeDeduplicatedWoods(osmWoods: CachedWood[], ofmWoods: CachedWood[]): CachedWood[] {
  const merged = [...osmWoods];
  for (const ow of ofmWoods) {
    const [cx, cy] = ringBboxCenterU6(ow.ring);
    let duplicate = false;
    for (let i = 0; i < osmWoods.length; i++) {
      if (pointInFlatRingU6(cx, cy, osmWoods[i].ring)) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) merged.push(ow);
  }
  return merged;
}

async function buildNetworkTile(
  tile: TileCoord,
  sharedOverpassPromise?: Promise<OverpassResponse | null>
): Promise<{ data: CachedNetworkTile; ttlSeconds: number }> {
  const [osm, ofmVt] = await Promise.all([
    sharedOverpassPromise ?? fetchNetworkOverpassForBbox(tile.bbox),
    fetchOpenFreeMapVectorTile(tile),
  ]);
  const ofmWoods = ofmVt ? extractOpenFreeMapWoods(ofmVt, tile) : [];

  if (osm && osm.elements.length > 0) {
    const sliced = sliceOverpassIntoTile(tile, osm);
    const mergedWoods = mergeDeduplicatedWoods(sliced.woods ?? [], ofmWoods);
    return {
      data: { ...sliced, woods: mergedWoods },
      ttlSeconds: TTL_NETWORK_SECONDS,
    };
  }
  // All Overpass mirrors unavailable -> build clean pedestrian graph from OpenFreeMap MVT!
  const fallback = await buildNetworkTileFromOpenFreeMap(tile, ofmVt);
  return {
    data: fallback,
    ttlSeconds: TTL_FALLBACK_SECONDS,
  };
}

export async function loadNetworkForBbox(
  originLat: number,
  originLon: number,
  bbox: CityBbox,
  maxTiles = 4,
  explicitTiles?: TileCoord[]
): Promise<{
  dataset: NetworkDataset;
  cacheStatus: 'HIT' | 'PARTIAL' | 'MISS';
  tileKeys: string[];
}> {
  const tiles = explicitTiles ?? getTilesForBbox(bbox, originLat, originLon, maxTiles);

  // Group adjacent tiles into small batches (max 2 tiles) so a single Overpass query stays
  // compact (~3 km² instead of 25 km²) and never times out on dense areas.
  // Run at most 2 batches concurrently to avoid hitting Overpass rate limits.
  const batches: TileCoord[][] = [];
  const remaining = [...tiles].sort((a, b) => a.y - b.y || a.x - b.x);
  while (remaining.length > 0) {
    const first = remaining.shift()!;
    let partnerIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const manhattan = Math.abs(cand.x - first.x) + Math.abs(cand.y - first.y);
      if (manhattan === 1 && manhattan < bestDist) {
        bestDist = manhattan;
        partnerIdx = i;
      }
    }
    if (partnerIdx !== -1) {
      batches.push([first, remaining.splice(partnerIdx, 1)[0]]);
    } else {
      batches.push([first]);
    }
  }

  const loaded: { tile: CachedNetworkTile; hit: boolean }[] = [];
  const batchConcurrency = 2;
  for (let bi = 0; bi < batches.length; bi += batchConcurrency) {
    const group = batches.slice(bi, bi + batchConcurrency);
    const groupResults = await Promise.all(
      group.map((batch) => {
        let sharedOsmPromise: Promise<OverpassResponse | null> | null = null;
        const getSharedOsm = () => {
          if (!sharedOsmPromise) {
            let s = Infinity;
            let n = -Infinity;
            let w = Infinity;
            let e = -Infinity;
            for (const t of batch) {
              if (t.bbox.south < s) s = t.bbox.south;
              if (t.bbox.north > n) n = t.bbox.north;
              if (t.bbox.west < w) w = t.bbox.west;
              if (t.bbox.east > e) e = t.bbox.east;
            }
            sharedOsmPromise = fetchNetworkOverpassForBbox({ south: s, north: n, west: w, east: e });
          }
          return sharedOsmPromise;
        };
        return Promise.all(
          batch.map((t) => {
            const key = `${NETWORK_TILE_VERSION}/${t.key}`;
            return loadOrBuildCachedTile(key, () => buildNetworkTile(t, getSharedOsm())).then((r) => ({
              tile: r.value,
              hit: r.hit,
            }));
          })
        );
      })
    );
    for (const arr of groupResults) loaded.push(...arr);
  }

  const hits = loaded.filter((x) => x.hit).length;
  const cacheStatus: 'HIT' | 'PARTIAL' | 'MISS' =
    hits === loaded.length ? 'HIT' : hits === 0 ? 'MISS' : 'PARTIAL';

  const meta = createLocalMeta(originLat, originLon, bbox);
  const { metersPerDegLon, metersPerDegLat } = meta;

  const nodes: Record<string, [number, number, number, number]> = {};
  const ways: RawWay[] = [];
  const seenWayIds = new Set<number>();
  const plazas: RawSpot[] = [];
  const seenPlazaIds = new Set<string>();
  const parks: RawSpot[] = [];
  const seenParkIds = new Set<string>();
  const stops: RawStop[] = [];
  const seenStopKeys = new Set<string>();
  const woods: RawWood[] = [];
  const seenWoodIds = new Set<string>();

  const toXY = (lon: number, lat: number): [number, number] => [
    Math.round((lon - originLon) * metersPerDegLon * 10) / 10,
    Math.round((lat - originLat) * metersPerDegLat * 10) / 10,
  ];

  const convertRingToLocal = (
    flat: number[]
  ): { r: [number, number][]; b: [number, number, number, number] } | null => {
    if (flat.length < 6) return null;
    const r: [number, number][] = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const [x, y] = toXY(flat[i] / 1e6, flat[i + 1] / 1e6);
      r.push([x, y]);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    if (r.length < 3) return null;
    return { r, b: [minX, minY, maxX, maxY] };
  };

  const toRawSpot = (s: CachedSpot): RawSpot => {
    const base: RawSpot = {
      id: s.id,
      name: s.name,
      type: s.type,
      lat: s.lat,
      lon: s.lon,
      radius: s.radius,
      xy: toXY(s.lon, s.lat),
    };
    if (s.ring) {
      const converted = convertRingToLocal(s.ring);
      if (converted) {
        base.poly = converted.r;
        base.polyBbox = converted.b;
      }
    }
    if (s.holes && s.holes.length > 0) {
      const holes: [number, number][][] = [];
      for (const h of s.holes) {
        const ch = convertRingToLocal(h);
        if (ch) holes.push(ch.r);
      }
      if (holes.length > 0) base.holes = holes;
    }
    return base;
  };

  for (const item of loaded) {
    const t = item.tile;
    for (const [nid, pair] of Object.entries(t.nodes)) {
      if (nodes[nid]) continue;
      const lon = pair[0] / 1e6;
      const lat = pair[1] / 1e6;
      const [x, y] = toXY(lon, lat);
      nodes[nid] = [x, y, lon, lat];
    }

    for (const way of t.ways) {
      if (seenWayIds.has(way.id)) continue;
      seenWayIds.add(way.id);
      ways.push(way);
    }

    for (const p of t.plazas) {
      if (seenPlazaIds.has(p.id)) continue;
      seenPlazaIds.add(p.id);
      plazas.push(toRawSpot(p));
    }

    for (const pk of t.parks) {
      if (seenParkIds.has(pk.id)) continue;
      seenParkIds.add(pk.id);
      parks.push(toRawSpot(pk));
    }

    for (const st of t.stops) {
      const skey = `${st.category}_${st.name.toLowerCase()}_${Math.round(st.lat * 2000)}_${Math.round(st.lon * 2000)}`;
      if (seenStopKeys.has(skey)) continue;
      seenStopKeys.add(skey);
      stops.push({ ...st, xy: toXY(st.lon, st.lat) });
    }

    for (const w of t.woods ?? []) {
      if (seenWoodIds.has(w.id) || w.ring.length < 6) continue;
      seenWoodIds.add(w.id);
      const converted = convertRingToLocal(w.ring);
      if (!converted) continue;
      const holes: [number, number][][] = [];
      if (w.holes) {
        for (const h of w.holes) {
          const ch = convertRingToLocal(h);
          if (ch) holes.push(ch.r);
        }
      }
      woods.push({
        id: w.id,
        name: w.name,
        leafType: w.leafType,
        b: converted.b,
        r: converted.r,
        ...(holes.length > 0 ? { holes } : {}),
      });
    }
  }

  return {
    dataset: {
      meta,
      nodes,
      ways,
      plazas,
      parks,
      stops,
      woods,
    },
    cacheStatus,
    tileKeys: tiles.map((t) => t.key),
  };
}
