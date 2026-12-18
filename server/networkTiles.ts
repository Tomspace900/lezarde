import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import type { CityBbox, StopCategory } from '../shared/types.js';
import { getOpenFreeMapTileTemplate } from './buildingTiles.js';
import type { NetworkDataset, RawSpot, RawStop, RawWay } from './router.js';
import type { RawWood } from './shadows.js';
import { queryOverpass, type OverpassResponse } from './overpass.js';
import { loadOrBuildCachedTile } from './tileCache.js';
import {
  createLocalMeta,
  getTilesForBbox,
  METERS_PER_DEG_LAT,
  metersPerDegLonAt,
  type TileCoord,
} from './tiles.js';

const NETWORK_TILE_VERSION = 'net-v2';
const TTL_NETWORK_SECONDS = 7 * 24 * 3600; // 7 days for full Overpass OSM network
const TTL_FALLBACK_SECONDS = 60 * 60; // 1 hour for OpenFreeMap fallback (auto-upgrades when Overpass recovers)

interface CachedSpot {
  id: string;
  name: string | null;
  type: 'plaza' | 'park' | 'quai' | 'forest';
  lat: number;
  lon: number;
  radius: number;
}

interface CachedWood {
  id: string;
  name: string | null;
  leafType: 'needleleaved' | 'broadleaved' | 'mixed';
  /** Flat [lon_u6, lat_u6, ...] closed ring */
  ring: number[];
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

async function fetchNetworkOverpassForBbox(bbox: CityBbox): Promise<OverpassResponse | null> {
  const padLat = 30 / METERS_PER_DEG_LAT;
  const padLon = 30 / metersPerDegLonAt((bbox.south + bbox.north) * 0.5);
  const s = bbox.south - padLat;
  const n = bbox.north + padLat;
  const w = bbox.west - padLon;
  const e = bbox.east + padLon;
  const bboxStr = `${s.toFixed(6)},${w.toFixed(6)},${n.toFixed(6)},${e.toFixed(6)}`;

  const query = `[out:json][timeout:14];
(
  way["highway"~"^(pedestrian|footway|path|track|living_street|residential|unclassified|tertiary|secondary|primary|steps|cycleway|service)$"]["foot"!="no"]["access"!~"^(private|no)$"]["indoor"!="yes"](${bboxStr});
  way["place"="square"](${bboxStr});
  node["place"="square"](${bboxStr});
  way["highway"="pedestrian"]["area"="yes"](${bboxStr});
  way["leisure"~"^(park|garden)$"]["access"!="private"](${bboxStr});
  way["natural"="wood"](${bboxStr});
  way["landuse"="forest"](${bboxStr});
  node["amenity"~"^(cafe|restaurant|bar|pub|ice_cream)$"](${bboxStr});
  way["amenity"~"^(cafe|restaurant|bar|pub|ice_cream)$"](${bboxStr});
  node["shop"~"^(coffee|bakery|pastry)$"](${bboxStr});
  way["shop"~"^(coffee|bakery|pastry)$"](${bboxStr});
);
out body;
>;
out skel qt;`;

  try {
    return await queryOverpass(query, { timeoutMs: 14_000, maxEndpoints: 4 });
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
  for (const el of osm.elements) {
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      nodesById.set(el.id, {
        lat: roundCoord(el.lat),
        lon: roundCoord(el.lon),
        tags: el.tags,
      });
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

  for (const el of osm.elements) {
    if (el.type !== 'way' || !el.nodes || el.nodes.length < 2) continue;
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
    if (pts.length < 2 || !touchesTile) continue;

    if (classifyStop(t)) {
      const clat = pts.reduce((acc, p) => acc + p.lat, 0) / pts.length;
      const clon = pts.reduce((acc, p) => acc + p.lon, 0) / pts.length;
      registerStop(el.id, clat, clon, t);
    }

    if (t.place === 'square' || (t.highway === 'pedestrian' && t.area === 'yes')) {
      const clat = pts.reduce((acc, p) => acc + p.lat, 0) / pts.length;
      const clon = pts.reduce((acc, p) => acc + p.lon, 0) / pts.length;
      let maxR = 0;
      for (const p of pts) {
        const d = Math.hypot((p.lon - clon) * mPerLon, (p.lat - clat) * METERS_PER_DEG_LAT);
        if (d > maxR) maxR = d;
      }
      if (maxR >= 14 && inTile(clat, clon)) {
        plazas.push({
          id: `w${el.id}`,
          name: t.name || null,
          type: 'plaza',
          lat: roundCoord(clat),
          lon: roundCoord(clon),
          radius: Math.min(Math.round(maxR), 140),
        });
      }
    }

    if (t.leisure === 'park' || t.leisure === 'garden') {
      const clat = pts.reduce((acc, p) => acc + p.lat, 0) / pts.length;
      const clon = pts.reduce((acc, p) => acc + p.lon, 0) / pts.length;
      let maxR = 0;
      for (const p of pts) {
        const d = Math.hypot((p.lon - clon) * mPerLon, (p.lat - clat) * METERS_PER_DEG_LAT);
        if (d > maxR) maxR = d;
      }
      if (maxR >= 18 && inTile(clat, clon)) {
        parks.push({
          id: `p${el.id}`,
          name: t.name || null,
          type: 'park',
          lat: roundCoord(clat),
          lon: roundCoord(clon),
          radius: Math.min(Math.round(maxR), 260),
        });
      }
    }

    if ((t.natural === 'wood' || t.landuse === 'forest') && pts.length >= 3) {
      const rawLeaf = String(t.leaf_type ?? '').toLowerCase();
      const leafType: CachedWood['leafType'] =
        rawLeaf === 'needleleaved' ? 'needleleaved' : rawLeaf === 'mixed' ? 'mixed' : 'broadleaved';
      const step = pts.length > 64 ? Math.ceil(pts.length / 64) : 1;
      const flatRing: number[] = [];
      for (let i = 0; i < pts.length; i += step) {
        flatRing.push(Math.round(pts[i].lon * 1e6), Math.round(pts[i].lat * 1e6));
      }
      if (flatRing.length >= 6) {
        if (flatRing[0] !== flatRing[flatRing.length - 2] || flatRing[1] !== flatRing[flatRing.length - 1]) {
          flatRing.push(flatRing[0], flatRing[1]);
        }
        woods.push({
          id: `w${el.id}`,
          name: t.name || null,
          leafType,
          ring: flatRing,
        });
      }
      if (t.name) {
        const clat = pts.reduce((acc, p) => acc + p.lat, 0) / pts.length;
        const clon = pts.reduce((acc, p) => acc + p.lon, 0) / pts.length;
        let maxR = 0;
        for (const p of pts) {
          const d = Math.hypot((p.lon - clon) * mPerLon, (p.lat - clat) * METERS_PER_DEG_LAT);
          if (d > maxR) maxR = d;
        }
        if (maxR >= 25 && inTile(clat, clon)) {
          parks.push({
            id: `f${el.id}`,
            name: t.name,
            type: 'forest',
            lat: roundCoord(clat),
            lon: roundCoord(clon),
            radius: Math.min(Math.round(maxR), 320),
          });
        }
      }
    }

    if (t.highway) {
      if (
        t.highway === 'service' &&
        (t.service === 'parking_aisle' || t.service === 'driveway' || t.service === 'alley')
      ) {
        continue;
      }
      if (t.highway === 'cycleway' && t.foot === 'no') continue;
      if (t.area === 'yes' && t.highway !== 'pedestrian') continue;
      if (t.tunnel === 'yes' || t.layer === '-1') continue;

      ways.push({
        id: el.id,
        hw: t.highway,
        name: t.name || null,
        area: t.area === 'yes' ? 1 : 0,
        nodes: el.nodes,
      });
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
// Ultra-resilient fallback + OpenFreeMap landcover woods extractor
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

function extractOpenFreeMapWoods(vt: VectorTile, tile: TileCoord): CachedWood[] {
  const woods: CachedWood[] = [];
  const lc = vt.layers.landcover;
  if (!lc) return woods;
  const extent = lc.extent || 4096;
  const n = 2 ** tile.z;
  const toLonLat = (px: number, py: number): [number, number] => {
    const lon = ((tile.x + px / extent) / n) * 360 - 180;
    const mercY = Math.PI * (1 - (2 * (tile.y + py / extent)) / n);
    const lat = (Math.atan(Math.sinh(mercY)) * 180) / Math.PI;
    return [lon, lat];
  };

  for (let i = 0; i < lc.length; i++) {
    const feat = lc.feature(i);
    if (feat.type !== 3 || feat.properties.class !== 'wood') continue;
    const geom = feat.loadGeometry();
    for (let rIdx = 0; rIdx < geom.length; rIdx++) {
      const ring = geom[rIdx];
      if (!ring || ring.length < 4) continue;
      // Skip tiny tree patches (< ~250 m² at mid-latitudes)
      let areaPx = 0;
      for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
        areaPx += (ring[b].x + ring[a].x) * (ring[b].y - ring[a].y);
      }
      if (Math.abs(areaPx * 0.5) < 40) continue;

      const step = ring.length > 64 ? Math.ceil(ring.length / 64) : 1;
      const flatRing: number[] = [];
      for (let k = 0; k < ring.length; k += step) {
        const [lon, lat] = toLonLat(ring[k].x, ring[k].y);
        flatRing.push(Math.round(lon * 1e6), Math.round(lat * 1e6));
      }
      if (flatRing.length >= 6) {
        if (flatRing[0] !== flatRing[flatRing.length - 2] || flatRing[1] !== flatRing[flatRing.length - 1]) {
          flatRing.push(flatRing[0], flatRing[1]);
        }
        woods.push({
          id: `ofm-w-${tile.key}-${i}-${rIdx}`,
          name: typeof feat.properties.name === 'string' ? feat.properties.name : null,
          leafType: 'broadleaved',
          ring: flatRing,
        });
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

  const n = 2 ** tile.z;
  const toLonLat = (px: number, py: number, extent: number): [number, number] => {
    const lon = ((tile.x + px / extent) / n) * 360 - 180;
    const mercY = Math.PI * (1 - (2 * (tile.y + py / extent)) / n);
    const lat = (Math.atan(Math.sinh(mercY)) * 180) / Math.PI;
    return [lon, lat];
  };

  // Global deterministic negative coordinate-hash node IDs (~4m grid snap) so:
  // 1. Intersecting MVT road segments snap cleanly to shared junctions
  // 2. Adjacent tiles automatically share exact node IDs across tile borders
  // 3. Negative IDs never collide with positive real OSM node/way IDs in mixed batches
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
      if (p.foot === 'no' || p.access === 'no' || p.indoor === 1 || p.brunnel === 'tunnel') continue;
      const cls = String(p.class ?? '');
      const sub = String(p.subclass ?? '');
      const hw =
        sub === 'pedestrian' || sub === 'footway' || sub === 'steps' || sub === 'living_street'
          ? sub
          : MVT_CLASS_TO_HW[cls];
      if (!hw) continue;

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
  const parkLayer = vt.layers.park;
  if (parkLayer) {
    const extent = parkLayer.extent || 4096;
    for (let i = 0; i < parkLayer.length; i++) {
      const feat = parkLayer.feature(i);
      const name = typeof feat.properties.name === 'string' ? feat.properties.name : null;
      const geom = feat.loadGeometry();
      const ring = geom[0];
      if (!ring || ring.length < 3) continue;
      let sumLon = 0;
      let sumLat = 0;
      for (const pt of ring) {
        const [lon, lat] = toLonLat(pt.x, pt.y, extent);
        sumLon += lon;
        sumLat += lat;
      }
      parks.push({
        id: `ofm-p-${tile.key}-${i}`,
        name,
        type: 'park',
        lat: roundCoord(sumLat / ring.length),
        lon: roundCoord(sumLon / ring.length),
        radius: 55,
      });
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
    const mergedWoods = [...(sliced.woods ?? []), ...ofmWoods];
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
  maxTiles = 4
): Promise<{
  dataset: NetworkDataset;
  cacheStatus: 'HIT' | 'PARTIAL' | 'MISS';
  tileKeys: string[];
}> {
  const tiles = getTilesForBbox(bbox, originLat, originLon, maxTiles);

  // Lazily share ONE single Overpass query across all cache-missed tiles in this batch!
  let sharedOsmPromise: Promise<OverpassResponse | null> | null = null;
  const getSharedOsm = () => {
    if (!sharedOsmPromise) {
      let s = Infinity;
      let n = -Infinity;
      let w = Infinity;
      let e = -Infinity;
      for (const t of tiles) {
        if (t.bbox.south < s) s = t.bbox.south;
        if (t.bbox.north > n) n = t.bbox.north;
        if (t.bbox.west < w) w = t.bbox.west;
        if (t.bbox.east > e) e = t.bbox.east;
      }
      sharedOsmPromise = fetchNetworkOverpassForBbox({ south: s, north: n, west: w, east: e });
    }
    return sharedOsmPromise;
  };

  const loaded = await Promise.all(
    tiles.map((t) => {
      const key = `${NETWORK_TILE_VERSION}/${t.key}`;
      return loadOrBuildCachedTile(key, () => buildNetworkTile(t, getSharedOsm())).then((r) => ({
        tile: r.value,
        hit: r.hit,
      }));
    })
  );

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
      plazas.push({ ...p, xy: toXY(p.lon, p.lat) });
    }

    for (const pk of t.parks) {
      if (seenParkIds.has(pk.id)) continue;
      seenParkIds.add(pk.id);
      parks.push({ ...pk, xy: toXY(pk.lon, pk.lat) });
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
      const r: [number, number][] = [];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i + 1 < w.ring.length; i += 2) {
        const [x, y] = toXY(w.ring[i] / 1e6, w.ring[i + 1] / 1e6);
        r.push([x, y]);
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      if (r.length >= 3) {
        woods.push({
          id: w.id,
          name: w.name,
          leafType: w.leafType,
          b: [minX, minY, maxX, maxY],
          r,
        });
      }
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
