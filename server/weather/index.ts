import { waitUntil } from '@vercel/functions';
import type {
  SolarWeatherState,
  WeatherHourSlot,
  WeatherObservation,
  WeatherResponse,
  WeatherSource,
} from '../../shared/types.js';
import {
  fallbackTimeZoneFromLon,
  getDateHourInTimeZone,
  getSunPosition,
  parseLocalDateTime,
} from '../sun.js';
import { cachedWeather } from './cache.js';
import { classifyHourWeather, type HourConditions } from './classify.js';
import { clearSkyOverHour } from './clearSky.js';
import { buildWeatherDay } from './day.js';
import { confidenceFor, fuseHour, type FusedHour, type ModelHour } from './fusion.js';
import type { MetarSky } from './metarSky.js';
import { applyNowcast } from './nowcast.js';
import { fetchMetars, selectReports, type RawMetar, type StationReport } from './providers/metar.js';
import {
  fetchBaseForecast,
  fetchModelForecasts,
  type BaseForecast,
  type ModelForecasts,
} from './providers/openMeteo.js';
import {
  fetchSatelliteRadiation,
  latestSatelliteRatio,
  type SatelliteRadiation,
} from './providers/satellite.js';
import { modelsForLocation, type WeightedModel } from './regions.js';

const FORECAST_TTL_S = 15 * 60;
/** Without the multi-model call we run on a single model: try again soon. */
const DEGRADED_FORECAST_TTL_S = 3 * 60;
const METAR_TTL_S = 8 * 60;
const SATELLITE_TTL_S = 15 * 60;
const FAILED_OBSERVATION_TTL_S = 2 * 60;
const OBSERVATION_GRACE_MS = 150;
const NOWCAST_VISIBLE_CHANGE = 0.03;

/** Everything downloaded for a location. */
export interface WeatherInputs {
  base: BaseForecast;
  models: ModelForecasts | null;
  metars: RawMetar[];
  satellite: SatelliteRadiation | null;
  observationsPending: boolean;
}

interface HourForecast {
  time: string;
  startMs: number;
  altitudeDeg: number;
  azimuthDeg: number;
  directRadiation: number;
  sunMin: number;
  fused: FusedHour;
  nowcastAdjusted: boolean;
  conditions: HourConditions;
}

interface LocalForecast {
  timeZone: string;
  hours: HourForecast[];
  reports: StationReport[];
  hasSatellite: boolean;
}

/** Minor pin moves share one ~5 km cell, and the whole cell is fetched at its centre. */
function weatherCell(lat: number, lon: number): { lat: number; lon: number; key: string } {
  const cellLat = Math.round(lat * 20) / 20;
  const cellLon = Math.round(lon * 20) / 20;
  return { lat: cellLat, lon: cellLon, key: `${cellLat.toFixed(2)},${cellLon.toFixed(2)}` };
}

async function optional<T>(label: string, task: Promise<T>): Promise<T | null> {
  try {
    return await task;
  } catch (err) {
    console.warn(`[Weather] ${label} unavailable:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * The forecast is always awaited. Observation services can take seconds, so by default they only get
 * a short grace period once the forecast is there: the caller then gets `observationsPending` and asks
 * again with `waitForObservations`, which joins the downloads already running.
 */
async function loadInputs(
  lat: number,
  lon: number,
  waitForObservations: boolean
): Promise<WeatherInputs> {
  const cell = weatherCell(lat, lon);
  let metars: RawMetar[] | null = null;
  let satellite: SatelliteRadiation | null = null;
  let observationsPending = true;
  const observations = Promise.all([
    cachedWeather(
      `metar/${cell.key}`,
      (value: RawMetar[] | null) => (value ? METAR_TTL_S : FAILED_OBSERVATION_TTL_S),
      () => optional('METAR', fetchMetars(cell.lat, cell.lon))
    ).then((value) => {
      metars = value;
    }),
    cachedWeather(
      `satellite/${cell.key}`,
      (value: SatelliteRadiation | null) => (value ? SATELLITE_TTL_S : FAILED_OBSERVATION_TTL_S),
      () => optional('Satellite', fetchSatelliteRadiation(cell.lat, cell.lon))
    ).then((value) => {
      satellite = value;
    }),
  ]).then(() => {
    observationsPending = false;
  });
  // Lets the downloads finish and reach the shared cache after a serverless response is sent
  if (process.env.VERCEL) waitUntil(observations);

  const forecast = await cachedWeather(
    `forecast/${cell.key}`,
    (value: Pick<WeatherInputs, 'base' | 'models'>) =>
      value.models ? FORECAST_TTL_S : DEGRADED_FORECAST_TTL_S,
    async () => {
      const modelIds = modelsForLocation(cell.lat, cell.lon).map((m) => m.id);
      const [base, models] = await Promise.all([
        fetchBaseForecast(cell.lat, cell.lon),
        optional('Multi-model forecast', fetchModelForecasts(cell.lat, cell.lon, modelIds)),
      ]);
      return { base, models };
    }
  );
  await (waitForObservations
    ? observations
    : Promise.race([
        observations,
        new Promise((resolve) => setTimeout(resolve, OBSERVATION_GRACE_MS)),
      ]));
  return { ...forecast, metars: metars ?? [], satellite, observationsPending };
}

function numberAt(values: (number | string | null)[] | undefined, i: number): number | null {
  const v = values?.[i];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Cloud cover is instantaneous: an hour is described by the mean of its two ends, as 0..1. */
function coverOverHour(values: (number | string | null)[] | undefined, i: number): number | null {
  const start = numberAt(values, i);
  const end = numberAt(values, i + 1);
  if (start === null && end === null) return null;
  return ((start ?? end ?? 0) + (end ?? start ?? 0)) / 200;
}

/**
 * Radiation, sunshine and precipitation are published for the hour *ending* at each timestamp, so
 * the slot 14h–15h reads index 15h. The last slot of the range (night) keeps its own index.
 */
function endOfHour(values: (number | string | null)[] | undefined, i: number): number | null {
  return numberAt(values, i + 1) ?? numberAt(values, i);
}

function modelHour(
  hourly: Record<string, (number | string | null)[] | undefined>,
  i: number,
  suffix = ''
): ModelHour {
  return {
    low: coverOverHour(hourly[`cloud_cover_low${suffix}`], i),
    mid: coverOverHour(hourly[`cloud_cover_mid${suffix}`], i),
    high: coverOverHour(hourly[`cloud_cover_high${suffix}`], i),
    total: coverOverHour(hourly[`cloud_cover${suffix}`], i),
    dni: numberAt(hourly[`direct_normal_irradiance${suffix}`], i + 1),
    precipMm: numberAt(hourly[`precipitation${suffix}`], i + 1),
  };
}

function buildForecast(
  inputs: WeatherInputs,
  lat: number,
  lon: number,
  nowMs: number
): LocalForecast {
  const { base, models } = inputs;
  const timeZone = base.timezone || fallbackTimeZoneFromLon(lon);
  const h = base.hourly;
  const lineup: WeightedModel[] = modelsForLocation(lat, lon);
  const modelIndex = new Map(models?.hourly.time.map((t, i) => [t, i]));

  const hours = h.time.map((time, i): HourForecast => {
    const startMs = parseLocalDateTime(time, timeZone).getTime();
    const sun = getSunPosition(new Date(startMs + 30 * 60_000), lat, lon);
    const clearSky = clearSkyOverHour(startMs, lat, lon);
    const baseHour = modelHour(h as unknown as Record<string, (number | null)[]>, i);

    const mi = modelIndex.get(time);
    const members =
      models && mi !== undefined
        ? lineup.map((m) => ({ hour: modelHour(models.hourly, mi, `_${m.id}`), weight: m.weight }))
        : [];
    const fused = fuseHour(members, clearSky) ??
      fuseHour([{ hour: baseHour, weight: 1 }], clearSky) ?? {
        sun: 0.5,
        spread: 1,
        aboveLow: 1,
        low: 0.5,
        mid: 0,
        high: 0,
        total: 0.5,
        precipMm: 0,
      };

    const temp = numberAt(h.temperature_2m, i) ?? 15;
    return {
      time,
      startMs,
      altitudeDeg: sun.altitudeDeg,
      azimuthDeg: sun.azimuthDeg,
      directRadiation: endOfHour(h.direct_radiation, i) ?? 0,
      sunMin: 0,
      fused,
      nowcastAdjusted: false,
      conditions: {
        isDay: sun.isDay,
        sun: fused.sun,
        cloudCover: fused.total * 100,
        cloudLow: fused.low * 100,
        cloudHigh: fused.high * 100,
        rainMm: fused.precipMm,
        rainProb: endOfHour(h.precipitation_probability, i) ?? 0,
        weatherCode: numberAt(h.weather_code, i) ?? 0,
        temp,
        feelsLike: numberAt(h.apparent_temperature, i) ?? temp,
        wind: numberAt(h.wind_speed_10m, i) ?? 0,
        windDirDeg: numberAt(h.wind_direction_10m, i) ?? undefined,
      },
    };
  });

  const reports = selectReports(inputs.metars, lat, lon, nowMs);
  const satellite = inputs.satellite
    ? latestSatelliteRatio(inputs.satellite, lat, lon, nowMs)
    : null;
  const corrected = applyNowcast(hours, { nowMs, stations: reports, satellite });
  hours.forEach((hour, i) => {
    hour.nowcastAdjusted =
      hour.conditions.isDay && Math.abs(corrected[i] - hour.fused.sun) >= NOWCAST_VISIBLE_CHANGE;
    hour.conditions.sun = corrected[i];
    hour.sunMin = hour.conditions.isDay ? Math.round(corrected[i] * 60) : 0;
  });

  return { timeZone, hours, reports, hasSatellite: satellite !== null };
}

function walkScoreFor(classified: SolarWeatherState, altitudeDeg: number): number {
  if (!classified.hasDirectSun || altitudeDeg < 3) return 0;
  const altitudeFactor = Math.min(1, altitudeDeg / 22);
  const solar = (0.82 * classified.sunshineFactor + 0.18 * altitudeFactor) * 100;
  // The sunnier the hour, the more its rain comes as short showers between sunny spells
  const rainPenalty = classified.rainProb * 0.45 * (1 - classified.sunshineFactor);
  const windPenalty = Math.max(0, (classified.wind - 22) * 1.2);
  const coldPenalty = classified.feelsLike < 4 ? (4 - classified.feelsLike) * 2.5 : 0;
  return Math.round(Math.max(0, Math.min(100, solar - rainPenalty - windPenalty - coldPenalty)));
}

function toSlot(hour: HourForecast): WeatherHourSlot {
  const classified = classifyHourWeather(hour.conditions);
  const [date, hhmm] = hour.time.split('T');
  const hourOfDay = Number(hhmm.slice(0, 2));
  return {
    time: hour.time,
    date,
    hour: hourOfDay,
    label: `${String(hourOfDay).padStart(2, '0')}h`,
    temp: classified.temp,
    feelsLike: classified.feelsLike,
    cloudCover: classified.cloudCover,
    cloudLow: Math.round(hour.fused.low * 100),
    cloudMid: Math.round(hour.fused.mid * 100),
    cloudHigh: Math.round(hour.fused.high * 100),
    directRadiation: Math.round(hour.directRadiation),
    sunshineMin: hour.sunMin,
    rainProb: classified.rainProb,
    rainMm: classified.rainMm,
    wind: classified.wind,
    windDirDeg: classified.windDirDeg,
    weatherLabel: classified.weatherLabel,
    weatherIcon: classified.weatherIcon,
    sunAltitudeDeg: Math.round(hour.altitudeDeg * 10) / 10,
    sunAzimuthDeg: Math.round(hour.azimuthDeg),
    isDay: hour.conditions.isDay,
    skyCondition: classified.skyCondition,
    sunshineFactor: classified.sunshineFactor,
    walkScore: walkScoreFor(classified, hour.altitudeDeg),
    tier: 'unfavorable',
    confidence: confidenceFor(hour.conditions.sun, hour.fused.spread),
    nowcastAdjusted: hour.nowcastAdjusted,
  };
}

const COVER_SUMMARY: Record<MetarSky['cover'], string> = {
  clear: 'pas de nuages bas',
  few: 'peu nuageux',
  scattered: 'nuages épars',
  broken: 'nuageux',
  overcast: 'couvert',
};

function describeObservation(report: StationReport | undefined): WeatherObservation | undefined {
  if (!report) return undefined;
  const sky = COVER_SUMMARY[report.sky.cover];
  return {
    stationId: report.stationId,
    distanceKm: Math.round(report.distanceKm),
    observedAt: new Date(report.observedAtMs).toISOString(),
    summary: report.sky.precipitating ? `${sky}, précipitations` : sky,
  };
}

function listSources(
  inputs: WeatherInputs,
  forecast: LocalForecast,
  lineup: WeightedModel[]
): WeatherSource[] {
  const sources: WeatherSource[] = [];
  const hourly = inputs.models?.hourly;
  for (const { id, label } of lineup) {
    if (hourly?.[`cloud_cover_low_${id}`]?.some((v) => v !== null)) {
      sources.push({ id, label, kind: 'model' });
    }
  }
  if (sources.length === 0) {
    sources.push({ id: 'best_match', label: 'Open-Meteo', kind: 'model' });
  }
  if (forecast.reports.length > 0) {
    sources.push({ id: 'metar', label: 'METAR (NOAA)', kind: 'observation' });
  }
  if (forecast.hasSatellite) {
    sources.push({ id: 'satellite', label: 'Satellite (EUMETSAT)', kind: 'observation' });
  }
  return sources;
}

/** Pure assembly of the API response, separated from downloads so it can be replayed at any time. */
export function buildWeatherResponse(
  inputs: WeatherInputs,
  lat: number,
  lon: number,
  nowMs: number
): WeatherResponse {
  const forecast = buildForecast(inputs, lat, lon, nowMs);
  const days = new Map<string, WeatherHourSlot[]>();
  for (const hour of forecast.hours) {
    const slot = toSlot(hour);
    const slots = days.get(slot.date);
    if (slots) slots.push(slot);
    else days.set(slot.date, [slot]);
  }

  const { base } = inputs;
  return {
    fetchedAt: new Date(nowMs).toISOString(),
    timezone: forecast.timeZone,
    timezoneAbbreviation: base.timezone_abbreviation,
    utcOffsetSeconds: base.utc_offset_seconds,
    days: [...days.entries()].map(([date, hours], idx) =>
      buildWeatherDay(
        date,
        hours,
        idx,
        base.daily?.sunrise?.[idx] ?? null,
        base.daily?.sunset?.[idx] ?? null
      )
    ),
    sources: listSources(inputs, forecast, modelsForLocation(lat, lon)),
    observation: describeObservation(forecast.reports[0]),
    observationsPending: inputs.observationsPending || undefined,
  };
}

export async function getLocalWeather(
  lat: number,
  lon: number,
  waitForObservations = false
): Promise<WeatherResponse> {
  const cell = weatherCell(lat, lon);
  return buildWeatherResponse(
    await loadInputs(lat, lon, waitForObservations),
    cell.lat,
    cell.lon,
    Date.now()
  );
}

export async function getWeatherAndTimezoneForTime(
  lat: number,
  lon: number,
  timeStr: string,
  hintTimeZone?: string
): Promise<{
  weather: SolarWeatherState;
  timezone: string;
  date: Date;
  /** True when live observations may still change this answer: do not cache it. */
  observationsPending?: boolean;
}> {
  let timeZone = hintTimeZone || fallbackTimeZoneFromLon(lon);
  let forecast: LocalForecast | null = null;
  let observationsPending = false;

  try {
    // Same cell and same assembly as /api/weather, so both always describe the same sky
    const cell = weatherCell(lat, lon);
    const inputs = await loadInputs(lat, lon, false);
    observationsPending = inputs.observationsPending;
    forecast = buildForecast(inputs, cell.lat, cell.lon, Date.now());
    timeZone = forecast.timeZone;
  } catch (err) {
    console.warn('[Weather] Open-Meteo unavailable, falling back to geometric sun:', err);
  }

  const date = parseLocalDateTime(timeStr, timeZone);
  if (!Number.isFinite(date.getTime())) {
    return {
      weather: {
        skyCondition: 'night',
        hasDirectSun: false,
        sunshineFactor: 0,
        cloudCover: 0,
        rainMm: 0,
        rainProb: 0,
        weatherLabel: 'Nuit',
        weatherIcon: '🌙',
        temp: 12,
        feelsLike: 12,
        wind: 0,
        windDirDeg: 0,
        summaryText: 'Date invalide',
      },
      timezone: timeZone,
      date,
    };
  }
  const sun = getSunPosition(date, lat, lon);

  if (forecast) {
    const { dateStr, hour } = getDateHourInTimeZone(date, timeZone);
    const lookupKey = `${dateStr}T${String(hour).padStart(2, '0')}:00`;
    const match = forecast.hours.find((h) => h.time === lookupKey);
    if (match) {
      // Re-classify with the exact minute's sun.isDay (accurate around sunrise/sunset)
      return {
        weather: classifyHourWeather({ ...match.conditions, isDay: sun.isDay }),
        timezone: timeZone,
        date,
        observationsPending,
      };
    }
  }

  // Fallback when Open-Meteo is unreachable or requested date is outside the 2-day forecast
  if (!sun.isDay) {
    return {
      weather: {
        skyCondition: 'night',
        hasDirectSun: false,
        sunshineFactor: 0,
        cloudCover: 0,
        rainMm: 0,
        rainProb: 0,
        weatherLabel: 'Nuit',
        weatherIcon: '🌙',
        temp: 12,
        feelsLike: 12,
        wind: 0,
        windDirDeg: 0,
        summaryText: 'Soleil couché — nuit',
      },
      timezone: timeZone,
      date,
    };
  }

  return {
    weather: {
      skyCondition: 'sunny',
      hasDirectSun: true,
      sunshineFactor: 1,
      cloudCover: 0,
      rainMm: 0,
      rainProb: 0,
      weatherLabel: 'Estimation solaire',
      weatherIcon: '☀️',
      temp: 15,
      feelsLike: 15,
      wind: 0,
      windDirDeg: 0,
      summaryText: 'Prévision météo indisponible — estimation solaire géométrique',
    },
    timezone: timeZone,
    date,
  };
}
