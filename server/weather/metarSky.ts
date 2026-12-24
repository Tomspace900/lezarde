export interface MetarSky {
  /** Sky cover per layer, 0..1. `high` is null when an automatic station cannot see it. */
  low: number;
  mid: number;
  high: number | null;
  precipitating: boolean;
  /** METAR cover code of the dominant layer, for display. */
  cover: 'clear' | 'few' | 'scattered' | 'broken' | 'overcast';
}

const COVER_FRACTION: Record<string, number> = { FEW: 0.2, SCT: 0.45, BKN: 0.75, OVC: 1, VV: 1 };
const LOW_TOP_FT = 6500;
const MID_TOP_FT = 20000;
const PRECIPITATION = /^(?:[-+]|VC)?(?:MI|BC|PR|DR|BL|SH|TS|FZ)*(?:DZ|RA|SN|SG|PL|GR|GS|UP)+$/;

function coverName(maxFraction: number): MetarSky['cover'] {
  if (maxFraction >= 1) return 'overcast';
  if (maxFraction >= 0.75) return 'broken';
  if (maxFraction >= 0.45) return 'scattered';
  if (maxFraction > 0) return 'few';
  return 'clear';
}

/** Reads the observed sky from a raw METAR. Returns null when the report carries no cloud information. */
export function parseMetarSky(raw: string): MetarSky | null {
  // Everything after these markers is a trend forecast or a remark, not the observation
  const observed = raw.split(/\s(?:TEMPO|BECMG|NOSIG|RMK)\b/)[0];
  const tokens = observed.trim().split(/\s+/);
  const isAuto = tokens.includes('AUTO');

  let low = 0;
  let mid = 0;
  let high = 0;
  let hasSky = false;
  let hasLayer = false;
  let precipitating = false;

  for (const token of tokens) {
    if (/^(?:CAVOK|SKC|CLR|NSC|NCD)$/.test(token)) {
      hasSky = true;
      continue;
    }
    const layer = /^(FEW|SCT|BKN|OVC|VV)(\d{3}|\/\/\/)/.exec(token);
    if (layer) {
      hasSky = true;
      hasLayer = true;
      const fraction = COVER_FRACTION[layer[1]];
      const baseFt = layer[2] === '///' ? 0 : Number(layer[2]) * 100;
      if (baseFt < LOW_TOP_FT) low = Math.max(low, fraction);
      else if (baseFt < MID_TOP_FT) mid = Math.max(mid, fraction);
      else high = Math.max(high, fraction);
      continue;
    }
    // Recent weather groups (RERA...) are past weather and deliberately do not match
    if (PRECIPITATION.test(token) && !token.startsWith('VC')) precipitating = true;
  }

  if (!hasSky) return null;
  const seesHigh = !isAuto || high > 0;
  return {
    low,
    mid,
    high: seesHigh ? high : null,
    precipitating,
    cover: hasLayer ? coverName(Math.max(low, mid, high)) : 'clear',
  };
}
