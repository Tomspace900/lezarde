import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

import {
  BUILDING_HEADER_SIZE,
  type BuildingsPack,
  type CompactBuilding,
  type DatasetMeta,
  type GeocodeResult,
  type StartPoint,
  type StopCategory,
} from '../shared/types.ts';
import { getSunPosition, parseParisDateTime } from './sun.ts';
import { ShadowEngine, type RawBuilding } from './shadows.ts';
import { BordeauxRouter, type NetworkDataset } from './router.ts';
import { getBordeauxWeather, getWeatherSlotForTime } from './weather.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, '..', 'dist');
const DATA_DIR = path.join(__dirname, '..', 'data');

const PORT = Number(process.env.PORT ?? 3456);
const DEFAULT_START: StartPoint = {
  label: 'Place Saint-Michel, 33000 Bordeaux',
  lat: 44.8344,
  lon: -0.5653,
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const VALID_STOPS = new Set<StopCategory>(['none', 'cafe', 'restaurant', 'bakery', 'bar', 'park']);

const SERVER_ROUTE_CACHE_MAX = 120;
const SERVER_ROUTE_CACHE_TTL_MS = 15 * 60 * 1000; // 15 min, matching weather cache

interface CachedRouteEntry {
  body: string;
  expiresAt: number;
}

const serverRouteCache = new Map<string, CachedRouteEntry>();

function getServerCachedRoute(key: string, now: number): string | null {
  const entry = serverRouteCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    serverRouteCache.delete(key);
    return null;
  }
  // Promote to MRU
  serverRouteCache.delete(key);
  serverRouteCache.set(key, entry);
  return entry.body;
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

let shadowEngine: ShadowEngine;
let router: BordeauxRouter;
let meta: DatasetMeta;

async function initEngine(): Promise<void> {
  const t0 = performance.now();
  const [bRaw, nRaw] = await Promise.all([
    fs.readFile(path.join(DATA_DIR, 'buildings.json'), 'utf8'),
    fs.readFile(path.join(DATA_DIR, 'network.json'), 'utf8'),
  ]);
  const bData = JSON.parse(bRaw) as { meta: DatasetMeta; buildings: RawBuilding[] };
  const nData = JSON.parse(nRaw) as NetworkDataset;
  meta = bData.meta;
  shadowEngine = new ShadowEngine(bData.buildings, meta);
  router = new BordeauxRouter(nData, shadowEngine);
  console.log(`[Server] Bordeaux engine loaded in ${Math.round(performance.now() - t0)} ms.`);
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  res.end(JSON.stringify(data));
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

function sanitizeSearchQuery(raw: string): string {
  // Strip control chars and angle brackets that trigger 400/500 on upstream BAN geocoder
  return raw
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

async function handleApi(res: http.ServerResponse, url: URL): Promise<void> {
  try {
    if (url.pathname === '/api/config') {
      return sendJson(res, 200, { defaultStart: DEFAULT_START, meta });
    }

    if (url.pathname === '/api/weather') {
      const lat = parseFiniteParam(url.searchParams, 'lat', {
        min: -90,
        max: 90,
        fallback: DEFAULT_START.lat,
      });
      const lon = parseFiniteParam(url.searchParams, 'lon', {
        min: -180,
        max: 180,
        fallback: DEFAULT_START.lon,
      });
      if (lat === null || lon === null) {
        return sendJson(res, 400, { error: 'Coordonnées météo invalides' });
      }
      const weather = await getBordeauxWeather(lat, lon);
      return sendJson(res, 200, weather);
    }

    if (url.pathname === '/api/geocode') {
      const rawQ = (url.searchParams.get('q') ?? '').trim();
      if (!rawQ) return sendJson(res, 400, { error: 'Paramètre q manquant' });
      const q = sanitizeSearchQuery(rawQ);
      if (q.length < 2) return sendJson(res, 200, { results: [] });

      const apiUrl =
        `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(q)}` +
        `&lat=${DEFAULT_START.lat}&lon=${DEFAULT_START.lon}&limit=5`;
      const r = await fetch(apiUrl, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) {
        // Upstream geocoder rejects certain malformed/non-address queries with 400/422
        return sendJson(res, 200, { results: [] });
      }
      const j = (await r.json()) as {
        features?: { properties: { label: string; city?: string }; geometry: { coordinates: [number, number] } }[];
      };
      const results: GeocodeResult[] = (j.features ?? [])
        .map((f) => ({
          label: f.properties.label,
          lon: f.geometry.coordinates[0],
          lat: f.geometry.coordinates[1],
          city: f.properties.city,
        }))
        .filter(
          (item) =>
            item.lat >= meta.bbox.south &&
            item.lat <= meta.bbox.north &&
            item.lon >= meta.bbox.west &&
            item.lon <= meta.bbox.east
        );
      return sendJson(res, 200, { results });
    }

    if (url.pathname === '/api/reverse') {
      const lat = parseFiniteParam(url.searchParams, 'lat', { min: -90, max: 90 });
      const lon = parseFiniteParam(url.searchParams, 'lon', { min: -180, max: 180 });
      if (lat === null || lon === null) {
        return sendJson(res, 400, { error: 'Coordonnées invalides' });
      }
      const fallbackLabel = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
      const apiUrl = `https://api-adresse.data.gouv.fr/reverse/?lon=${lon}&lat=${lat}&limit=1`;
      const r = await fetch(apiUrl, { signal: AbortSignal.timeout(6000) });
      if (!r.ok) {
        return sendJson(res, 200, { label: fallbackLabel });
      }
      const j = (await r.json()) as { features?: { properties?: { label?: string } }[] };
      const label = j.features?.[0]?.properties?.label ?? fallbackLabel;
      return sendJson(res, 200, { label });
    }

    if (url.pathname === '/api/buildings') {
      const lat = parseFiniteParam(url.searchParams, 'lat', {
        min: -90,
        max: 90,
        fallback: DEFAULT_START.lat,
      });
      const lon = parseFiniteParam(url.searchParams, 'lon', {
        min: -180,
        max: 180,
        fallback: DEFAULT_START.lon,
      });
      const radius = clampFiniteParam(url.searchParams, 'radius', 400, 1300, 950);
      if (lat === null || lon === null || radius === null) {
        return sendJson(res, 400, { error: 'Paramètres bâtiments invalides' });
      }
      const [cx, cy] = router.toLocal(lon, lat);
      const list = shadowEngine.getBuildingsInBox(cx - radius, cy - radius, cx + radius, cy + radius);

      const compact: CompactBuilding[] = [];
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        const isDetailed3D = Boolean(b.osm || (b.rs ?? 0) > 0 || (b.mh ?? 0) > 0.2);
        if (b.h < (isDetailed3D ? 1.5 : 3.0)) continue;
        const [minX, minY, maxX, maxY] = b.b;
        const bboxArea = (maxX - minX) * (maxY - minY);
        if (!isDetailed3D && bboxArea < 16) continue;
        if (isDetailed3D && bboxArea < 2) continue;

        const roofDir =
          b.rd !== undefined && b.rd >= 0 ? b.rd : b.ro === 1 ? -2 : -1;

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

        // Preserve higher vertex precision (0.25m) for detailed OSM 3D roofs/spires/parts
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
        if (flat.length >= BUILDING_HEADER_SIZE + 6) compact.push(flat);
      }

      const payload: BuildingsPack = {
        schemaVersion: 2,
        bounds: {
          minX: cx - radius,
          maxX: cx + radius,
          minY: cy - radius,
          maxY: cy + radius,
          minLon: meta.center.lon + (cx - radius) / meta.metersPerDegLon,
          maxLon: meta.center.lon + (cx + radius) / meta.metersPerDegLon,
          minLat: meta.center.lat + (cy - radius) / meta.metersPerDegLat,
          maxLat: meta.center.lat + (cy + radius) / meta.metersPerDegLat,
        },
        count: compact.length,
        buildings: compact,
      };

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(JSON.stringify(payload));
      return;
    }

    if (url.pathname === '/api/routes') {
      const mode = url.searchParams.get('mode') === 'point-to-point' ? 'point-to-point' : 'loop';
      const lat = parseFiniteParam(url.searchParams, 'lat', {
        min: -90,
        max: 90,
        fallback: DEFAULT_START.lat,
      });
      const lon = parseFiniteParam(url.searchParams, 'lon', {
        min: -180,
        max: 180,
        fallback: DEFAULT_START.lon,
      });
      const durationMin = clampFiniteParam(url.searchParams, 'duration', 10, 60, 25);
      const sunPriority = clampFiniteParam(url.searchParams, 'sunPriority', 0, 1, 0.65);
      if (lat === null || lon === null || durationMin === null || sunPriority === null) {
        return sendJson(res, 400, { error: 'Paramètres d’itinéraire invalides.' });
      }

      const rawStop = (url.searchParams.get('stop') ?? 'none').trim().toLowerCase() as StopCategory;
      const stopType: StopCategory = VALID_STOPS.has(rawStop) ? rawStop : 'none';
      const rawTime = url.searchParams.get('time')?.trim();
      const timeStr = rawTime && rawTime.length > 0 ? rawTime : new Date().toISOString().slice(0, 16);
      const date = parseParisDateTime(timeStr);
      if (!Number.isFinite(date.getTime())) {
        return sendJson(res, 400, { error: 'Date/heure invalide.' });
      }

      let endLat = NaN;
      let endLon = NaN;
      if (mode === 'point-to-point') {
        const parsedEndLat = parseFiniteParam(url.searchParams, 'endLat', { min: -90, max: 90 });
        const parsedEndLon = parseFiniteParam(url.searchParams, 'endLon', { min: -180, max: 180 });
        if (parsedEndLat === null || parsedEndLon === null) {
          return sendJson(res, 400, { error: 'Choisis une destination (point B) pour calculer un trajet A → B.' });
        }
        endLat = parsedEndLat;
        endLon = parsedEndLon;
      }

      const endKey = mode === 'point-to-point' ? `${endLat.toFixed(5)},${endLon.toFixed(5)}` : '-';
      const routeCacheKey = `${mode}|${lat.toFixed(5)},${lon.toFixed(5)}|${endKey}|${timeStr}|${durationMin}|${sunPriority.toFixed(2)}|${stopType}`;
      const now = Date.now();
      const cachedBody = getServerCachedRoute(routeCacheKey, now);
      if (cachedBody !== null) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Cache': 'HIT',
        });
        res.end(cachedBody);
        return;
      }

      const sun = getSunPosition(date, lat, lon);
      const weather = await getWeatherSlotForTime(lat, lon, timeStr);

      const sunInfo = {
        altitudeDeg: Math.round(sun.altitudeDeg * 10) / 10,
        azimuthDeg: Math.round(sun.azimuthDeg * 10) / 10,
        sunDir: sun.sunDir,
        isDay: sun.isDay,
      };

      const result =
        mode === 'point-to-point'
          ? router.generatePointToPoint({
              startLon: lon,
              startLat: lat,
              endLon,
              endLat,
              sun,
              weather,
              sunPriority,
              stopType,
            })
          : router.generateLoops({
              startLon: lon,
              startLat: lat,
              durationMin,
              sun,
              weather,
              sunPriority,
              stopType,
            });

      const body = JSON.stringify({ mode, time: timeStr, sun: sunInfo, weather, ...result });
      setServerCachedRoute(routeCacheKey, body, now);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Cache': 'MISS',
      });
      res.end(body);
      return;
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('[API Error]', url.pathname, err);
    return sendJson(res, 500, { error: 'Erreur interne du serveur' });
  }
}

async function handleStatic(res: http.ServerResponse, pathname: string): Promise<void> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  if (decoded.includes('\0')) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const rel = decoded === '/' ? '/index.html' : decoded;
  const resolved = path.resolve(DIST_DIR, '.' + rel);
  if (resolved !== DIST_DIR && !resolved.startsWith(DIST_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const st = await fs.stat(resolved);
    if (!st.isFile()) throw new Error('Not a file');
    const content = await fs.readFile(resolved);
    const ext = path.extname(resolved);
    const cacheControl = rel.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': cacheControl,
    });
    res.end(content);
  } catch {
    // SPA fallback to index.html for unknown non-file routes
    try {
      const indexHtml = await fs.readFile(path.join(DIST_DIR, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(indexHtml);
    } catch {
      res.writeHead(404);
      res.end('Build not found — run npm run build');
    }
  }
}

function getLocalLanIp(): string | null {
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return null;
}

async function main(): Promise<void> {
  await initEngine();
  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      void handleApi(res, url);
    } else {
      void handleStatic(res, url.pathname);
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    const lan = getLocalLanIp();
    console.log('\n🦎  Lézarde — Ta pause au soleil !');
    console.log(`   Local : http://localhost:${PORT}`);
    if (lan) console.log(`   Mobile (Wi-Fi) : http://${lan}:${PORT}`);
    console.log('');
  });
}

main().catch((err) => {
  console.error('Startup failed:', err);
  process.exit(1);
});
