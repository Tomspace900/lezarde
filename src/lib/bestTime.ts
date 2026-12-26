import type { WeatherDay } from '../../shared/types';
import { getNowInTimeZone, parseTimeToMinutes } from './sun';

/**
 * Picks the optimal start minute (snapped to 15 min) inside `day.bestWindow`,
 * respecting sunrise, sunset and walk duration so a 1-hour slot like 16h–17h
 * starts at 16h00 rather than 16h30.
 */
export function pickBestWindowStartMinutes(day: WeatherDay, durationMin: number): number | null {
  const bw = day.bestWindow;
  if (!bw) return null;

  const srMin = parseTimeToMinutes(day.sunrise);
  const ssMin = parseTimeToMinutes(day.sunset);
  const winStart = bw.startHour * 60;
  const winEnd = bw.endHour * 60;

  const earliest = srMin !== null ? Math.max(winStart, Math.ceil(srMin / 15) * 15) : winStart;
  const latestEnd = ssMin !== null ? Math.min(winEnd, ssMin) : winEnd;
  const availableSpan = Math.max(15, latestEnd - earliest);
  const walkDur = Math.max(15, Math.min(durationMin, availableSpan));
  const latestStart = Math.max(earliest, Math.floor((latestEnd - walkDur) / 15) * 15);

  if (bw.endHour - bw.startHour <= 1) {
    return Math.min(earliest, latestStart);
  }

  const peakHour = bw.peakHour ?? bw.startHour;
  const raw = peakHour * 60 + 30 - durationMin / 2;
  const snapped = Math.round(raw / 15) * 15;
  return Math.max(earliest, Math.min(latestStart, snapped));
}

/**
 * Picks the optimal start minute inside `day.leastBadSlot`, defaulting to the full hour (:00)
 * and clamping softly against sunrise / sunset when they fall inside that hour.
 */
export function pickLeastBadStartMinutes(day: WeatherDay, durationMin: number): number | null {
  const lb = day.leastBadSlot;
  if (!lb) return null;

  const srMin = parseTimeToMinutes(day.sunrise);
  const ssMin = parseTimeToMinutes(day.sunset);
  const hourStart = lb.hour * 60;
  const hourEnd = (lb.hour + 1) * 60;

  let start = hourStart;
  if (srMin !== null && srMin > hourStart && srMin < hourEnd) {
    start = Math.ceil(srMin / 15) * 15;
  }
  if (ssMin !== null && ssMin > hourStart && ssMin <= hourEnd + durationMin) {
    const latest = Math.floor((ssMin - Math.min(durationMin, Math.max(15, ssMin - start))) / 15) * 15;
    if (latest >= hourStart) {
      start = Math.min(start, latest);
    }
  }
  return start;
}

/**
 * Default start time when opening or switching days: keep "now" if today is currently sunny,
 * otherwise jump to the smart best-window or least-bad start time.
 */
export function pickDefaultMinutesForDay(
  day: WeatherDay,
  durationMin: number,
  timeZone?: string
): number {
  if (timeZone) {
    const now = getNowInTimeZone(timeZone);
    if (day.date === now.dateStr) {
      const nowHour = Math.floor(now.minutes / 60);
      const nowSlot = day.hours.find((h) => h.hour === nowHour);
      if (
        nowSlot &&
        nowSlot.isDay &&
        (nowSlot.skyCondition === 'sunny' || nowSlot.skyCondition === 'partly-cloudy')
      ) {
        return Math.min(23 * 60 + 45, Math.round(now.minutes / 5) * 5);
      }
    }
  }

  const best = pickBestWindowStartMinutes(day, durationMin);
  if (best !== null) return best;

  const leastBad = pickLeastBadStartMinutes(day, durationMin);
  if (leastBad !== null) return leastBad;

  if (day.hours.length > 0) {
    const daytime = day.hours.filter((h) => h.isDay);
    const pool = daytime.length > 0 ? daytime : day.hours;
    const leastRainy = [...pool].sort(
      (a, b) =>
        a.rainMm - b.rainMm ||
        a.rainProb - b.rainProb ||
        a.cloudCover - b.cloudCover ||
        Math.abs(a.hour - 13) - Math.abs(b.hour - 13)
    )[0];
    if (leastRainy) return leastRainy.hour * 60;
  }
  return 13 * 60;
}
