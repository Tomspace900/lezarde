/**
 * Replays the weather fusion on past days and scores it against sunshine measured at stations.
 *
 *   npx tsx scripts/weather-backtest.ts --from 2026-06-01 --to 2026-08-31 <station> [<station>...]
 *
 * A station is `poste:lat,lon:ICAO`: its Météo-France station number, its position and the airport
 * whose METARs it shares. Truth is the hourly `INS` field (minutes of sun) of the open climatology
 * files. Downloads are kept in `data/weather-backtest/`.
 *
 * Limits: archived forecasts are the freshest run for each hour, a little better than what the app
 * sees live. `--stale` scores day-old runs instead, the pessimistic bound.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { clearSkyOverHour } from '../server/weather/clearSky.js';
import { confidenceFor, fuseHour, type FusedHour, type ModelHour } from '../server/weather/fusion.js';
import { parseMetarSky, type MetarSky } from '../server/weather/metarSky.js';
import { applyNowcast } from '../server/weather/nowcast.js';
import { modelsForLocation } from '../server/weather/regions.js';

const CACHE_DIR = path.join(import.meta.dirname, '..', 'data', 'weather-backtest');
const HOUR = 3_600_000;
const MIN_ALTITUDE_DEG = 8;
/** The app is assumed to be opened this long after the start of an hour. */
const NOW_OFFSET = 15 * 60_000;
/** ...and satellite data for an hour to be published this long after it ends. */
const SATELLITE_DELAY = HOUR;
const MAX_LEAD = 4;

interface Station {
  poste: string;
  lat: number;
  lon: number;
  icao: string;
}

type Hourly = { time: string[] } & Record<string, (number | null)[] | undefined>;

interface Hour {
  startMs: number;
  altitudeDeg: number;
  measured: number | null;
  fused: FusedHour;
  naive: number | null;
  bestMatch: number | null;
  satelliteRatio: number | null;
}

async function download(name: string, url: string): Promise<Buffer> {
  const file = path.join(CACHE_DIR, name);
  try {
    return await fs.readFile(file);
  } catch {
    // Not downloaded yet
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(240_000) });
    if (res.status === 429 || res.status >= 502) {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      continue;
    }
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await fs.writeFile(file, body);
    return body;
  }
  throw new Error(`${name}: still unavailable after 12 attempts`);
}

async function hourly(name: string, url: string): Promise<Hourly> {
  return (JSON.parse((await download(name, url)).toString('utf8')) as { hourly: Hourly }).hourly;
}

async function measuredSunshine(poste: string, year: number): Promise<Map<number, number>> {
  const period = `latest-${year - 1}-${year}`;
  const name = `H_${poste.slice(0, 2)}_${period}.csv.gz`;
  const csv = gunzipSync(
    await download(
      name,
      `https://meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/HOR/${name}`
    )
  ).toString('latin1');
  const lines = csv.split('\n');
  const header = lines[0].trim().split(';');
  const sunColumn = header.indexOf('INS');
  const timeColumn = header.indexOf('AAAAMMJJHH');
  const out = new Map<number, number>();
  for (const line of lines) {
    if (!line.startsWith(poste)) continue;
    const cells = line.split(';');
    if (cells[sunColumn] === '') continue;
    const t = cells[timeColumn];
    const endMs = Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10));
    out.set(endMs - HOUR, Number(cells[sunColumn]) / 60);
  }
  return out;
}

async function metarHistory(station: Station, from: string, to: string) {
  const [y1, m1, d1] = from.split('-');
  const [y2, m2, d2] = to.split('-');
  const csv = await download(
    `metar-${station.icao}-${from}-${to}.csv`,
    `https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?station=${station.icao}&data=metar` +
      `&year1=${y1}&month1=${m1}&day1=${d1}&year2=${y2}&month2=${m2}&day2=${d2}` +
      `&tz=Etc/UTC&format=onlycomma&latlon=no&report_type=3&report_type=4`
  );
  const reports: { atMs: number; sky: MetarSky }[] = [];
  for (const line of csv.toString('utf8').split('\n').slice(1)) {
    const [, valid, ...raw] = line.split(',');
    const sky = raw.length > 0 ? parseMetarSky(raw.join(',')) : null;
    if (sky) reports.push({ atMs: Date.parse(`${valid.replace(' ', 'T')}Z`), sky });
  }
  return reports.sort((a, b) => a.atMs - b.atMs);
}

async function loadStation(station: Station, from: string, to: string, stale: boolean) {
  const { poste, lat, lon } = station;
  const lineup = modelsForLocation(lat, lon);
  const run = stale ? '_previous_day1' : '';
  const variables = [
    'cloud_cover',
    'cloud_cover_low',
    'cloud_cover_mid',
    'cloud_cover_high',
    'direct_normal_irradiance',
    'sunshine_duration',
  ];
  const range = `latitude=${lat}&longitude=${lon}&start_date=${from}&end_date=${to}&timezone=GMT`;
  const tag = `${poste}-${from}-${to}${stale ? '-stale' : ''}`;
  // One model per file: long multi-model archive requests time out
  const models = new Map<string, Hourly>();
  for (const id of [...lineup.map((m) => m.id), 'best_match']) {
    models.set(
      id,
      await hourly(
        `${tag}-${id}.json`,
        `https://previous-runs-api.open-meteo.com/v1/forecast?${range}&models=${id}` +
          `&hourly=${variables.map((v) => v + run).join(',')}`
      )
    );
  }
  const satellite = await hourly(
    `${poste}-${from}-${to}-satellite.json`,
    `https://satellite-api.open-meteo.com/v1/archive?${range}` +
      `&hourly=direct_normal_irradiance&models=satellite_radiation_seamless`
  );
  const measured = await measuredSunshine(poste, Number(to.slice(0, 4)));

  const at = (id: string, variable: string, i: number) => models.get(id)?.[variable + run]?.[i] ?? null;
  const cover = (id: string, variable: string, i: number) => {
    const start = at(id, variable, i);
    const end = at(id, variable, i + 1);
    return start === null || end === null ? null : (start + end) / 200;
  };
  const sunshine = (id: string, i: number) => {
    const seconds = at(id, 'sunshine_duration', i + 1);
    return seconds === null ? null : seconds / 3600;
  };

  const hours: Hour[] = [];
  for (let i = 0; i < satellite.time.length - 1; i++) {
    const startMs = Date.parse(`${satellite.time[i]}Z`);
    const clearSky = clearSkyOverHour(startMs, lat, lon);
    if (clearSky.altitudeDeg <= 0) continue;
    const fused = fuseHour(
      lineup.map(({ id, weight }) => {
        const hour: ModelHour = {
          low: cover(id, 'cloud_cover_low', i),
          mid: cover(id, 'cloud_cover_mid', i),
          high: cover(id, 'cloud_cover_high', i),
          total: cover(id, 'cloud_cover', i),
          dni: at(id, 'direct_normal_irradiance', i + 1),
          precipMm: null,
        };
        return { hour, weight };
      }),
      clearSky
    );
    if (!fused) continue;
    const each = lineup.map((m) => sunshine(m.id, i)).filter((v) => v !== null);
    const satelliteDni = satellite.direct_normal_irradiance?.[i + 1] ?? null;
    hours.push({
      startMs,
      altitudeDeg: clearSky.altitudeDeg,
      measured: measured.get(startMs) ?? null,
      fused,
      naive: each.length > 0 ? each.reduce((a, b) => a + b, 0) / each.length : null,
      bestMatch: sunshine('best_match', i),
      satelliteRatio:
        satelliteDni !== null && clearSky.altitudeDeg >= MIN_ALTITUDE_DEG
          ? Math.min(1, satelliteDni / clearSky.dni)
          : null,
    });
  }
  return hours;
}

class Score {
  private n = 0;
  private absolute = 0;
  private squared = 0;
  private agreed = 0;

  add(predicted: number | null, measured: number): void {
    if (predicted === null) return;
    this.n++;
    this.absolute += Math.abs(predicted - measured);
    this.squared += (predicted - measured) ** 2;
    if (predicted >= 0.5 === measured >= 0.5) this.agreed++;
  }

  toString(): string {
    if (this.n === 0) return 'no data';
    const pct = ((100 * this.agreed) / this.n).toFixed(1);
    return `MAE ${(this.absolute / this.n).toFixed(3)}  RMSE ${Math.sqrt(this.squared / this.n).toFixed(3)}  sun yes/no ${pct}%  (${this.n} h)`;
  }
}

const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const from = option('--from');
const to = option('--to');
const staleIndex = args.indexOf('--stale');
const stale = staleIndex >= 0 && args.splice(staleIndex, 1).length > 0;
const stations = args.map((arg): Station => {
  const [poste, position, icao] = arg.split(':');
  const [lat, lon] = (position ?? '').split(',').map(Number);
  if (!poste || !icao || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error(`Bad station "${arg}", expected poste:lat,lon:ICAO`);
  }
  return { poste, lat, lon, icao };
});
if (!from || !to || stations.length === 0) {
  throw new Error('Usage: --from YYYY-MM-DD --to YYYY-MM-DD [--stale] poste:lat,lon:ICAO ...');
}

const scores = new Map<string, Score>();
const record = (name: string, predicted: number | null, measured: number) => {
  let score = scores.get(name);
  if (!score) scores.set(name, (score = new Score()));
  score.add(predicted, measured);
};

for (const station of stations) {
  const hours = await loadStation(station, from, to, stale);
  const reports = await metarHistory(station, from, to);
  const byStart = new Map(hours.map((h) => [h.startMs, h]));
  let r = 0;
  for (const current of hours) {
    if (current.measured === null || current.altitudeDeg < MIN_ALTITUDE_DEG) continue;
    const { fused, measured } = current;
    record('Open-Meteo best_match, sunshine', current.bestMatch, measured);
    record('naive mean of models, sunshine', current.naive, measured);
    record('fusion', fused.sun, measured);
    record(`fusion, ${confidenceFor(fused.sun, fused.spread)} confidence`, fused.sun, measured);

    const nowMs = current.startMs + NOW_OFFSET;
    while (r + 1 < reports.length && reports[r + 1].atMs <= nowMs) r++;
    const report = reports[r];
    const observed = byStart.get(Math.floor((nowMs - SATELLITE_DELAY) / HOUR) * HOUR - HOUR);
    const window = Array.from({ length: MAX_LEAD + 4 }, (_, k) =>
      byStart.get(current.startMs + (k - 3) * HOUR)
    ).filter((h) => h !== undefined);
    const corrected = applyNowcast(window, {
      nowMs,
      stations:
        report && report.atMs <= nowMs && nowMs - report.atMs <= 75 * 60_000
          ? [{ sky: report.sky, distanceKm: 0 }]
          : [],
      satellite:
        observed && observed.satelliteRatio !== null
          ? { startMs: observed.startMs, ratio: observed.satelliteRatio }
          : null,
    });
    window.forEach((h, k) => {
      const lead = (h.startMs - current.startMs) / HOUR;
      if (lead < 0 || h.measured === null || h.altitudeDeg < MIN_ALTITUDE_DEG) return;
      record(`+${lead} h without observations`, h.fused.sun, h.measured);
      record(`+${lead} h with observations`, corrected[k], h.measured);
    });
  }
}

for (const [name, score] of [...scores].sort(([a], [b]) => a.localeCompare(b))) {
  console.log(`${name.padEnd(36)} ${score}`);
}
