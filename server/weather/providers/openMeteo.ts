/** Hourly arrays share the index of `time` (local wall-clock ISO strings, `timezone=auto`). */
export interface BaseForecast {
  timezone?: string;
  timezone_abbreviation?: string;
  utc_offset_seconds?: number;
  hourly: {
    time: string[];
    temperature_2m: (number | null)[];
    apparent_temperature: (number | null)[];
    cloud_cover: (number | null)[];
    cloud_cover_low: (number | null)[];
    cloud_cover_mid: (number | null)[];
    cloud_cover_high: (number | null)[];
    direct_radiation: (number | null)[];
    direct_normal_irradiance: (number | null)[];
    sunshine_duration: (number | null)[];
    precipitation_probability: (number | null)[];
    precipitation: (number | null)[];
    wind_speed_10m: (number | null)[];
    wind_direction_10m?: (number | null)[];
    weather_code: (number | null)[];
  };
  daily?: {
    sunrise?: string[];
    sunset?: string[];
  };
}

/** Multi-model payload: every variable is suffixed `_<model>`. */
export interface ModelForecasts {
  hourly: { time: string[] } & Record<string, (number | string | null)[] | undefined>;
}

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

const BASE_HOURLY = [
  'temperature_2m',
  'apparent_temperature',
  'cloud_cover',
  'cloud_cover_low',
  'cloud_cover_mid',
  'cloud_cover_high',
  'direct_radiation',
  'direct_normal_irradiance',
  'sunshine_duration',
  'precipitation_probability',
  'precipitation',
  'wind_speed_10m',
  'wind_direction_10m',
  'weather_code',
];

const MODEL_HOURLY = [
  'cloud_cover',
  'cloud_cover_low',
  'cloud_cover_mid',
  'cloud_cover_high',
  'direct_normal_irradiance',
  'sunshine_duration',
  'precipitation',
];

export async function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function fetchBaseForecast(lat: number, lon: number): Promise<BaseForecast> {
  const raw = await fetchJson<BaseForecast>(
    `${FORECAST_URL}?latitude=${lat}&longitude=${lon}&hourly=${BASE_HOURLY.join(',')}` +
      `&daily=sunrise,sunset&timezone=auto&forecast_days=2`,
    10_000
  );
  if (!Array.isArray(raw?.hourly?.time)) throw new Error('Open-Meteo: unexpected payload');
  return raw;
}

export async function fetchModelForecasts(
  lat: number,
  lon: number,
  models: string[]
): Promise<ModelForecasts> {
  const raw = await fetchJson<ModelForecasts>(
    `${FORECAST_URL}?latitude=${lat}&longitude=${lon}&models=${models.join(',')}` +
      `&hourly=${MODEL_HOURLY.join(',')}&timezone=auto&forecast_days=2`,
    6_000
  );
  if (!Array.isArray(raw?.hourly?.time)) throw new Error('Open-Meteo models: unexpected payload');
  return raw;
}
