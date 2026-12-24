import type { MetarSky } from './metarSky.js';
import { clamp01, interpolate, layersVisibility, type FusedHour } from './fusion.js';

/**
 * Pulls the next hours towards what is observed right now.
 *
 * The gains are deliberately partial. Fully trusting the observation makes the forecast worse on
 * measured sunshine, because an airport report describes another place, one instant, and mostly the
 * low clouds.
 */
const METAR_GAIN = 0.35;
const METAR_DECAY_HOURS = 3;
const METAR_DISTANCE_KM = 25;
const SATELLITE_GAIN = 0.3;
const SATELLITE_DECAY_HOURS = 2.5;
const MAX_LEAD_HOURS = 4;

/** Measured share of sunshine under each observed low cover, other layers set aside. */
const LOW_COVER_SUN = [
  [0, 1],
  [0.2, 0.97],
  [0.45, 0.78],
  [0.75, 0.4],
  [1, 0.1],
] as const;

const SATELLITE_CALIBRATION = [
  [0, 0],
  [0.15, 0.25],
  [0.35, 0.48],
  [0.55, 0.67],
  [0.75, 0.85],
  [0.85, 0.96],
  [1, 1],
] as const;

export interface StationSky {
  sky: MetarSky;
  distanceKm: number;
}

export interface NowcastHour {
  startMs: number;
  fused: FusedHour;
}

export interface NowcastInput {
  nowMs: number;
  stations: StationSky[];
  /** Observed direct radiation over clear-sky direct radiation, for the hour starting at `startMs`. */
  satellite: { startMs: number; ratio: number } | null;
}

/**
 * Sunshine implied by a METAR. "CAVOK" or "no significant cloud" only rules out low clouds: the
 * layers a station does not report keep the value the models give them.
 */
export function sunFromMetar(sky: MetarSky, fused: FusedHour): number {
  if (sky.precipitating) return 0.03;
  const lowSun = interpolate(LOW_COVER_SUN, sky.low);
  const aboveSun =
    sky.mid > 0 ? layersVisibility(0, sky.mid, sky.high ?? fused.high) : fused.aboveLow;
  return lowSun * aboveSun;
}

/** Returns the corrected sun value of each hour, in the same order. */
export function applyNowcast(hours: NowcastHour[], input: NowcastInput): number[] {
  const { nowMs, stations, satellite } = input;
  const hourAt = (ms: number) => hours.find((h) => ms >= h.startMs && ms < h.startMs + 3_600_000);

  const current = hourAt(nowMs);
  let metarBias = 0;
  let metarGain = 0;
  if (current && stations.length > 0) {
    let weights = 0;
    for (const { sky, distanceKm } of stations) {
      const weight = Math.exp(-distanceKm / METAR_DISTANCE_KM);
      metarBias += weight * (sunFromMetar(sky, current.fused) - current.fused.sun);
      weights += weight;
      metarGain = Math.max(metarGain, METAR_GAIN * weight);
    }
    metarBias /= weights;
  }

  const observedHour = satellite ? hourAt(satellite.startMs) : undefined;
  const satelliteBias =
    satellite && observedHour
      ? interpolate(SATELLITE_CALIBRATION, clamp01(satellite.ratio)) - observedHour.fused.sun
      : 0;

  return hours.map(({ startMs, fused }) => {
    const lead = Math.floor((startMs + 3_600_000 - nowMs) / 3_600_000);
    if (startMs + 3_600_000 <= nowMs || lead > MAX_LEAD_HOURS) return fused.sun;
    return clamp01(
      fused.sun +
        metarGain * Math.exp(-lead / METAR_DECAY_HOURS) * metarBias +
        SATELLITE_GAIN * Math.exp(-lead / SATELLITE_DECAY_HOURS) * satelliteBias
    );
  });
}
