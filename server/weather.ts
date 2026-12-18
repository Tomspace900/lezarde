import type {
  BestWindow,
  LeastBadSlot,
  PossibleWindow,
  SkyCondition,
  SolarWeatherState,
  WeatherDay,
  WeatherDayVerdict,
  WeatherHourSlot,
  WeatherResponse,
} from '../shared/types.js';
import {
  fallbackTimeZoneFromLon,
  getDateHourInTimeZone,
  getSunPosition,
  parseLocalDateTime,
} from './sun.js';

interface OpenMeteoPayload {
  timezone?: string;
  timezone_abbreviation?: string;
  utc_offset_seconds?: number;
  hourly: {
    time: string[];
    temperature_2m: number[];
    apparent_temperature: number[];
    cloud_cover: number[];
    direct_radiation: number[];
    sunshine_duration: number[];
    precipitation_probability: number[];
    precipitation: number[];
    wind_speed_10m: number[];
    wind_direction_10m?: number[];
    weather_code: number[];
  };
  daily?: {
    sunrise?: string[];
    sunset?: string[];
  };
}

export interface RawWeatherHourInput {
  isDay: boolean;
  cloudCover: number;
  directRadiation: number;
  sunshineMin: number;
  rainMm: number;
  rainProb: number;
  weatherCode: number;
  temp: number;
  feelsLike: number;
  wind: number;
  windDirDeg?: number;
}

interface CacheEntry {
  fetchedAt: number;
  data: WeatherResponse;
  rawHourly: Map<string, RawWeatherHourInput>;
}

const WEATHER_CACHE_MAX = 32;
const CACHE_TTL_MS = 15 * 60 * 1000;
const weatherCache = new Map<string, CacheEntry>();
const pendingWeatherFetches = new Map<string, Promise<CacheEntry>>();

function weatherCellKey(lat: number, lon: number): string {
  // Quantize to ~5 km forecast grid cells so minor pin moves reuse the cached Open-Meteo response
  const qLat = (Math.round(lat * 20) / 20).toFixed(2);
  const qLon = (Math.round(lon * 20) / 20).toFixed(2);
  return `${qLat},${qLon}`;
}

const WMO_LABELS: Record<number, { label: string; icon: string }> = {
  0: { label: 'Ciel dégagé', icon: '☀️' },
  1: { label: 'Peu nuageux', icon: '🌤️' },
  2: { label: 'Éclaircies', icon: '⛅' },
  3: { label: 'Couvert', icon: '☁️' },
  45: { label: 'Brouillard', icon: '🌫️' },
  48: { label: 'Brouillard givrant', icon: '🌫️' },
  51: { label: 'Bruine légère', icon: '🌦️' },
  53: { label: 'Bruine', icon: '🌦️' },
  55: { label: 'Bruine dense', icon: '🌧️' },
  61: { label: 'Pluie faible', icon: '🌧️' },
  63: { label: 'Pluie modérée', icon: '🌧️' },
  65: { label: 'Forte pluie', icon: '🌧️' },
  80: { label: 'Averses légères', icon: '🌦️' },
  81: { label: 'Averses', icon: '🌧️' },
  82: { label: 'Fortes averses', icon: '⛈️' },
  95: { label: 'Orage', icon: '⛈️' },
};

function describeWmo(code: number): { label: string; icon: string } {
  return WMO_LABELS[code] ?? (code >= 50 ? { label: 'Pluie', icon: '🌧️' } : { label: 'Variable', icon: '⛅' });
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function fmtTempFr(temp: number): string {
  return String(temp).replace('.', ',');
}

function hasDirectSunCondition(slot: WeatherHourSlot): boolean {
  return slot.skyCondition === 'sunny' || slot.skyCondition === 'partly-cloudy';
}

function computeBestWindow(daytimeHours: WeatherHourSlot[]): {
  bestSlot: WeatherHourSlot | null;
  bestWindow: BestWindow | null;
} {
  const sunnyCandidates = daytimeHours.filter(
    (x) => hasDirectSunCondition(x) && x.walkScore >= 30
  );
  const bestSlot = sunnyCandidates.reduce<WeatherHourSlot | null>((best, cur) => {
    if (!best) return cur;
    if (cur.walkScore !== best.walkScore) return cur.walkScore > best.walkScore ? cur : best;
    if (cur.sunshineFactor !== best.sunshineFactor) {
      return cur.sunshineFactor > best.sunshineFactor ? cur : best;
    }
    return Math.abs(cur.hour - 14) < Math.abs(best.hour - 14) ? cur : best;
  }, null);

  if (!bestSlot) {
    return { bestSlot: null, bestWindow: null };
  }

  const bi = daytimeHours.findIndex((x) => x.hour === bestSlot.hour);
  const prev = bi > 0 && daytimeHours[bi - 1].hour === bestSlot.hour - 1 ? daytimeHours[bi - 1] : null;
  const next =
    bi >= 0 && bi + 1 < daytimeHours.length && daytimeHours[bi + 1].hour === bestSlot.hour + 1
      ? daytimeHours[bi + 1]
      : null;

  const isEligibleNeighbor = (slot: WeatherHourSlot | null): slot is WeatherHourSlot =>
    slot !== null &&
    hasDirectSunCondition(slot) &&
    slot.isDay &&
    slot.walkScore >= 30 &&
    slot.walkScore >= bestSlot.walkScore * 0.72;

  const prevOk = isEligibleNeighbor(prev);
  const nextOk = isEligibleNeighbor(next);

  let startSlot = bestSlot;
  let endHour = bestSlot.hour + 1;
  if (prevOk && nextOk) {
    if (prev.walkScore > next.walkScore) {
      startSlot = prev;
      endHour = bestSlot.hour + 1;
    } else {
      startSlot = bestSlot;
      endHour = next.hour + 1;
    }
  } else if (nextOk) {
    startSlot = bestSlot;
    endHour = next.hour + 1;
  } else if (prevOk) {
    startSlot = prev;
    endHour = bestSlot.hour + 1;
  }

  return {
    bestSlot,
    bestWindow: {
      startHour: startSlot.hour,
      endHour,
      time: startSlot.time,
      score: bestSlot.walkScore,
      temp: bestSlot.temp,
      weatherLabel: bestSlot.weatherLabel,
      weatherIcon: bestSlot.weatherIcon,
      cloudCover: bestSlot.cloudCover,
    },
  };
}

function computePossibleWindow(
  daytimeHours: WeatherHourSlot[],
  bestWindow: BestWindow
): PossibleWindow | null {
  const walkable = daytimeHours.filter((x) => x.tier === 'recommended' || x.tier === 'possible');
  if (walkable.length === 0) return null;

  interface Run {
    startHour: number;
    endHour: number;
    scoreSum: number;
    includesBest: boolean;
  }

  const runs: Run[] = [];
  let curStart = walkable[0].hour;
  let curPrevHour = walkable[0].hour;
  let curScoreSum = walkable[0].walkScore;

  const pushRun = (startHour: number, lastHour: number, scoreSum: number) => {
    const endHour = lastHour + 1;
    runs.push({
      startHour,
      endHour,
      scoreSum,
      includesBest: startHour <= bestWindow.startHour && endHour >= bestWindow.endHour,
    });
  };

  for (let i = 1; i < walkable.length; i++) {
    const slot = walkable[i];
    if (slot.hour === curPrevHour + 1) {
      curPrevHour = slot.hour;
      curScoreSum += slot.walkScore;
    } else {
      pushRun(curStart, curPrevHour, curScoreSum);
      curStart = slot.hour;
      curPrevHour = slot.hour;
      curScoreSum = slot.walkScore;
    }
  }
  pushRun(curStart, curPrevHour, curScoreSum);

  runs.sort((a, b) => {
    const lenDiff = b.endHour - b.startHour - (a.endHour - a.startHour);
    if (lenDiff !== 0) return lenDiff;
    if (a.includesBest !== b.includesBest) return a.includesBest ? -1 : 1;
    return b.scoreSum - a.scoreSum;
  });

  const widest = runs[0];
  const bestDuration = bestWindow.endHour - bestWindow.startHour;
  if (widest.endHour - widest.startHour <= bestDuration) {
    return null;
  }
  return {
    startHour: widest.startHour,
    endHour: widest.endHour,
  };
}

function describeLeastBadSlot(
  slot: WeatherHourSlot,
  dayStatus: 'rain' | 'overcast'
): { reason: string; sublineDetail: string } {
  const tempRounded = Math.round(slot.temp);

  if (slot.rainMm === 0 && slot.rainProb < 40 && slot.skyCondition !== 'rain') {
    if (dayStatus === 'rain') {
      return {
        reason: `Accalmie sèche (${tempRounded}°C)`,
        sublineDetail: `accalmie sèche, ${tempRounded}°C`,
      };
    }
    if (slot.cloudCover < 85) {
      return {
        reason: `Éclaircie timide (${tempRounded}°C)`,
        sublineDetail: `moins couvert, ${tempRounded}°C`,
      };
    }
    return {
      reason: `Créneau sec mais couvert (${tempRounded}°C)`,
      sublineDetail: `sec mais couvert, ${tempRounded}°C`,
    };
  }

  if (slot.rainMm === 0) {
    return {
      reason: `Accalmie relative (${tempRounded}°C)`,
      sublineDetail: `accalmie relative, ${tempRounded}°C`,
    };
  }

  const rainStr = fmtTempFr(slot.rainMm);
  if (slot.rainMm <= 0.5) {
    return {
      reason: `Pluie la plus faible (${rainStr} mm · ${tempRounded}°C)`,
      sublineDetail: `pluie faible, ${tempRounded}°C`,
    };
  }

  return {
    reason: `Pluie la moins forte (${rainStr} mm · ${tempRounded}°C)`,
    sublineDetail: `${rainStr} mm, ${tempRounded}°C`,
  };
}

function computeLeastBadSlot(
  daytimeHours: WeatherHourSlot[],
  dayStatus: 'rain' | 'overcast'
): { slot: WeatherHourSlot; leastBad: LeastBadSlot; sublineDetail: string } | null {
  const coreHours = daytimeHours.filter((x) => x.hour >= 9 && x.hour <= 17);
  const daylightCore = coreHours.filter((x) => x.isDay);
  const pool = daylightCore.length > 0 ? daylightCore : coreHours.length > 0 ? coreHours : daytimeHours;
  if (pool.length === 0) return null;

  const picked = [...pool].sort(
    (a, b) =>
      a.rainMm - b.rainMm ||
      a.rainProb - b.rainProb ||
      a.cloudCover - b.cloudCover ||
      b.temp - a.temp ||
      Math.abs(a.hour - 13) - Math.abs(b.hour - 13)
  )[0];

  const { reason, sublineDetail } = describeLeastBadSlot(picked, dayStatus);
  return {
    slot: picked,
    sublineDetail,
    leastBad: {
      hour: picked.hour,
      time: picked.time,
      label: picked.label,
      temp: picked.temp,
      rainMm: picked.rainMm,
      rainProb: picked.rainProb,
      weatherLabel: picked.weatherLabel,
      weatherIcon: picked.weatherIcon,
      reason,
    },
  };
}

export function classifyHourWeather(input: RawWeatherHourInput): SolarWeatherState {
  const cloudCover = clamp(Math.round(input.cloudCover), 0, 100);
  const directRadiation = Math.max(0, input.directRadiation);
  const sunshineMin = Math.max(0, input.sunshineMin);
  const rainMm = Math.max(0, Math.round(input.rainMm * 10) / 10);
  const rainProb = clamp(Math.round(input.rainProb), 0, 100);
  const temp = Math.round(input.temp * 10) / 10;
  const feelsLike = Math.round(input.feelsLike * 10) / 10;
  const wind = Math.round(input.wind);
  const windDirDeg =
    input.windDirDeg !== undefined && Number.isFinite(input.windDirDeg)
      ? ((Math.round(input.windDirDeg) % 360) + 360) % 360
      : undefined;
  const wmo = describeWmo(input.weatherCode);

  if (!input.isDay) {
    return {
      skyCondition: 'night',
      hasDirectSun: false,
      sunshineFactor: 0,
      cloudCover,
      rainMm,
      rainProb,
      weatherLabel: wmo.label,
      weatherIcon: '🌙',
      temp,
      feelsLike,
      wind,
      windDirDeg,
      summaryText: 'Soleil couché — nuit',
    };
  }

  if (rainMm >= 0.2 || rainProb >= 55 || input.weatherCode >= 51) {
    const icon = input.weatherCode >= 51 ? wmo.icon : '🌧️';
    const label = input.weatherCode >= 51 ? wmo.label : rainMm >= 0.2 ? 'Pluie' : 'Risque de pluie';
    const summaryText =
      input.weatherCode >= 51
        ? `${wmo.label} — pas de soleil direct`
        : rainMm >= 0.2
          ? `Pluie (${String(rainMm).replace('.', ',')} mm) — pas de soleil direct`
          : `Risque de pluie (${rainProb}%) — pas de soleil direct`;
    return {
      skyCondition: 'rain',
      hasDirectSun: false,
      sunshineFactor: 0,
      cloudCover,
      rainMm,
      rainProb,
      weatherLabel: label,
      weatherIcon: icon,
      temp,
      feelsLike,
      wind,
      windDirDeg,
      summaryText,
    };
  }

  if ((cloudCover >= 85 && directRadiation < 70 && sunshineMin < 12) || cloudCover >= 92) {
    return {
      skyCondition: 'overcast',
      hasDirectSun: false,
      sunshineFactor: 0,
      cloudCover,
      rainMm,
      rainProb,
      weatherLabel: wmo.label,
      weatherIcon: input.weatherCode === 45 || input.weatherCode === 48 ? wmo.icon : '☁️',
      temp,
      feelsLike,
      wind,
      windDirDeg,
      summaryText: `Ciel couvert (${cloudCover}% nuages) — pas de soleil direct`,
    };
  }

  const rawFactor = clamp(
    0.45 * (1 - cloudCover / 100) + 0.35 * Math.min(1, sunshineMin / 55) + 0.2 * Math.min(1, directRadiation / 220),
    0,
    1
  );

  if (rawFactor < 0.22) {
    return {
      skyCondition: 'overcast',
      hasDirectSun: false,
      sunshineFactor: 0,
      cloudCover,
      rainMm,
      rainProb,
      weatherLabel: wmo.label,
      weatherIcon: '☁️',
      temp,
      feelsLike,
      wind,
      windDirDeg,
      summaryText: `Ciel couvert (${cloudCover}% nuages) — pas de soleil direct`,
    };
  }

  const sunshineFactor = Math.round(rawFactor * 100) / 100;
  const skyCondition: SkyCondition = sunshineFactor < 0.65 ? 'partly-cloudy' : 'sunny';
  const summaryText =
    skyCondition === 'partly-cloudy'
      ? 'Éclaircies — soleil intermittent'
      : cloudCover <= 15
        ? 'Ciel dégagé — plein soleil'
        : 'Belles éclaircies — soleil franc';

  return {
    skyCondition,
    hasDirectSun: true,
    sunshineFactor,
    cloudCover,
    rainMm,
    rainProb,
    weatherLabel: wmo.label,
    weatherIcon: wmo.icon,
    temp,
    feelsLike,
    wind,
    windDirDeg,
    summaryText,
  };
}

async function fetchWeatherEntry(lat: number, lon: number): Promise<CacheEntry> {
  const key = weatherCellKey(lat, lon);
  const now = Date.now();
  const existing = weatherCache.get(key);
  if (existing && now - existing.fetchedAt < CACHE_TTL_MS) {
    weatherCache.delete(key);
    weatherCache.set(key, existing);
    return existing;
  }

  const inflight = pendingWeatherFetches.get(key);
  if (inflight) return inflight;

  const task = (async (): Promise<CacheEntry> => {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&hourly=temperature_2m,apparent_temperature,cloud_cover,direct_radiation,sunshine_duration,precipitation_probability,precipitation,wind_speed_10m,wind_direction_10m,weather_code` +
      `&daily=sunrise,sunset&timezone=auto&forecast_days=2`;

    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    const raw = (await res.json()) as OpenMeteoPayload;
    const timeZone = raw.timezone || fallbackTimeZoneFromLon(lon);

  const h = raw.hourly;
  const days = new Map<string, WeatherHourSlot[]>();
  const rawHourly = new Map<string, RawWeatherHourInput>();

  for (let i = 0; i < h.time.length; i++) {
    const timeStr = h.time[i];
    const [dateStr, hhmm] = timeStr.split('T');
    const hour = Number(hhmm.slice(0, 2));
    const slotDate = parseLocalDateTime(`${dateStr}T${hhmm.slice(0, 2)}:30`, timeZone);
    const sun = getSunPosition(slotDate, lat, lon);

    const cloud = h.cloud_cover[i] ?? 50;
    const directRad = h.direct_radiation[i] ?? 0;
    const sunshineMin = Math.round((h.sunshine_duration[i] ?? 0) / 60);
    const temp = Math.round((h.temperature_2m[i] ?? 15) * 10) / 10;
    const feelsLike = Math.round((h.apparent_temperature[i] ?? temp) * 10) / 10;
    const rainProb = h.precipitation_probability[i] ?? 0;
    const rainMm = h.precipitation[i] ?? 0;
    const wind = Math.round(h.wind_speed_10m[i] ?? 0);
    const rawWindDir = h.wind_direction_10m?.[i];
    const windDirDeg =
      rawWindDir !== undefined && Number.isFinite(rawWindDir)
        ? ((Math.round(rawWindDir) % 360) + 360) % 360
        : undefined;
    const weatherCode = h.weather_code[i] ?? 0;

    const rawInput: RawWeatherHourInput = {
      isDay: sun.isDay,
      cloudCover: cloud,
      directRadiation: directRad,
      sunshineMin,
      rainMm,
      rainProb,
      weatherCode,
      temp,
      feelsLike,
      wind,
      windDirDeg,
    };
    rawHourly.set(timeStr, rawInput);

    const classified = classifyHourWeather(rawInput);

    let walkScore = 0;
    if (classified.hasDirectSun && sun.altitudeDeg >= 3) {
      const sunAltFactor = Math.min(1, sun.altitudeDeg / 22);
      const solarComponent = (0.82 * classified.sunshineFactor + 0.18 * sunAltFactor) * 100;
      const rainPenalty = rainProb * 0.45;
      const windPenalty = Math.max(0, (wind - 22) * 1.2);
      const coldPenalty = feelsLike < 4 ? (4 - feelsLike) * 2.5 : 0;
      walkScore = Math.round(clamp(solarComponent - rainPenalty - windPenalty - coldPenalty, 0, 100));
    }

    const slot: WeatherHourSlot = {
      time: timeStr,
      date: dateStr,
      hour,
      label: `${String(hour).padStart(2, '0')}h`,
      temp,
      feelsLike,
      cloudCover: classified.cloudCover,
      directRadiation: Math.round(directRad),
      sunshineMin,
      rainProb: classified.rainProb,
      rainMm: classified.rainMm,
      wind,
      windDirDeg,
      weatherLabel: classified.weatherLabel,
      weatherIcon: classified.weatherIcon,
      sunAltitudeDeg: Math.round(sun.altitudeDeg * 10) / 10,
      sunAzimuthDeg: Math.round(sun.azimuthDeg),
      isDay: sun.isDay,
      skyCondition: classified.skyCondition,
      sunshineFactor: classified.sunshineFactor,
      walkScore,
      tier: 'unfavorable',
    };

    const arr = days.get(dateStr) ?? [];
    arr.push(slot);
    days.set(dateStr, arr);
  }

  const dayList: WeatherDay[] = [...days.entries()].map(([date, hours], idx) => {
    const dayWord = idx === 0 ? "aujourd'hui" : 'demain';
    const sunriseIso = raw.daily?.sunrise?.[idx] ?? null;
    const sunsetIso = raw.daily?.sunset?.[idx] ?? null;
    const parsedSunriseHour = sunriseIso ? Number(sunriseIso.split('T')[1]?.slice(0, 2)) : NaN;
    const parsedSunsetHour = sunsetIso ? Number(sunsetIso.split('T')[1]?.slice(0, 2)) : NaN;
    const minHour = Number.isFinite(parsedSunriseHour) ? clamp(Math.min(8, parsedSunriseHour), 5, 10) : 8;
    const maxHour = Number.isFinite(parsedSunsetHour) ? clamp(Math.max(19, parsedSunsetHour + 1), 17, 23) : 20;
    const daytimeHours = hours.filter(
      (x) => x.hour >= 5 && x.hour <= 23 && (x.isDay || (x.hour >= minHour && x.hour <= maxHour))
    );

    const { bestSlot, bestWindow } = computeBestWindow(daytimeHours);

    const activeDaySlots = daytimeHours.filter((x) => x.isDay);
    const sampleSlots = activeDaySlots.length > 0 ? activeDaySlots : daytimeHours;
    const rainHours = sampleSlots.filter((x) => x.skyCondition === 'rain').length;
    const nonSunnyStatus: 'rain' | 'overcast' =
      rainHours >= sampleSlots.length * 0.5 ? 'rain' : 'overcast';

    let possibleWindow: PossibleWindow | null = null;
    let leastBadSlot: LeastBadSlot | null = null;
    let leastBadSublineDetail: string | null = null;

    if (bestWindow) {
      for (const slot of daytimeHours) {
        if (slot.hour >= bestWindow.startHour && slot.hour < bestWindow.endHour) {
          slot.tier = 'recommended';
        } else if (hasDirectSunCondition(slot) && slot.walkScore >= 25) {
          slot.tier = 'possible';
        } else {
          slot.tier = 'unfavorable';
        }
      }
      possibleWindow = computePossibleWindow(daytimeHours, bestWindow);
    } else {
      for (const slot of daytimeHours) {
        slot.tier = 'unfavorable';
      }
      const leastBadResult = computeLeastBadSlot(daytimeHours, nonSunnyStatus);
      if (leastBadResult) {
        leastBadResult.slot.tier = 'least-bad';
        leastBadSlot = leastBadResult.leastBad;
        leastBadSublineDetail = leastBadResult.sublineDetail;
      }
    }

    let verdict: WeatherDayVerdict;
    if (bestWindow && bestSlot) {
      const status = bestSlot.skyCondition === 'sunny' ? 'sunny' : 'mixed';
      const tempStr = fmtTempFr(bestWindow.temp);
      const headline = possibleWindow
        ? `Meilleur moment : ${bestWindow.startHour}h – ${bestWindow.endHour}h · ${tempStr}°C`
        : status === 'sunny'
          ? `Un rayon perce entre ${bestWindow.startHour}h et ${bestWindow.endHour}h · ${tempStr}°C`
          : `Quelques éclaircies entre ${bestWindow.startHour}h et ${bestWindow.endHour}h · ${tempStr}°C`;
      const subline = possibleWindow
        ? `Balade au soleil possible de ${possibleWindow.startHour}h à ${possibleWindow.endHour}h`
        : bestWindow.weatherLabel;
      verdict = {
        status,
        canWalkInSun: true,
        headline,
        subline,
      };
    } else if (nonSunnyStatus === 'rain') {
      verdict = {
        status: 'rain',
        canWalkInSun: false,
        headline: `Pluie prévue ${dayWord} — pas de sortie au soleil`,
        subline:
          leastBadSlot && leastBadSublineDetail
            ? `Le moins pire : ${leastBadSlot.hour}h (${leastBadSublineDetail})`
            : 'Parcours agréables proposés sans recherche de soleil',
      };
    } else {
      verdict = {
        status: 'overcast',
        canWalkInSun: false,
        headline: `Ciel couvert ${dayWord} — pas de soleil direct`,
        subline:
          leastBadSlot && leastBadSublineDetail
            ? `Le moins pire : ${leastBadSlot.hour}h (${leastBadSublineDetail})`
            : 'Parcours agréables proposés sans recherche de soleil',
      };
    }

    return {
      date,
      label: idx === 0 ? "Aujourd'hui" : 'Demain',
      sunrise: raw.daily?.sunrise?.[idx] ?? null,
      sunset: raw.daily?.sunset?.[idx] ?? null,
      hours: daytimeHours,
      bestWindow,
      possibleWindow,
      leastBadSlot,
      verdict,
    };
  });

    const result: WeatherResponse = {
      fetchedAt: new Date().toISOString(),
      timezone: timeZone,
      timezoneAbbreviation: raw.timezone_abbreviation,
      utcOffsetSeconds: raw.utc_offset_seconds,
      days: dayList,
    };
    const entry: CacheEntry = { fetchedAt: Date.now(), data: result, rawHourly };
    if (weatherCache.has(key)) {
      weatherCache.delete(key);
    } else if (weatherCache.size >= WEATHER_CACHE_MAX) {
      const oldest = weatherCache.keys().next().value;
      if (oldest !== undefined) weatherCache.delete(oldest);
    }
    weatherCache.set(key, entry);
    return entry;
  })();

  pendingWeatherFetches.set(key, task);
  try {
    return await task;
  } finally {
    pendingWeatherFetches.delete(key);
  }
}

export async function getLocalWeather(lat: number, lon: number): Promise<WeatherResponse> {
  const entry = await fetchWeatherEntry(lat, lon);
  return entry.data;
}

export async function getWeatherAndTimezoneForTime(
  lat: number,
  lon: number,
  timeStr: string,
  hintTimeZone?: string
): Promise<{ weather: SolarWeatherState; timezone: string; date: Date }> {
  let timeZone = hintTimeZone || fallbackTimeZoneFromLon(lon);
  let entry: CacheEntry | null = null;

  try {
    entry = await fetchWeatherEntry(lat, lon);
    if (entry.data.timezone) {
      timeZone = entry.data.timezone;
    }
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

  if (entry) {
    const { dateStr, hour } = getDateHourInTimeZone(date, timeZone);
    const lookupKey = `${dateStr}T${String(hour).padStart(2, '0')}:00`;
    const rawSlot = entry.rawHourly.get(lookupKey);
    if (rawSlot) {
      // Re-classify with the exact minute's sun.isDay (accurate around sunrise/sunset)
      return {
        weather: classifyHourWeather({
          ...rawSlot,
          isDay: sun.isDay,
        }),
        timezone: timeZone,
        date,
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
