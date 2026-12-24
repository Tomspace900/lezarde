import { parseMetarSky, type MetarSky } from '../metarSky.js';
import { fetchJson } from './openMeteo.js';

export interface StationReport {
  stationId: string;
  distanceKm: number;
  observedAtMs: number;
  sky: MetarSky;
}

export interface RawMetar {
  icaoId?: string;
  obsTime?: number;
  rawOb?: string;
  lat?: number;
  lon?: number;
}

const MAX_DISTANCE_KM = 35;
const MAX_AGE_MS = 75 * 60_000;
const MAX_STATIONS = 3;
const SEARCH_RADIUS_DEG = 0.45;

function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const kmPerDeg = 111.2;
  const dLat = (lat2 - lat1) * kmPerDeg;
  const dLon = (lon2 - lon1) * kmPerDeg * Math.cos(((lat1 + lat2) * Math.PI) / 360);
  return Math.hypot(dLat, dLon);
}

/** Airport weather reports around a point (NOAA Aviation Weather Center). */
export async function fetchMetars(lat: number, lon: number): Promise<RawMetar[]> {
  const dLon = SEARCH_RADIUS_DEG / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const bbox = [lat - SEARCH_RADIUS_DEG, lon - dLon, lat + SEARCH_RADIUS_DEG, lon + dLon]
    .map((v) => v.toFixed(2))
    .join(',');
  const raw = await fetchJson<unknown>(
    `https://aviationweather.gov/api/data/metar?bbox=${bbox}&format=json&hours=2`,
    10_000
  );
  return Array.isArray(raw) ? (raw as RawMetar[]) : [];
}

/** Latest usable report of the nearest stations. */
export function selectReports(
  metars: RawMetar[],
  lat: number,
  lon: number,
  nowMs: number
): StationReport[] {
  const latest = new Map<string, StationReport>();
  for (const m of metars) {
    if (!m.icaoId || !m.rawOb || !m.obsTime || m.lat === undefined || m.lon === undefined) continue;
    const observedAtMs = m.obsTime * 1000;
    if (observedAtMs > nowMs + 5 * 60_000 || nowMs - observedAtMs > MAX_AGE_MS) continue;
    const distance = distanceKm(lat, lon, m.lat, m.lon);
    if (distance > MAX_DISTANCE_KM) continue;
    const known = latest.get(m.icaoId);
    if (known && known.observedAtMs >= observedAtMs) continue;
    const sky = parseMetarSky(m.rawOb);
    if (sky) latest.set(m.icaoId, { stationId: m.icaoId, distanceKm: distance, observedAtMs, sky });
  }
  return [...latest.values()].sort((a, b) => a.distanceKm - b.distanceKm).slice(0, MAX_STATIONS);
}
