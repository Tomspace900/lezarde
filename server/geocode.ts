import type { GeocodePlaceKind, GeocodeResult } from '../shared/types.js';
import { distanceMeters, isInFranceCoverage } from './tiles.js';

interface BanFeature {
  properties: {
    label: string;
    name?: string;
    city?: string;
    postcode?: string;
    context?: string;
    score?: number;
    type?: string;
  };
  geometry: { coordinates: [number, number] };
}

interface PhotonFeature {
  properties: {
    name?: string;
    housenumber?: string;
    street?: string;
    locality?: string;
    district?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
    countrycode?: string;
    type?: string;
  };
  geometry: { coordinates: [number, number] };
}

interface CandidateResult extends GeocodeResult {
  title: string;
  subtitle: string;
  kind: GeocodePlaceKind;
  isMajorCity?: boolean;
  source: 'ban' | 'photon';
  providerScore: number;
  countryCode?: string;
}

const STREET_PREFIX_RE =
  /\b(rue|avenue|av|boulevard|bd|cours|quai|place|allee|impasse|chemin|passage|square|route|voie|sentier|via|calle|carrer|strasse|str|street|road|rd|ave|blvd|plaza|piazza|rua)\b/;

export function sanitizeSearchQuery(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function formatBanCandidate(f: BanFeature): CandidateResult | null {
  const p = f.properties;
  const [lon, lat] = f.geometry.coordinates;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const score = p.score ?? 0.5;
  if (score < 0.35) return null;

  const banType = p.type ?? '';
  let kind: GeocodePlaceKind;
  let title: string;
  let subtitle: string;

  if (banType === 'municipality') {
    kind = 'city';
    title = (p.city || p.name || p.label).trim();
    const dept = p.context
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean)[1];
    subtitle = [dept, 'France'].filter(Boolean).join(', ');
  } else {
    kind = banType === 'housenumber' ? 'address' : 'street';
    title = (p.name || p.label).trim();
    const cityPart = [p.postcode, p.city].filter(Boolean).join(' ').trim();
    subtitle = cityPart && normalizeText(cityPart) !== normalizeText(title) ? cityPart : 'France';
  }

  if (!title) return null;
  const label = subtitle ? `${title}, ${subtitle}` : title;

  return {
    label,
    title,
    subtitle,
    kind,
    isMajorCity: banType === 'municipality',
    lon,
    lat,
    city: p.city || (kind === 'city' ? title : undefined),
    country: 'France',
    countryCode: 'FR',
    source: 'ban',
    providerScore: score,
  };
}

function formatPhotonParts(p: PhotonFeature['properties']): {
  title: string;
  subtitle: string;
  label: string;
  kind: GeocodePlaceKind;
  isMajorCity: boolean;
} | null {
  const t = (p.type ?? '').toLowerCase();
  const streetPart =
    p.housenumber && p.street
      ? `${p.housenumber} ${p.street}`
      : p.street || undefined;

  const isMajorCity = t === 'city' || t === 'town';
  const isCityType =
    isMajorCity ||
    t === 'village' ||
    t === 'district' ||
    t === 'suburb' ||
    t === 'borough' ||
    t === 'locality' ||
    t === 'county' ||
    t === 'state';

  let kind: GeocodePlaceKind;
  if (isCityType) {
    kind = 'city';
  } else if (t === 'house' || (p.housenumber && p.street)) {
    kind = 'address';
  } else if (t === 'street' || (streetPart && !p.name)) {
    kind = 'street';
  } else {
    kind = 'poi';
  }

  let title = '';
  if (kind === 'city') {
    title = (p.name || p.city || p.locality || p.district || '').trim();
  } else if (kind === 'address') {
    title = (streetPart || p.name || '').trim();
  } else if (kind === 'street') {
    title = (streetPart || p.name || '').trim();
  } else {
    title = (p.name || streetPart || '').trim();
  }
  if (!title) return null;

  const normTitle = normalizeText(title);
  const subParts: string[] = [];
  const pushSub = (val?: string) => {
    const trimmed = val?.trim();
    if (!trimmed) return;
    const n = normalizeText(trimmed);
    if (!n || n === normTitle) return;
    if (subParts.some((x) => normalizeText(x) === n)) return;
    subParts.push(trimmed);
  };

  if (kind === 'poi' && streetPart && !normTitle.includes(normalizeText(streetPart))) {
    pushSub(streetPart);
  }
  if (kind !== 'city') {
    pushSub(p.city || p.locality || p.district);
  } else {
    pushSub(p.city && normalizeText(p.city) !== normTitle ? p.city : p.state || p.county);
  }
  if (subParts.length < 2) {
    pushSub(p.country);
  }

  const subtitle = subParts.slice(0, 2).join(', ');
  const label = subtitle ? `${title}, ${subtitle}` : title;
  return { title, subtitle, label, kind, isMajorCity };
}

async function searchBan(q: string, biasLat?: number, biasLon?: number): Promise<CandidateResult[]> {
  let url = `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(q)}&limit=8`;
  if (biasLat !== undefined && biasLon !== undefined && isInFranceCoverage(biasLat, biasLon)) {
    url += `&lat=${biasLat.toFixed(4)}&lon=${biasLon.toFixed(4)}`;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`BAN HTTP ${res.status}`);
  const json = (await res.json()) as { features?: BanFeature[] };
  const out: CandidateResult[] = [];
  for (const f of json.features ?? []) {
    const cand = formatBanCandidate(f);
    if (cand) out.push(cand);
  }
  return out;
}

async function searchPhoton(q: string, biasLat?: number, biasLon?: number): Promise<CandidateResult[]> {
  let url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lang=fr&limit=8`;
  if (biasLat !== undefined && biasLon !== undefined) {
    // Gentle bias for single-word queries so major cities worldwide still surface first;
    // stronger local bias for multi-word or numbered street/place queries.
    const singleWordNoDigits = !/\d/.test(q) && q.split(' ').length === 1;
    const biasScale = singleWordNoDigits ? '0.12' : '0.25';
    url += `&lat=${biasLat.toFixed(4)}&lon=${biasLon.toFixed(4)}&location_bias_scale=${biasScale}`;
  }

  const res = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Lezarde/2.0 (sunny pedestrian routing)',
    },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`Photon HTTP ${res.status}`);
  const json = (await res.json()) as { features?: PhotonFeature[] };
  const features = json.features ?? [];
  const out: CandidateResult[] = [];
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    const formatted = formatPhotonParts(f.properties);
    if (!formatted) continue;
    const [lon, lat] = f.geometry.coordinates;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    out.push({
      label: formatted.label,
      title: formatted.title,
      subtitle: formatted.subtitle,
      kind: formatted.kind,
      isMajorCity: formatted.isMajorCity,
      lon,
      lat,
      city: f.properties.city || (formatted.kind === 'city' ? formatted.title : undefined),
      country: f.properties.country,
      countryCode: f.properties.countrycode,
      source: 'photon',
      providerScore: 1 - i / Math.max(1, features.length),
    });
  }
  return out;
}

function scoreCandidate(
  c: CandidateResult,
  normQ: string,
  qTokens: string[],
  hasDigits: boolean,
  hasStreetPrefix: boolean,
  biasLat?: number,
  biasLon?: number
): { rankScore: number; distM?: number } {
  const normTitle = normalizeText(c.title);
  const normLabel = normalizeText(c.label);

  // 1. Text relevance (0..50) + provider confidence (0..10)
  let score = 0;
  if (normTitle === normQ) {
    score += 50;
  } else if (normTitle.startsWith(normQ)) {
    score += 38;
  } else {
    let matched = 0;
    for (const tok of qTokens) {
      if (normLabel.includes(tok)) matched++;
    }
    if (qTokens.length > 0 && matched === qTokens.length) {
      score += 32;
    } else if (qTokens.length > 0) {
      score += (24 * matched) / qTokens.length;
    }
  }
  score += c.source === 'ban' ? c.providerScore * 10 : c.providerScore * 8;

  // 2. Query intent (-6..+22)
  if (hasDigits) {
    if (c.kind === 'address') score += 16;
    else if (c.kind === 'street') score += 8;
    else if (c.kind === 'city') score -= 6;
  } else if (hasStreetPrefix) {
    if (c.kind === 'street') score += 14;
    else if (c.kind === 'address') score += 12;
    else if (c.kind === 'poi') score += 6;
    else if (c.kind === 'city') score -= 6;
  } else {
    if (c.kind === 'city' && (normTitle === normQ || normTitle.startsWith(normQ))) {
      // Major cities/towns clearly outrank tiny homonymous hamlets (locality/village)
      score += c.isMajorCity ? 26 : 12;
    } else if (c.kind === 'poi' && normTitle.startsWith(normQ)) {
      score += 10;
    }
  }

  // 3. Proximity to bias point (0..28)
  let distM: number | undefined;
  if (biasLat !== undefined && biasLon !== undefined) {
    distM = Math.round(distanceMeters(biasLat, biasLon, c.lat, c.lon));
    if (distM <= 2000) score += 28;
    else if (distM <= 8000) score += 24;
    else if (distM <= 25_000) score += 16;
    else if (distM <= 80_000) score += 8;
    else if (distM <= 300_000) score += 3;
  }

  // 4. Source quality bonus for French street/house addresses from official BAN
  if (
    c.source === 'ban' &&
    (c.kind === 'address' || c.kind === 'street') &&
    isInFranceCoverage(c.lat, c.lon)
  ) {
    score += 6;
  }

  return { rankScore: score, distM };
}

function areCandidatesDuplicate(a: CandidateResult, b: CandidateResult): boolean {
  const normALabel = normalizeText(a.label);
  const normBLabel = normalizeText(b.label);
  if (normALabel === normBLabel) return true;

  const dist = distanceMeters(a.lat, a.lon, b.lat, b.lon);
  const normATitle = normalizeText(a.title);
  const normBTitle = normalizeText(b.title);

  if (normATitle === normBTitle) {
    const cityA = normalizeText(a.city ?? '');
    const cityB = normalizeText(b.city ?? '');
    const sameOrUnknownCity = !cityA || !cityB || cityA === cityB;
    if (sameOrUnknownCity) {
      const radius = a.kind === 'city' || b.kind === 'city' ? 5000 : a.kind === 'street' || b.kind === 'street' ? 1200 : 250;
      if (dist < radius) return true;
    }
  }

  if (
    dist < 90 &&
    (a.kind === b.kind || normATitle.includes(normBTitle) || normBTitle.includes(normATitle))
  ) {
    return true;
  }

  return false;
}

/**
 * Worldwide geocoder: combines French BAN (official French addresses)
 * with Photon / Komoot (global cities, landmarks, streets & addresses),
 * unified under a single deterministic city-agnostic relevance + proximity ranking.
 */
export async function geocodeWorldwide(
  rawQuery: string,
  biasLat?: number,
  biasLon?: number
): Promise<GeocodeResult[]> {
  const q = sanitizeSearchQuery(rawQuery);
  if (q.length < 2) return [];

  const [banRes, photonRes] = await Promise.allSettled([
    searchBan(q, biasLat, biasLon),
    searchPhoton(q, biasLat, biasLon),
  ]);

  if (banRes.status === 'rejected' && photonRes.status === 'rejected') {
    throw new Error('All geocoding providers failed');
  }

  const banItems = banRes.status === 'fulfilled' ? banRes.value : [];
  const photonItems = photonRes.status === 'fulfilled' ? photonRes.value : [];

  const normQ = normalizeText(q);
  const qTokens = normQ.split(' ').filter(Boolean);
  const hasDigits = /\d/.test(q);
  const hasStreetPrefix = STREET_PREFIX_RE.test(normQ);

  const scored = [...banItems, ...photonItems]
    .map((candidate) => {
      const { rankScore, distM } = scoreCandidate(
        candidate,
        normQ,
        qTokens,
        hasDigits,
        hasStreetPrefix,
        biasLat,
        biasLon
      );
      return { candidate, rankScore, distM };
    })
    .sort((a, b) => b.rankScore - a.rankScore);

  const accepted: CandidateResult[] = [];
  const results: GeocodeResult[] = [];

  for (const { candidate, distM } of scored) {
    if (results.length >= 6) break;
    if (accepted.some((prev) => areCandidatesDuplicate(prev, candidate))) continue;
    accepted.push(candidate);
    results.push({
      label: candidate.label,
      title: candidate.title,
      subtitle: candidate.subtitle || undefined,
      kind: candidate.kind,
      lon: candidate.lon,
      lat: candidate.lat,
      city: candidate.city,
      country: candidate.country,
      distanceMeters: distM,
    });
  }

  return results;
}

export async function reverseGeocodeWorldwide(
  lat: number,
  lon: number
): Promise<{ label: string; ok: boolean }> {
  const fallbackLabel = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;

  // 1. Inside France: prefer BAN reverse geocoder (cleanest French street address)
  if (isInFranceCoverage(lat, lon)) {
    try {
      const r = await fetch(
        `https://api-adresse.data.gouv.fr/reverse/?lon=${lon}&lat=${lat}&limit=1`,
        { signal: AbortSignal.timeout(4500) }
      );
      if (r.ok) {
        const j = (await r.json()) as { features?: BanFeature[] };
        const feat = j.features?.[0];
        if (feat) {
          const formatted = formatBanCandidate(feat);
          if (formatted) return { label: formatted.label, ok: true };
          if (feat.properties?.label) return { label: feat.properties.label, ok: true };
        }
      }
    } catch {
      // Fall through to Photon
    }
  }

  // 2. Worldwide (and fallback for France border areas): Photon Komoot reverse geocoder
  try {
    const r = await fetch(
      `https://photon.komoot.io/reverse?lat=${lat}&lon=${lon}&lang=fr&limit=1`,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Lezarde/2.0 (sunny pedestrian routing)',
        },
        signal: AbortSignal.timeout(5000),
      }
    );
    if (r.ok) {
      const j = (await r.json()) as { features?: PhotonFeature[] };
      const feat = j.features?.[0];
      if (feat) {
        const formatted = formatPhotonParts(feat.properties);
        if (formatted) return { label: formatted.label, ok: true };
      }
      return { label: fallbackLabel, ok: true };
    }
  } catch {
    // Fall back to formatted coordinates
  }

  return { label: fallbackLabel, ok: false };
}
