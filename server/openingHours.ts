export type OpenStatus = 'open' | 'closed' | 'unknown';

const WEEKDAY_INDEX: Record<string, number> = {
  mo: 1,
  tu: 2,
  we: 3,
  th: 4,
  fr: 5,
  sa: 6,
  su: 0,
};

const WEEKDAY_EN_SHORT: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const localPartCache = new Map<string, Intl.DateTimeFormat>();

function getLocalWeekdayAndMinutes(date: Date, timeZone: string): { dow: number; minutes: number } {
  let fmt = localPartCache.get(timeZone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
    }
    if (localPartCache.size > 48) {
      const first = localPartCache.keys().next().value;
      if (first) localPartCache.delete(first);
    }
    localPartCache.set(timeZone, fmt);
  }

  const parts = fmt.formatToParts(date);
  let weekdayStr = 'Mon';
  let hh = 12;
  let mm = 0;
  for (const p of parts) {
    if (p.type === 'weekday') weekdayStr = p.value;
    else if (p.type === 'hour') hh = Number(p.value) % 24;
    else if (p.type === 'minute') mm = Number(p.value);
  }
  return {
    dow: WEEKDAY_EN_SHORT[weekdayStr] ?? date.getUTCDay(),
    minutes: hh * 60 + mm,
  };
}

function parseWeekdayExpr(expr: string): Set<number> | null {
  const days = new Set<number>();
  const tokens = expr.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return null;

  for (const tok of tokens) {
    if (tok === 'ph' || tok === 'sh') continue;
    const rangeMatch = /^(mo|tu|we|th|fr|sa|su)\s*-\s*(mo|tu|we|th|fr|sa|su)$/.exec(tok);
    if (rangeMatch) {
      const start = WEEKDAY_INDEX[rangeMatch[1]];
      const end = WEEKDAY_INDEX[rangeMatch[2]];
      let cur = start;
      for (let guard = 0; guard < 7; guard++) {
        days.add(cur);
        if (cur === end) break;
        cur = (cur + 1) % 7;
      }
      continue;
    }
    if (tok in WEEKDAY_INDEX) {
      days.add(WEEKDAY_INDEX[tok]);
      continue;
    }
    return null;
  }

  return days.size > 0 ? days : null;
}

interface TimeSpan {
  startMin: number;
  endMin: number;
}

function parseTimeSpans(expr: string): TimeSpan[] | null {
  const parts = expr.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const spans: TimeSpan[] = [];

  for (const p of parts) {
    const plusMatch = /^(\d{1,2}):(\d{2})\+$/.exec(p);
    if (plusMatch) {
      const sh = Number(plusMatch[1]);
      const sm = Number(plusMatch[2]);
      if (sh > 23 || sm > 59) return null;
      spans.push({ startMin: sh * 60 + sm, endMin: 24 * 60 });
      continue;
    }

    const rangeMatch = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(p);
    if (!rangeMatch) return null;
    const sh = Number(rangeMatch[1]);
    const sm = Number(rangeMatch[2]);
    const eh = Number(rangeMatch[3]);
    const em = Number(rangeMatch[4]);
    if (sh > 24 || sm > 59 || eh > 48 || em > 59) return null;
    spans.push({ startMin: sh * 60 + sm, endMin: eh * 60 + em });
  }

  return spans;
}

/**
 * Evaluates standard OSM `opening_hours` strings at a target `date` in `timeZone`.
 * Returns `'unknown'` on missing or unparseable complex expressions so stops are never falsely penalized.
 */
export function evaluateOpeningHours(
  hours: string | null | undefined,
  date: Date,
  timeZone = 'UTC'
): OpenStatus {
  if (!hours || !hours.trim()) return 'unknown';
  const normalized = hours.trim();
  if (/^24\/7$/i.test(normalized)) return 'open';

  const { dow, minutes } = getLocalWeekdayAndMinutes(date, timeZone);
  const prevDow = (dow + 6) % 7;

  const rules = normalized.split(';').map((r) => r.trim()).filter(Boolean);
  if (rules.length === 0) return 'unknown';

  let matchedAnyRule = false;
  let status: OpenStatus = 'unknown';

  for (const rawRule of rules) {
    // Strip optional quoted comments like "sur réservation"
    const rule = rawRule.replace(/"[^"]*"/g, '').trim();
    if (!rule) continue;

    // Skip month/date/holiday-prefixed rules we cannot reliably evaluate without calendar tables
    if (/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{4}|\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))/i.test(rule)) {
      return 'unknown';
    }

    const wdAndRest = /^((?:mo|tu|we|th|fr|sa|su|ph|sh)(?:\s*[-,]\s*(?:mo|tu|we|th|fr|sa|su|ph|sh))*)\s+(.+)$/i.exec(rule);
    let targetDays: Set<number>;
    let body: string;

    if (wdAndRest) {
      const parsedDays = parseWeekdayExpr(wdAndRest[1]);
      if (!parsedDays) {
        if (!matchedAnyRule) return 'unknown';
        continue;
      }
      targetDays = parsedDays;
      body = wdAndRest[2].trim();
    } else if (/^(mo|tu|we|th|fr|sa|su)/i.test(rule)) {
      return 'unknown';
    } else {
      targetDays = new Set([0, 1, 2, 3, 4, 5, 6]);
      body = rule;
    }

    const appliesToday = targetDays.has(dow);
    const appliesYesterday = targetDays.has(prevDow);

    if (/^(off|closed)$/i.test(body)) {
      if (appliesToday) {
        matchedAnyRule = true;
        status = 'closed';
      }
      continue;
    }

    if (/^open$/i.test(body)) {
      if (appliesToday) {
        matchedAnyRule = true;
        status = 'open';
      }
      continue;
    }

    const spans = parseTimeSpans(body);
    if (!spans) {
      if (!matchedAnyRule) return 'unknown';
      continue;
    }

    if (appliesToday || appliesYesterday) {
      matchedAnyRule = true;
      let isOpenNow = false;
      for (const sp of spans) {
        if (sp.endMin > sp.startMin) {
          if (appliesToday && minutes >= sp.startMin && minutes < sp.endMin) {
            isOpenNow = true;
            break;
          }
          if (appliesYesterday && sp.endMin > 1440 && minutes + 1440 < sp.endMin) {
            isOpenNow = true;
            break;
          }
        } else {
          // Overnight span e.g. 18:00-02:00
          if (appliesToday && minutes >= sp.startMin) {
            isOpenNow = true;
            break;
          }
          if (appliesYesterday && minutes < sp.endMin) {
            isOpenNow = true;
            break;
          }
        }
      }
      status = isOpenNow ? 'open' : 'closed';
    } else if (!matchedAnyRule) {
      status = 'closed';
    }
  }

  return matchedAnyRule || status !== 'unknown' ? status : 'unknown';
}
