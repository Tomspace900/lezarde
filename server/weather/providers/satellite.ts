import { clearSkyOverHour } from '../clearSky.js';
import { fetchJson } from './openMeteo.js';

export interface SatelliteRadiation {
  /** Unix seconds; each value is the mean over the hour ending at that time. */
  time: number[];
  dni: (number | null)[];
}

const HOUR_MS = 3_600_000;
const MIN_ALTITUDE_DEG = 8;
const MAX_AGE_MS = 3 * HOUR_MS;

/** Direct radiation observed by weather satellites, at the exact point (via Open-Meteo). */
export async function fetchSatelliteRadiation(
  lat: number,
  lon: number
): Promise<SatelliteRadiation> {
  const raw = await fetchJson<{
    hourly?: { time?: number[]; direct_normal_irradiance?: (number | null)[] };
  }>(
    `https://satellite-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}` +
      `&hourly=direct_normal_irradiance&models=satellite_radiation_seamless` +
      `&past_days=1&forecast_days=1&timeformat=unixtime&timezone=GMT`,
    4_000
  );
  return { time: raw.hourly?.time ?? [], dni: raw.hourly?.direct_normal_irradiance ?? [] };
}

/** Most recent complete daytime hour, as a ratio to clear-sky radiation. */
export function latestSatelliteRatio(
  data: SatelliteRadiation,
  lat: number,
  lon: number,
  nowMs: number
): { startMs: number; ratio: number } | null {
  for (let i = data.time.length - 1; i >= 0; i--) {
    const endMs = data.time[i] * 1000;
    const dni = data.dni[i];
    if (endMs > nowMs || dni === null || dni === undefined) continue;
    if (nowMs - endMs > MAX_AGE_MS) return null;
    const startMs = endMs - HOUR_MS;
    const clearSky = clearSkyOverHour(startMs, lat, lon);
    if (clearSky.altitudeDeg < MIN_ALTITUDE_DEG) return null;
    return { startMs, ratio: Math.max(0, Math.min(1, dni / clearSky.dni)) };
  }
  return null;
}
