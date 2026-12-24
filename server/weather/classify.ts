import type { SkyCondition, SolarWeatherState } from '../../shared/types.js';

export interface HourConditions {
  isDay: boolean;
  /** Expected share of the hour with the sun out, 0..1. */
  sun: number;
  cloudCover: number;
  cloudLow: number;
  cloudHigh: number;
  rainMm: number;
  rainProb: number;
  weatherCode: number;
  temp: number;
  feelsLike: number;
  wind: number;
  windDirDeg?: number;
}

/** Under this share of sunshine, an hour is not worth a walk in the sun. */
const MIN_SUN = 0.25;
const SUNNY = 0.65;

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

function clampPct(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v)));
}

function describeSunnySky(input: HourConditions, sun: number): { label: string; icon: string } {
  if (sun < SUNNY) return { label: 'Éclaircies', icon: '⛅' };
  if (input.cloudHigh >= 60 && input.cloudLow < 30) return { label: 'Soleil voilé', icon: '🌤️' };
  if (input.cloudCover <= 25) return { label: 'Ciel dégagé', icon: '☀️' };
  return { label: 'Peu nuageux', icon: '🌤️' };
}

/**
 * Turns the fused forecast of an hour into what the app shows and routes on. Label and icon follow
 * the same sun value as the score, so a slot can never read "Couvert" while being offered as sunny.
 */
export function classifyHourWeather(input: HourConditions): SolarWeatherState {
  const cloudCover = clampPct(input.cloudCover);
  const rainMm = Math.max(0, Math.round(input.rainMm * 10) / 10);
  const rainProb = clampPct(input.rainProb);
  const sun = Math.round(Math.max(0, Math.min(1, input.sun)) * 100) / 100;
  const common = {
    cloudCover,
    rainMm,
    rainProb,
    temp: Math.round(input.temp * 10) / 10,
    feelsLike: Math.round(input.feelsLike * 10) / 10,
    wind: Math.round(input.wind),
    windDirDeg:
      input.windDirDeg !== undefined && Number.isFinite(input.windDirDeg)
        ? ((Math.round(input.windDirDeg) % 360) + 360) % 360
        : undefined,
  };
  const wmo = describeWmo(input.weatherCode);

  if (!input.isDay) {
    return {
      ...common,
      skyCondition: 'night',
      hasDirectSun: false,
      sunshineFactor: 0,
      weatherLabel: wmo.label,
      weatherIcon: '🌙',
      summaryText: 'Soleil couché — nuit',
    };
  }

  const isWet = rainMm >= 0.2 || rainProb >= 55;

  if (sun >= MIN_SUN) {
    const sky = describeSunnySky(input, sun);
    // Rain announced in an hour that still gets sun is a passing shower, not a lost hour
    const skyCondition: SkyCondition = sun >= SUNNY && !isWet ? 'sunny' : 'partly-cloudy';
    const summaryText = isWet
      ? 'Averses et éclaircies — soleil entre deux gouttes'
      : skyCondition === 'partly-cloudy'
        ? 'Éclaircies — soleil intermittent'
        : cloudCover <= 15
          ? 'Ciel dégagé — plein soleil'
          : sky.label === 'Soleil voilé'
            ? 'Voile de nuages hauts — soleil bien présent'
            : 'Belles éclaircies — soleil franc';
    return {
      ...common,
      skyCondition,
      hasDirectSun: true,
      sunshineFactor: sun,
      weatherLabel: isWet ? 'Averses et éclaircies' : sky.label,
      weatherIcon: isWet ? '🌦️' : sky.icon,
      summaryText,
    };
  }

  if (isWet) {
    const hasRainCode = input.weatherCode >= 51;
    const label = hasRainCode ? wmo.label : rainMm >= 0.2 ? 'Pluie' : 'Risque de pluie';
    const detail =
      rainMm >= 0.2 ? `${label} (${String(rainMm).replace('.', ',')} mm)` : `${label} (${rainProb}%)`;
    return {
      ...common,
      skyCondition: 'rain',
      hasDirectSun: false,
      sunshineFactor: 0,
      weatherLabel: label,
      weatherIcon: hasRainCode ? wmo.icon : '🌧️',
      summaryText: `${detail} — pas de soleil direct`,
    };
  }

  const isFog = input.weatherCode === 45 || input.weatherCode === 48;
  return {
    ...common,
    skyCondition: 'overcast',
    hasDirectSun: false,
    sunshineFactor: 0,
    weatherLabel: isFog ? wmo.label : 'Couvert',
    weatherIcon: isFog ? wmo.icon : '☁️',
    summaryText: `${isFog ? wmo.label : `Ciel couvert (${cloudCover}% nuages)`} — pas de soleil direct`,
  };
}
