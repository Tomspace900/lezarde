import type { SunPosition } from '../shared/types.ts';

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

function getTimeZoneOffsetMinutes(date: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  return Math.round((asUtc - date.getTime()) / 60000);
}

export function parseParisDateTime(isoLocal: string): Date {
  if (/[zZ]|[+-]\d{2}:\d{2}$/.test(isoLocal)) {
    return new Date(isoLocal);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(isoLocal.trim());
  if (!m) return new Date(isoLocal);
  const [, Y, Mo, D, H, Mi, S = '00'] = m;
  const guessUtc = Date.UTC(Number(Y), Number(Mo) - 1, Number(D), Number(H), Number(Mi), Number(S));
  const off1 = getTimeZoneOffsetMinutes(new Date(guessUtc), 'Europe/Paris');
  const adjusted = new Date(guessUtc - off1 * 60000);
  const off2 = getTimeZoneOffsetMinutes(adjusted, 'Europe/Paris');
  return new Date(guessUtc - off2 * 60000);
}
