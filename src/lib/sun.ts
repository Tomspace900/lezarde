import type { SunPosition } from '../../shared/types';

const RAD = Math.PI / 180;
const DAY_MS = 86400000;
const OBLIQUITY = RAD * 23.4397;

export function getSunPositionClient(date: Date, lat: number, lon: number): SunPosition {
  const lw = -lon * RAD;
  const phi = lat * RAD;
  const d = date.valueOf() / DAY_MS - 0.5 + 2440588 - 2451545;
  const M = RAD * (357.5291 + 0.98560028 * d);
  const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const L = M + C + RAD * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(OBLIQUITY) * Math.sin(L));
  const ra = Math.atan2(Math.sin(L) * Math.cos(OBLIQUITY), Math.cos(L));
  const H = RAD * (280.16 + 360.9856235 * d) - lw - ra;

  const altitude = Math.asin(
    Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H)
  );
  const azFromSouth = Math.atan2(
    Math.sin(H),
    Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)
  );
  const azimuth = (azFromSouth + Math.PI + 2 * Math.PI) % (2 * Math.PI);

  return {
    altitude,
    altitudeDeg: (altitude * 180) / Math.PI,
    azimuth,
    azimuthDeg: (azimuth * 180) / Math.PI,
    sunDir: [Math.sin(azimuth), Math.cos(azimuth)],
    isDay: altitude > 0.015,
  };
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = dtfCache.get(timeZone);
  if (cached) return cached;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  }
  dtfCache.set(timeZone, fmt);
  return fmt;
}

export function getBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Paris';
  } catch {
    return 'Europe/Paris';
  }
}

export function getTodayDateInTimeZone(timeZone: string): string {
  const fmt = getFormatter(timeZone);
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export function getNowInTimeZone(timeZone: string): { dateStr: string; minutes: number } {
  const fmt = getFormatter(timeZone);
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map((x) => [x.type, x.value]));
  const hh = Number(p.hour) % 24;
  const mm = Number(p.minute);
  return {
    dateStr: `${p.year}-${p.month}-${p.day}`,
    minutes: hh * 60 + mm,
  };
}

export function parseTimeToMinutes(isoLike: string | null | undefined): number | null {
  if (!isoLike) return null;
  const m = /T(\d{2}):(\d{2})/.exec(isoLike);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  return hh * 60 + mm;
}

export function getInstantInTimeZone(dateStr: string, minutes: number, timeZone: string): Date {
  const [Y, Mo, D] = dateStr.split('-').map(Number);
  const hh = Math.floor(minutes / 60);
  const mm = minutes % 60;
  const guessUtc = Date.UTC(Y, Mo - 1, D, hh, mm, 0);
  const fmt = getFormatter(timeZone);
  const offsetOf = (dt: Date) => {
    const p = Object.fromEntries(fmt.formatToParts(dt).map((x) => [x.type, x.value]));
    return Math.round(
      (Date.UTC(
        Number(p.year),
        Number(p.month) - 1,
        Number(p.day),
        Number(p.hour) % 24,
        Number(p.minute),
        Number(p.second)
      ) -
        dt.getTime()) /
        60000
    );
  };
  const off1 = offsetOf(new Date(guessUtc));
  const adj = new Date(guessUtc - off1 * 60000);
  const off2 = offsetOf(adj);
  return new Date(guessUtc - off2 * 60000);
}

export function formatMinutes(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}h${String(m).padStart(2, '0')}`;
}

export function compassDirectionLabel(azDeg: number): string {
  const dirs = ['Nord', 'Nord-Est', 'Est', 'Sud-Est', 'Sud', 'Sud-Ouest', 'Ouest', 'Nord-Ouest'];
  const norm = ((azDeg % 360) + 360) % 360;
  return dirs[Math.round(norm / 45) % 8];
}
