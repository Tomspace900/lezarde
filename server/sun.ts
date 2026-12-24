import type { SunPosition } from '../shared/types.js';

const RAD = Math.PI / 180;
const DAY_MS = 1000 * 60 * 60 * 24;
const J1970 = 2440588;
const J2000 = 2451545;
const OBLIQUITY = RAD * 23.4397;

function toDays(date: Date): number {
  return date.valueOf() / DAY_MS - 0.5 + J1970 - J2000;
}

export function getSunPosition(date: Date, lat: number, lon: number): SunPosition {
  const lw = -lon * RAD;
  const phi = lat * RAD;
  const d = toDays(date);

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

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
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
  if (dtfCache.size > 64) {
    const first = dtfCache.keys().next().value;
    if (first) dtfCache.delete(first);
  }
  dtfCache.set(timeZone, fmt);
  return fmt;
}

export function getTimeZoneOffsetMinutes(date: Date, timeZone: string): number {
  const dtf = getDateTimeFormatter(timeZone);
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second)
  );
  return Math.round((asUtc - date.getTime()) / 60000);
}

export function getDateHourInTimeZone(date: Date, timeZone: string): { dateStr: string; hour: number } {
  const dtf = getDateTimeFormatter(timeZone);
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
  };
}

export function formatLocalNowISO(timeZone: string, now = new Date()): string {
  const dtf = getDateTimeFormatter(timeZone);
  const p = Object.fromEntries(dtf.formatToParts(now).map((part) => [part.type, part.value]));
  const hh = String(Number(p.hour) % 24).padStart(2, '0');
  return `${p.year}-${p.month}-${p.day}T${hh}:${p.minute}`;
}

/**
 * Parses an ISO-like wall-clock string (`YYYY-MM-DDTHH:mm`) in the target IANA time zone.
 * If the string already contains an explicit offset (`Z` or `+HH:MM`), it is parsed directly.
 */
export function parseLocalDateTime(isoLocal: string, timeZone = 'UTC'): Date {
  const trimmed = isoLocal.trim();
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:([zZ])|([+-])(\d{2}):(\d{2}))?$/.exec(
      trimmed
    );
  if (!m) return new Date(NaN);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6] ?? '0');

  if (
    year < 1970 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return new Date(NaN);
  }

  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(guessUtc);
  // Reject overflowing calendar dates like 2026-02-31 (with or without Z/offset)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return new Date(NaN);
  }

  if (m[7]) {
    return check;
  }
  if (m[8]) {
    const offH = Number(m[9]);
    const offM = Number(m[10]);
    if (offH > 23 || offM > 59) return new Date(NaN);
    const sign = m[8] === '+' ? 1 : -1;
    return new Date(guessUtc - sign * (offH * 60 + offM) * 60000);
  }

  const off1 = getTimeZoneOffsetMinutes(check, timeZone);
  const adjusted = new Date(guessUtc - off1 * 60000);
  const off2 = getTimeZoneOffsetMinutes(adjusted, timeZone);
  return new Date(guessUtc - off2 * 60000);
}

/**
 * Estimates a rough IANA Etc/GMT timezone from longitude when Open-Meteo is unreachable.
 */
export function fallbackTimeZoneFromLon(lon: number): string {
  const offsetHours = Math.max(-12, Math.min(14, Math.round(lon / 15)));
  if (offsetHours === 0) return 'UTC';
  // POSIX Etc/GMT signs are inverted relative to UTC offsets
  return offsetHours > 0 ? `Etc/GMT-${offsetHours}` : `Etc/GMT+${Math.abs(offsetHours)}`;
}
