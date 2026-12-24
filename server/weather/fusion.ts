import type { WeatherConfidence } from '../../shared/types.js';
import type { ClearSkyHour } from './clearSky.js';

/** One model's view of one hour. Cloud fractions are 0..1; `null` means "not provided". */
export interface ModelHour {
  low: number | null;
  mid: number | null;
  high: number | null;
  total: number | null;
  /** Direct normal irradiance averaged over the hour (W/m²). */
  dni: number | null;
  precipMm: number | null;
}

export interface FusedHour {
  /** Expected share of the hour with the sun out, 0..1. */
  sun: number;
  /** Weighted standard deviation between models, before calibration. */
  spread: number;
  /** Share of sunlight getting through the mid and high layers alone. */
  aboveLow: number;
  low: number;
  mid: number;
  high: number;
  total: number;
  precipMm: number;
}

/** How much of the sun each fully covered layer hides. */
const BLOCK_LOW = 0.95;
const BLOCK_MID = 0.75;
const BLOCK_HIGH = 0.3;

const DNI_SHARE = 0.6;
/** Below this altitude, clear-sky radiation is too small for the ratio to mean anything. */
const MIN_DNI_ALTITUDE_DEG = 5;

type Curve = readonly (readonly [number, number])[];

/**
 * Averaging models pulls the result towards the middle. This curve maps the raw fused value to the
 * share of sunshine actually measured at stations for that value.
 */
const FUSION_CALIBRATION: Curve = [
  [0, 0],
  [0.1, 0.04],
  [0.2, 0.14],
  [0.3, 0.25],
  [0.4, 0.37],
  [0.5, 0.52],
  [0.6, 0.68],
  [0.7, 0.84],
  [0.8, 0.94],
  [0.9, 0.98],
  [1, 1],
];

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function interpolate(curve: Curve, x: number): number {
  for (let i = 1; i < curve.length; i++) {
    const [x1, y1] = curve[i];
    if (x <= x1) {
      const [x0, y0] = curve[i - 1];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return curve[curve.length - 1][1];
}

export function layersVisibility(low: number, mid: number, high: number): number {
  return (1 - BLOCK_LOW * low) * (1 - BLOCK_MID * mid) * (1 - BLOCK_HIGH * high);
}

/** Total cover rebuilt from layers for models that do not publish it (AROME HD). */
function totalCover(hour: ModelHour): number | null {
  if (hour.total !== null) return hour.total;
  if (hour.low === null || hour.mid === null || hour.high === null) return null;
  return 1 - (1 - hour.low) * (1 - hour.mid) * (1 - hour.high);
}

/** Raw sun visibility seen by one model, or null when it says nothing about the sky. */
export function modelSunVisibility(hour: ModelHour, clearSky: ClearSkyHour): number | null {
  const fromLayers =
    hour.low !== null && hour.mid !== null && hour.high !== null
      ? layersVisibility(hour.low, hour.mid, hour.high)
      : null;
  const fromDni =
    hour.dni !== null && clearSky.altitudeDeg >= MIN_DNI_ALTITUDE_DEG && clearSky.dni > 0
      ? clamp01(hour.dni / clearSky.dni)
      : null;
  if (fromLayers !== null && fromDni !== null) {
    return DNI_SHARE * fromDni + (1 - DNI_SHARE) * fromLayers;
  }
  return fromDni ?? fromLayers ?? (hour.total !== null ? 1 - hour.total : null);
}

function weightedMean(pairs: { value: number; weight: number }[]): number | null {
  let sum = 0;
  let weights = 0;
  for (const { value, weight } of pairs) {
    sum += value * weight;
    weights += weight;
  }
  return weights > 0 ? sum / weights : null;
}

function weightedMedian(pairs: { value: number; weight: number }[]): number | null {
  if (pairs.length === 0) return null;
  const sorted = [...pairs].sort((a, b) => a.value - b.value);
  const half = sorted.reduce((s, p) => s + p.weight, 0) / 2;
  let cumulated = 0;
  for (const { value, weight } of sorted) {
    cumulated += weight;
    if (cumulated >= half) return value;
  }
  return sorted[sorted.length - 1].value;
}

export function fuseHour(
  members: { hour: ModelHour; weight: number }[],
  clearSky: ClearSkyHour
): FusedHour | null {
  const collect = (pick: (hour: ModelHour) => number | null) =>
    members.flatMap(({ hour, weight }) => {
      const value = pick(hour);
      return value === null || !Number.isFinite(value) ? [] : [{ value, weight }];
    });

  const visibilities = collect((h) => modelSunVisibility(h, clearSky));
  const raw = weightedMean(visibilities);
  if (raw === null) return null;
  const variance = weightedMean(
    visibilities.map(({ value, weight }) => ({ value: (value - raw) ** 2, weight }))
  );

  const total = weightedMean(collect(totalCover)) ?? 1 - raw;
  return {
    sun: interpolate(FUSION_CALIBRATION, raw),
    spread: Math.sqrt(variance ?? 0),
    aboveLow:
      weightedMean(
        collect((h) =>
          h.mid !== null && h.high !== null ? layersVisibility(0, h.mid, h.high) : null
        )
      ) ?? 1,
    low: weightedMean(collect((h) => h.low)) ?? total,
    mid: weightedMean(collect((h) => h.mid)) ?? 0,
    high: weightedMean(collect((h) => h.high)) ?? 0,
    total,
    precipMm: weightedMedian(collect((h) => h.precipMm)) ?? 0,
  };
}

/**
 * On the calibration year, "is the sun out?" was right 94% of the time for `high` hours and about
 * 70% for `low` ones. An almost certain sun (or lack of it) stays reliable despite some spread.
 */
export function confidenceFor(sun: number, spread: number): WeatherConfidence {
  if (spread < 0.12 || Math.abs(sun - 0.5) > 0.38) return 'high';
  return spread < 0.2 ? 'medium' : 'low';
}
