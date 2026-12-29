import {
  BUILDING_HEADER_SIZE,
  type BuildingsPack,
  type BuildingsTilePack,
  type CityBbox,
  type CompactBuilding,
  type ConfigResponse,
  type StopCategory,
  type SunPreference,
} from '../shared/types.js';
import {
  DEFAULT_LOOP_DURATION_MIN,
  MAX_LOOP_DURATION_MIN,
  MIN_LOOP_DURATION_MIN,
} from '../shared/loopDuration.js';
import {
  BUILDING_TILE_ZOOM,
  loadBuildingsForPoint,
  loadBuildingsForZ14Tiles,
  loadSingleBuildingTile,
} from './buildingTiles.js';
import { loadElevationForBbox, loadTileElevationGrid } from './elevationTiles.js';
import { geocodeWorldwide, reverseGeocodeWorldwide } from './geocode.js';
import { loadNetworkForBbox } from './networkTiles.js';
import { RouteAbortedError, WalkRouter } from './router.js';
import { ShadowEngine } from './shadows.js';
import { fallbackTimeZoneFromLon, formatLocalNowISO, getSunPosition, parseLocalDateTime } from './sun.js';
import {
  bboxAroundPoint,
  bboxAroundTwoPoints,
  distanceMeters,
  getTilesForBbox,
  makeTileCoord,
  TILE_ZOOM,
} from './tiles.js';
import { loadVegetationForZ14Tiles, loadVegetationForZ15Tile } from './vegetationTiles.js';
import { getLocalWeather, getWeatherAndTimezoneForTime } from './weather/index.js';

/** Default neighborhood radius covering loops up to 35 min; longer walks expand automatically */
const LOOP_AREA_RADIUS_M = 1350;
const LONG_LOOP_AREA_RADIUS_M = 1950;

const VALID_STOPS = new Set<StopCategory>(['none', 'cafe', 'restaurant', 'bakery', 'bar', 'park']);

// Neutral fallback used only when no Vercel IP geolocation header is present (e.g. local dev)
const FALLBACK_LAT = Number(process.env.DEFAULT_START_LAT ?? 44.8378);
const FALLBACK_LON = Number(process.env.DEFAULT_START_LON ?? -0.5792);
const FALLBACK_LABEL = process.env.DEFAULT_START_LABEL ?? 'Bordeaux, France';

const SERVER_ROUTE_CACHE_MAX = 100;
const SERVER_ROUTE_CACHE_TTL_MS = 5 * 60 * 1000; // routes embed the weather, which follows live observations

const SURVEY_RETRY_MS = 30_000;

const BUILDING_WIRE_CACHE_MAX = 96;
const BUILDING_WIRE_PARTIAL_TTL_MS = 60_000;

interface CachedBuildingWireEntry {
  body: string;
  complete: boolean;
  expiresAt: number;
}

const buildingWireCache = new Map<string, CachedBuildingWireEntry>();

function getCachedBuildingWire(key: string, now: number): CachedBuildingWireEntry | null {
  const entry = buildingWireCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    buildingWireCache.delete(key);
    return null;
  }
  buildingWireCache.delete(key);
  buildingWireCache.set(key, entry);
  return entry;
}

function setCachedBuildingWire(key: string, body: string, complete: boolean, now: number): void {
  if (buildingWireCache.has(key)) {
    buildingWireCache.delete(key);
  } else if (buildingWireCache.size >= BUILDING_WIRE_CACHE_MAX) {
    const oldest = buildingWireCache.keys().next().value;
    if (oldest !== undefined) buildingWireCache.delete(oldest);
  }
  buildingWireCache.set(key, {
    body,
    complete,
    expiresAt: complete ? Infinity : now + BUILDING_WIRE_PARTIAL_TTL_MS,
  });
}

interface CachedRouteEntry {
  body: string;
  expiresAt: number;
}

const serverRouteCache = new Map<string, CachedRouteEntry>();

function getServerCachedRoute(key: string, now: number): CachedRouteEntry | null {
  const entry = serverRouteCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    serverRouteCache.delete(key);
    return null;
  }
  serverRouteCache.delete(key);
  serverRouteCache.set(key, entry);
  return entry;
}

function setServerCachedRoute(key: string, body: string, now: number): void {
  if (serverRouteCache.has(key)) {
    serverRouteCache.delete(key);
  } else if (serverRouteCache.size >= SERVER_ROUTE_CACHE_MAX) {
    const oldestKey = serverRouteCache.keys().next().value;
    if (oldestKey !== undefined) serverRouteCache.delete(oldestKey);
  }
  serverRouteCache.set(key, { body, expiresAt: now + SERVER_ROUTE_CACHE_TTL_MS });
}

interface NeighborhoodEngineEntry {
  router: WalkRouter;
  builtAt: number;
}

const NEIGHBORHOOD_CACHE_MAX = 4;
const NEIGHBORHOOD_CACHE_TTL_MS = 30 * 60 * 1000;
const neighborhoodCache = new Map<string, NeighborhoodEngineEntry>();
const pendingNeighborhoods = new Map<
  string,
  Promise<{ router: WalkRouter; tileCache: 'HIT' | 'PARTIAL' | 'MISS' }>
>();

async function getNeighborhoodRouter(
  centerLat: number,
  centerLon: number,
  bbox: CityBbox,
  maxTiles: number
): Promise<{ router: WalkRouter; tileCache: 'HIT' | 'PARTIAL' | 'MISS' }> {
  const tiles = getTilesForBbox(bbox, centerLat, centerLon, maxTiles);
  const sortedKeys = tiles.map((t) => t.key).sort();
  const key = sortedKeys.join(',');
  const now = Date.now();

  const existing = neighborhoodCache.get(key);
  if (existing && now - existing.builtAt < NEIGHBORHOOD_CACHE_TTL_MS) {
    neighborhoodCache.delete(key);
    neighborhoodCache.set(key, existing);
    return { router: existing.router, tileCache: 'HIT' };
  }

  const inflight = pendingNeighborhoods.get(key);
  if (inflight) return inflight;

  // Use the geometric center of the union of these tiles as a stable local projection origin
  let unionSouth = Infinity;
  let unionNorth = -Infinity;
  let unionWest = Infinity;
  let unionEast = -Infinity;
  for (const t of tiles) {
    if (t.bbox.south < unionSouth) unionSouth = t.bbox.south;
    if (t.bbox.north > unionNorth) unionNorth = t.bbox.north;
    if (t.bbox.west < unionWest) unionWest = t.bbox.west;
    if (t.bbox.east > unionEast) unionEast = t.bbox.east;
  }
  const unionBbox: CityBbox = {
    south: unionSouth,
    north: unionNorth,
    west: unionWest,
    east: unionEast,
  };
  const originLat = (unionSouth + unionNorth) * 0.5;
  const originLon = (unionWest + unionEast) * 0.5;

  const task = (async () => {
    // Load the exact same z=14 tiles across network, elevation, vegetation, and their 4 z=15 building children
    const [bRes, nRes, eRes, vRes] = await Promise.all([
      loadBuildingsForZ14Tiles(originLat, originLon, unionBbox, tiles),
      loadNetworkForBbox(originLat, originLon, unionBbox, maxTiles, tiles),
      loadElevationForBbox(originLat, originLon, unionBbox, maxTiles, undefined, tiles),
      loadVegetationForZ14Tiles(originLat, originLon, tiles),
    ]);

    const shadowEngine = new ShadowEngine(bRes.buildings, bRes.meta, {
      woods: nRes.dataset.woods?.map((w) => {
        const x = (w.b[0] + w.b[2]) * 0.5;
        const y = (w.b[1] + w.b[3]) * 0.5;
        return vRes.surveyedAreas.some((a) => x >= a[0] && x <= a[2] && y >= a[1] && y <= a[3])
          ? { ...w, surveyed: true }
          : w;
      }),
      canopies: vRes.canopies,
      trees: vRes.trees,
      elevation: eRes.grid,
    });
    const router = new WalkRouter({ ...nRes.dataset, waters: vRes.waters }, shadowEngine);

    const tileCache: 'HIT' | 'PARTIAL' | 'MISS' =
      bRes.cacheStatus === 'HIT' && nRes.cacheStatus === 'HIT' && vRes.cacheStatus === 'HIT'
        ? 'HIT'
        : bRes.cacheStatus === 'MISS' && nRes.cacheStatus === 'MISS'
          ? 'MISS'
          : 'PARTIAL';

    if (neighborhoodCache.has(key)) {
      neighborhoodCache.delete(key);
    } else if (neighborhoodCache.size >= NEIGHBORHOOD_CACHE_MAX) {
      const oldest = neighborhoodCache.keys().next().value;
      if (oldest !== undefined) neighborhoodCache.delete(oldest);
    }
    // Plan the next walks with the real trees as soon as their survey is ready
    const ageMs = vRes.isSurveyPending ? NEIGHBORHOOD_CACHE_TTL_MS - SURVEY_RETRY_MS : 0;
    neighborhoodCache.set(key, { router, builtAt: Date.now() - ageMs });

    return { router, tileCache };
  })();

  pendingNeighborhoods.set(key, task);
  try {
    return await task;
  } finally {
    pendingNeighborhoods.delete(key);
  }
}

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache',
      ...extraHeaders,
    },
  });
}

function parseFiniteParam(
  params: URLSearchParams,
  name: string,
  opts: { min?: number; max?: number; fallback?: number } = {}
): number | null {
  const raw = params.get(name);
  if (raw === null || raw.trim() === '') {
    return opts.fallback !== undefined ? opts.fallback : null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  if (opts.min !== undefined && n < opts.min) return null;
  if (opts.max !== undefined && n > opts.max) return null;
  return n;
}

function clampFiniteParam(
  params: URLSearchParams,
  name: string,
  min: number,
  max: number,
  fallback: number
): number | null {
  const raw = params.get(name);
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function safeDecodeHeader(value: string | null): string | null {
  if (!value) return null;
  try {
    return decodeURIComponent(value).trim() || null;
  } catch {
    return value.trim() || null;
  }
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// -----------------------------------------------------------------------------
// 1. /api/config
// -----------------------------------------------------------------------------
export async function handleConfigRequest(request: Request): Promise<Response> {
  const rawLat = request.headers.get('x-vercel-ip-latitude')?.trim();
  const rawLon = request.headers.get('x-vercel-ip-longitude')?.trim();
  const ipLat = rawLat ? Number(rawLat) : NaN;
  const ipLon = rawLon ? Number(rawLon) : NaN;
  const ipCity = safeDecodeHeader(request.headers.get('x-vercel-ip-city'));
  const ipCountry = safeDecodeHeader(request.headers.get('x-vercel-ip-country'));
  const rawIpTz = safeDecodeHeader(request.headers.get('x-vercel-ip-timezone'));
  const ipTz = rawIpTz && isValidTimeZone(rawIpTz) ? rawIpTz : null;

  const hasValidGeo =
    Number.isFinite(ipLat) &&
    Number.isFinite(ipLon) &&
    ipLat >= -85 &&
    ipLat <= 85 &&
    ipLon >= -180 &&
    ipLon <= 180 &&
    !(ipLat === 0 && ipLon === 0);

  const label = hasValidGeo
    ? [ipCity, ipCountry].filter(Boolean).join(', ') || `${ipLat.toFixed(3)}, ${ipLon.toFixed(3)}`
    : FALLBACK_LABEL;

  const payload: ConfigResponse = {
    defaultStart: {
      lat: hasValidGeo ? ipLat : FALLBACK_LAT,
      lon: hasValidGeo ? ipLon : FALLBACK_LON,
      label,
    },
    timezone: ipTz ?? fallbackTimeZoneFromLon(hasValidGeo ? ipLon : FALLBACK_LON),
    tileZoom: TILE_ZOOM,
    detectedFromIp: hasValidGeo,
  };

  return jsonResponse(payload, 200, { 'Cache-Control': 'private, no-store' });
}

// -----------------------------------------------------------------------------
// 2. /api/weather
// -----------------------------------------------------------------------------
export async function handleWeatherRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const lat = parseFiniteParam(url.searchParams, 'lat', {
    min: -85,
    max: 85,
    fallback: FALLBACK_LAT,
  });
  const lon = parseFiniteParam(url.searchParams, 'lon', {
    min: -180,
    max: 180,
    fallback: FALLBACK_LON,
  });
  if (lat === null || lon === null) {
    return jsonResponse({ error: 'Coordonnées météo invalides' }, 400);
  }
  try {
    const waitForObservations = url.searchParams.get('obs') === 'wait';
    const weather = await getLocalWeather(lat, lon, waitForObservations);
    // Short on purpose: the current hour follows live observations
    return jsonResponse(weather, 200, {
      'Cache-Control': weather.observationsPending
        ? 'no-store'
        : 'public, max-age=120, s-maxage=300, stale-while-revalidate=300',
    });
  } catch (err) {
    console.error('[API /api/weather]', err);
    return jsonResponse({ error: 'Prévisions météo momentanément indisponibles' }, 502);
  }
}

// -----------------------------------------------------------------------------
// 3. /api/geocode
// -----------------------------------------------------------------------------
export async function handleGeocodeRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const rawQ = (url.searchParams.get('q') ?? '').trim();
  if (!rawQ) return jsonResponse({ error: 'Paramètre q manquant' }, 400);

  const biasLat = parseFiniteParam(url.searchParams, 'lat', { min: -85, max: 85 }) ?? undefined;
  const biasLon = parseFiniteParam(url.searchParams, 'lon', { min: -180, max: 180 }) ?? undefined;

  try {
    const results = await geocodeWorldwide(rawQ, biasLat, biasLon);
    return jsonResponse(
      { results },
      200,
      {
        'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800',
      }
    );
  } catch (err) {
    console.error('[API /api/geocode]', err);
    return jsonResponse({ results: [] }, 200, { 'Cache-Control': 'no-cache' });
  }
}

// -----------------------------------------------------------------------------
// 4. /api/reverse
// -----------------------------------------------------------------------------
export async function handleReverseRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const lat = parseFiniteParam(url.searchParams, 'lat', { min: -85, max: 85 });
  const lon = parseFiniteParam(url.searchParams, 'lon', { min: -180, max: 180 });
  if (lat === null || lon === null) {
    return jsonResponse({ error: 'Coordonnées invalides' }, 400);
  }
  try {
    const { label, ok } = await reverseGeocodeWorldwide(lat, lon);
    return jsonResponse(
      { label },
      200,
      {
        'Cache-Control': ok
          ? 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800'
          : 'no-cache',
      }
    );
  } catch (err) {
    console.error('[API /api/reverse]', err);
    return jsonResponse({ label: `${lat.toFixed(4)}, ${lon.toFixed(4)}` }, 200, {
      'Cache-Control': 'no-cache',
    });
  }
}

function compactBuildingsList(
  buildings: import('./shadows.js').RawBuilding[],
  maxDistSq = Infinity
): { compact: CompactBuilding[]; holes: number[][] } {
  const compact: CompactBuilding[] = [];
  const holes: number[][] = [];
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    const isDetailed3D = Boolean(b.osm || (b.rs ?? 0) > 0 || (b.mh ?? 0) > 0.2);
    if (b.h < (isDetailed3D ? 1.5 : 3.0)) continue;
    const [minX, minY, maxX, maxY] = b.b;
    if (Number.isFinite(maxDistSq)) {
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      if (cx * cx + cy * cy > maxDistSq) continue;
    }

    const bboxArea = (maxX - minX) * (maxY - minY);
    if (!isDetailed3D && bboxArea < 16) continue;
    if (isDetailed3D && bboxArea < 2) continue;

    const roofDir = b.rd !== undefined && b.rd >= 0 ? b.rd : b.ro === 1 ? -2 : -1;

    const ring = b.r;
    const flat: number[] = [
      Math.round(b.h * 10) / 10,
      b.mh ? Math.round(b.mh * 10) / 10 : 0,
      b.rs ?? 0,
      b.rh ? Math.round(b.rh * 10) / 10 : 0,
      roofDir,
      b.rm ?? 0,
      b.rc ?? 0,
      b.wc ?? 0,
    ];

    const quant = isDetailed3D ? 4 : 2;
    const minSeg = isDetailed3D ? 0.35 : 1.0;
    let prevX = Infinity;
    let prevY = Infinity;
    for (let k = 0; k < ring.length - 1; k++) {
      const x = Math.round(ring[k][0] * quant) / quant;
      const y = Math.round(ring[k][1] * quant) / quant;
      if (Math.hypot(x - prevX, y - prevY) < minSeg && k > 0) continue;
      flat.push(x, y);
      prevX = x;
      prevY = y;
    }
    if (flat.length < BUILDING_HEADER_SIZE + 6) continue;
    for (const hole of b.holes ?? []) {
      const entry = [compact.length];
      for (let k = 0; k < hole.length - 1; k++) {
        entry.push(Math.round(hole[k][0] * 4) / 4, Math.round(hole[k][1] * 4) / 4);
      }
      if (entry.length >= 7) holes.push(entry);
    }
    compact.push(flat);
  }
  return { compact, holes };
}

// -----------------------------------------------------------------------------
// 5. /api/buildings (supports incremental ?z=15&x=...&y=... and legacy ?lat=&lon=&radius=)
// -----------------------------------------------------------------------------
export async function handleBuildingsRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);

  // Mode A: Single deterministic z=15 tile for incremental GPU streaming (immutable CDN key!)
  if (url.searchParams.has('x') || url.searchParams.has('y') || url.searchParams.has('z')) {
    const z = parseFiniteParam(url.searchParams, 'z', {
      min: BUILDING_TILE_ZOOM,
      max: BUILDING_TILE_ZOOM,
      fallback: BUILDING_TILE_ZOOM,
    });
    const maxCoord = 2 ** BUILDING_TILE_ZOOM - 1;
    const x = parseFiniteParam(url.searchParams, 'x', { min: 0, max: maxCoord });
    const y = parseFiniteParam(url.searchParams, 'y', { min: 0, max: maxCoord });
    if (z === null || x === null || y === null || !Number.isInteger(x) || !Number.isInteger(y)) {
      return jsonResponse({ error: 'Coordonnées de tuile bâtiments invalides' }, 400);
    }

    const vParam = url.searchParams.get('v') ?? '';
    const wireKey = `${z}_${x}_${y}_${vParam}`;
    const now = Date.now();
    const wireHit = getCachedBuildingWire(wireKey, now);
    if (wireHit !== null) {
      return new Response(wireHit.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': wireHit.complete
            ? 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=2592000'
            : 'public, max-age=300, s-maxage=1800, stale-while-revalidate=3600',
          'Vercel-CDN-Cache-Control': wireHit.complete
            ? 'public, s-maxage=604800, stale-while-revalidate=2592000'
            : 'public, s-maxage=1800, stale-while-revalidate=3600',
          'X-Tile-Cache': 'HIT',
          ...(wireHit.complete ? { 'X-Tile-Complete': '1' } : { 'X-Tile-Partial': '1' }),
        },
      });
    }

    try {
      const tileCoord = makeTileCoord(x, y, z);
      const [bldgRes, vegRes, elevGrid] = await Promise.all([
        loadSingleBuildingTile(z, x, y),
        loadVegetationForZ15Tile(tileCoord),
        loadTileElevationGrid(tileCoord, 33),
      ]);
      const { tile, meta, buildings, s3db, cacheStatus } = bldgRes;
      const { compact, holes } = compactBuildingsList(buildings);
      const payload: BuildingsTilePack = {
        schemaVersion: 2,
        tileKey: tile.key,
        z: tile.z,
        x: tile.x,
        y: tile.y,
        origin: {
          lat: meta.center.lat,
          lon: meta.center.lon,
          metersPerDegLat: meta.metersPerDegLat,
          metersPerDegLon: meta.metersPerDegLon,
        },
        count: compact.length,
        buildings: compact,
        ...(holes.length > 0 ? { buildingHoles: holes } : {}),
        ...(vegRes.canopies.length > 0 ? { canopies: vegRes.canopies } : {}),
        ...(vegRes.trees.length > 0 ? { trees: vegRes.trees } : {}),
        ...(elevGrid ? { elevation: elevGrid } : {}),
        ...(vegRes.isSurveyPending ? { treesPending: true } : {}),
        tileCache: cacheStatus,
      };
      // Pin a tile for days whenever every upstream source answered (including legitimately empty tiles)
      const isComplete = s3db && vegRes.complete && elevGrid !== undefined;
      const body = JSON.stringify(payload);
      if (vegRes.isSurveyPending) {
        // Provisional trees: the map asks again within seconds, no cache may answer in between
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Tile-Cache': cacheStatus,
            'X-Tile-Partial': '1',
          },
        });
      }
      setCachedBuildingWire(wireKey, body, isComplete, now);
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': isComplete
            ? 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=2592000'
            : 'public, max-age=300, s-maxage=1800, stale-while-revalidate=3600',
          'Vercel-CDN-Cache-Control': isComplete
            ? 'public, s-maxage=604800, stale-while-revalidate=2592000'
            : 'public, s-maxage=1800, stale-while-revalidate=3600',
          'X-Tile-Cache': cacheStatus,
          ...(isComplete ? { 'X-Tile-Complete': '1' } : { 'X-Tile-Partial': '1' }),
        },
      });
    } catch (err) {
      console.error('[API /api/buildings tile]', err);
      return jsonResponse({ error: 'Impossible de charger cette tuile 3D.' }, 502, {
        'Cache-Control': 'no-cache',
      });
    }
  }

  // Mode B: Circular neighborhood pack (?lat=&lon=&radius=)
  const lat = parseFiniteParam(url.searchParams, 'lat', {
    min: -85,
    max: 85,
    fallback: FALLBACK_LAT,
  });
  const lon = parseFiniteParam(url.searchParams, 'lon', {
    min: -180,
    max: 180,
    fallback: FALLBACK_LON,
  });
  const radius = clampFiniteParam(url.searchParams, 'radius', 400, 2200, 1650);
  if (lat === null || lon === null || radius === null) {
    return jsonResponse({ error: 'Paramètres bâtiments invalides' }, 400);
  }

  const qLat = Math.round(lat * 1000) / 1000;
  const qLon = Math.round(lon * 1000) / 1000;

  try {
    const { meta, buildings, cacheStatus } = await loadBuildingsForPoint(qLat, qLon, radius);
    const { compact } = compactBuildingsList(buildings, (radius + 20) ** 2);

    const payload: BuildingsPack = {
      schemaVersion: 2,
      origin: {
        lat: meta.center.lat,
        lon: meta.center.lon,
        metersPerDegLat: meta.metersPerDegLat,
        metersPerDegLon: meta.metersPerDegLon,
      },
      bounds: {
        minX: -radius,
        maxX: radius,
        minY: -radius,
        maxY: radius,
        minLon: meta.center.lon - radius / meta.metersPerDegLon,
        maxLon: meta.center.lon + radius / meta.metersPerDegLon,
        minLat: meta.center.lat - radius / meta.metersPerDegLat,
        maxLat: meta.center.lat + radius / meta.metersPerDegLat,
      },
      radius,
      count: compact.length,
      buildings: compact,
      tileCache: cacheStatus,
    };

    return jsonResponse(payload, 200, {
      'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800',
      'Vercel-CDN-Cache-Control': 'public, s-maxage=86400, stale-while-revalidate=604800',
      'X-Tile-Cache': cacheStatus,
    });
  } catch (err) {
    console.error('[API /api/buildings]', err);
    return jsonResponse({ error: 'Impossible de charger les bâtiments 3D de cette zone.' }, 502);
  }
}

// -----------------------------------------------------------------------------
// 6. /api/routes
// -----------------------------------------------------------------------------
export async function handleRoutesRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const mode = url.searchParams.get('mode') === 'point-to-point' ? 'point-to-point' : 'loop';
  const lat = parseFiniteParam(url.searchParams, 'lat', {
    min: -85,
    max: 85,
    fallback: FALLBACK_LAT,
  });
  const lon = parseFiniteParam(url.searchParams, 'lon', {
    min: -180,
    max: 180,
    fallback: FALLBACK_LON,
  });
  const durationMin = clampFiniteParam(
    url.searchParams,
    'duration',
    MIN_LOOP_DURATION_MIN,
    MAX_LOOP_DURATION_MIN,
    DEFAULT_LOOP_DURATION_MIN
  );
  const sunPriority = clampFiniteParam(url.searchParams, 'sunPriority', 0, 1, 0.65);
  if (lat === null || lon === null || durationMin === null || sunPriority === null) {
    return jsonResponse({ error: 'Paramètres d’itinéraire invalides.' }, 400);
  }

  const rawStop = (url.searchParams.get('stop') ?? 'none').trim().toLowerCase() as StopCategory;
  const stopType: StopCategory = VALID_STOPS.has(rawStop) ? rawStop : 'none';
  const rawPref = (url.searchParams.get('preference') ?? 'auto').trim().toLowerCase();
  const preference: SunPreference =
    rawPref === 'sun' || rawPref === 'shade' ? rawPref : 'auto';
  const rawTime = url.searchParams.get('time')?.trim();
  const rawTz = url.searchParams.get('tz')?.trim();
  const hintTz = rawTz && isValidTimeZone(rawTz) ? rawTz : undefined;

  let endLat = NaN;
  let endLon = NaN;
  if (mode === 'point-to-point') {
    const parsedEndLat = parseFiniteParam(url.searchParams, 'endLat', { min: -85, max: 85 });
    const parsedEndLon = parseFiniteParam(url.searchParams, 'endLon', { min: -180, max: 180 });
    if (parsedEndLat === null || parsedEndLon === null) {
      return jsonResponse(
        { error: 'Choisis une destination (point B) pour calculer un trajet A → B.' },
        400
      );
    }
    const straightM = distanceMeters(lat, lon, parsedEndLat, parsedEndLon);
    if (straightM > 5500) {
      return jsonResponse(
        { error: 'La destination est trop éloignée pour une balade à pied (> 5,5 km).' },
        200
      );
    }
    endLat = parsedEndLat;
    endLon = parsedEndLon;
  }

  const focusLat = mode === 'point-to-point' ? (lat + endLat) * 0.5 : lat;
  const focusLon = mode === 'point-to-point' ? (lon + endLon) * 0.5 : lon;
  const fallbackTz = hintTz ?? fallbackTimeZoneFromLon(focusLon);
  const timeStr = rawTime && rawTime.length > 0 ? rawTime : formatLocalNowISO(fallbackTz);

  // Validate time param synchronously BEFORE launching upstream weather/tile fetches
  if (!Number.isFinite(parseLocalDateTime(timeStr, fallbackTz).getTime())) {
    return jsonResponse({ error: 'Date/heure invalide.' }, 400);
  }

  const endKey = mode === 'point-to-point' ? `${endLat.toFixed(5)},${endLon.toFixed(5)}` : '-';
  const routeCacheKey = `${mode}|${lat.toFixed(5)},${lon.toFixed(5)}|${endKey}|${timeStr}|${durationMin}|${sunPriority.toFixed(2)}|${stopType}|${preference}`;
  const now = Date.now();

  const cached = getServerCachedRoute(routeCacheKey, now);
  if (cached !== null) {
    return new Response(cached.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=60',
        'X-Cache': 'HIT',
        'X-Tile-Cache': 'HIT',
      },
    });
  }

  try {
    // Scope tile fetch to match the walk's real reach so 45-60 min loops & long A->B never hit tile walls
    let searchBbox: CityBbox;
    let maxTiles = 4;
    if (mode === 'point-to-point') {
      const straightM = distanceMeters(lat, lon, endLat, endLon);
      const padM = Math.min(800, Math.max(450, straightM * 0.3));
      searchBbox = bboxAroundTwoPoints(lat, lon, endLat, endLon, padM);
      maxTiles = straightM > 2200 ? 9 : 4;
    } else if (durationMin >= 45) {
      searchBbox = bboxAroundPoint(lat, lon, LONG_LOOP_AREA_RADIUS_M);
      maxTiles = 9;
    } else {
      searchBbox = bboxAroundPoint(lat, lon, LOOP_AREA_RADIUS_M);
      maxTiles = 4;
    }

    const [weatherRes, routerRes] = await Promise.all([
      getWeatherAndTimezoneForTime(focusLat, focusLon, timeStr, hintTz),
      getNeighborhoodRouter(focusLat, focusLon, searchBbox, maxTiles),
    ]);

    const { weather, timezone, date, observationsPending } = weatherRes;
    if (!Number.isFinite(date.getTime())) {
      return jsonResponse({ error: 'Date/heure invalide.' }, 400);
    }

    const sun = getSunPosition(date, focusLat, focusLon);
    const sunInfo = {
      altitudeDeg: Math.round(sun.altitudeDeg * 10) / 10,
      azimuthDeg: Math.round(sun.azimuthDeg * 10) / 10,
      sunDir: sun.sunDir,
      isDay: sun.isDay,
    };

    if (request.signal.aborted) {
      return new Response(null, { status: 499 });
    }

    const result =
      mode === 'point-to-point'
        ? await routerRes.router.generatePointToPoint({
            startLon: lon,
            startLat: lat,
            endLon,
            endLat,
            sun,
            weather,
            sunPriority,
            stopType,
            preference,
            startDate: date,
            timeZone: timezone,
            signal: request.signal,
          })
        : await routerRes.router.generateLoops({
            startLon: lon,
            startLat: lat,
            durationMin,
            sun,
            weather,
            sunPriority,
            stopType,
            preference,
            startDate: date,
            timeZone: timezone,
            signal: request.signal,
          });

    const body = JSON.stringify({
      mode,
      time: timeStr,
      timezone,
      preference,
      sun: sunInfo,
      weather,
      tileCache: routerRes.tileCache,
      ...result,
    });

    const isFinal = !result.error && !observationsPending;
    if (isFinal) {
      setServerCachedRoute(routeCacheKey, body, now);
    }

    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': isFinal
          ? 'public, max-age=60, s-maxage=300, stale-while-revalidate=60'
          : 'no-store',
        'X-Cache': 'MISS',
        'X-Tile-Cache': routerRes.tileCache,
      },
    });
  } catch (err) {
    if (err instanceof RouteAbortedError || request.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    console.error('[API /api/routes]', err);
    return jsonResponse(
      { error: 'Impossible de charger les rues de ce quartier pour le moment. Réessaie dans quelques secondes.' },
      502
    );
  }
}
