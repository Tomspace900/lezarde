import { loadOrBuildCachedTile } from './tileCache.js';
import type { TileCoord } from './tiles.js';

export interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  members?: { type: 'node' | 'way' | 'relation'; ref: number; role: string }[];
  tags?: Record<string, string>;
}

export interface OverpassResponse {
  elements: OverpassElement[];
}

const OVERPASS_ENDPOINTS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const endpointCooldownUntil = new Map<string, number>();
let healthyRoundRobin = 0;

export async function queryOverpass(
  query: string,
  opts: { timeoutMs?: number; maxEndpoints?: number; totalBudgetMs?: number } = {}
): Promise<OverpassResponse> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const maxEndpoints = Math.min(opts.maxEndpoints ?? 4, OVERPASS_ENDPOINTS.length);
  const totalBudgetMs = opts.totalBudgetMs ?? timeoutMs * maxEndpoints;
  const deadline = Date.now() + totalBudgetMs;
  const now = Date.now();

  // Spread concurrent queries across the top 3 healthy mirrors so s3db/veg/routes don't pile onto #0
  const healthy: string[] = [];
  const cooledDown: string[] = [];
  for (const ep of OVERPASS_ENDPOINTS) {
    const until = endpointCooldownUntil.get(ep) ?? 0;
    if (until > now) cooledDown.push(ep);
    else healthy.push(ep);
  }
  if (healthy.length > 1) {
    const spreadSpan = Math.min(3, healthy.length);
    const shift = healthyRoundRobin++ % spreadSpan;
    const rotated = [...healthy.slice(shift, spreadSpan), ...healthy.slice(0, shift), ...healthy.slice(spreadSpan)];
    healthy.length = 0;
    healthy.push(...rotated);
  }
  const candidates = [...healthy, ...cooledDown].slice(0, maxEndpoints);

  let lastErr: Error | null = null;
  for (const ep of candidates) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 350) break;
    const perCallTimeout = Math.min(timeoutMs, remainingMs);
    try {
      const res = await fetch(ep, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json',
          'User-Agent': 'Lezarde/2.0 (sunny pedestrian routing; https://github.com/Tomspace900/lezarde)',
        },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(perCallTimeout),
      });

      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
        endpointCooldownUntil.set(ep, Date.now() + 60_000);
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        endpointCooldownUntil.set(ep, Date.now() + 30_000);
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
      }

      const text = await res.text();
      if (!text.trim().startsWith('{')) {
        // Mirrors sometimes return HTTP 200 with an XML/HTML OSM3S runtime error
        endpointCooldownUntil.set(ep, Date.now() + 120_000);
        throw new Error(`Non-JSON Overpass response (${text.slice(0, 80).replace(/\s+/g, ' ')})`);
      }

      const json = JSON.parse(text) as Partial<OverpassResponse> & { remark?: string };
      if (!json || !Array.isArray(json.elements)) {
        endpointCooldownUntil.set(ep, Date.now() + 60_000);
        throw new Error('Malformed Overpass JSON response');
      }
      if (typeof json.remark === 'string' && /runtime error|timed out|out of memory/i.test(json.remark)) {
        endpointCooldownUntil.set(ep, Date.now() + 90_000);
        throw new Error(`Overpass runtime remark: ${json.remark.slice(0, 120)}`);
      }
      return json as OverpassResponse;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if ((endpointCooldownUntil.get(ep) ?? 0) <= Date.now()) {
        endpointCooldownUntil.set(ep, Date.now() + 60_000);
      }
      console.warn(`[Overpass] ${ep} failed: ${lastErr.message}`);
    }
  }

  throw lastErr ?? new Error('All Overpass endpoints failed');
}

// -----------------------------------------------------------------------------
// Coalesced z=14 parent Overpass enrichment (S3DB buildings + vegetation)
// Eliminates duplicate Overpass calls for the same z=14 parent across
// buildingTiles.ts, vegetationTiles.ts, and 4 sibling z=15 child tiles.
// -----------------------------------------------------------------------------
const COMBINED_Z14_CACHE_VERSION = 'osm-z14-v2';
const COMBINED_Z14_TTL_SECONDS = 7 * 24 * 3600;
const COMBINED_Z14_L1_MAX = 48;
// Separate output caps: Overpass prints nodes before ways, so one shared cap let dense street trees
// silently evict every building of the tile.
const MAX_Z14_BUILDINGS = 4500;
const MAX_Z14_GREEN_WAYS = 1500;
const MAX_Z14_TREES = 2500;

const combinedZ14L1Cache = new Map<string, OverpassResponse>();
const combinedZ14Inflight = new Map<string, Promise<OverpassResponse | null>>();
const combinedZ14NegativeUntil = new Map<string, number>();

function getCombinedZ14L1(key: string): OverpassResponse | null {
  const hit = combinedZ14L1Cache.get(key);
  if (!hit) return null;
  combinedZ14L1Cache.delete(key);
  combinedZ14L1Cache.set(key, hit);
  return hit;
}

function setCombinedZ14L1(key: string, value: OverpassResponse): void {
  if (combinedZ14L1Cache.has(key)) {
    combinedZ14L1Cache.delete(key);
  } else if (combinedZ14L1Cache.size >= COMBINED_Z14_L1_MAX) {
    const oldest = combinedZ14L1Cache.keys().next().value;
    if (oldest !== undefined) combinedZ14L1Cache.delete(oldest);
  }
  combinedZ14L1Cache.set(key, value);
}

/**
 * Fetches OSM S3DB building enrichment AND vegetation (trees, tree_rows, parks, optional woods)
 * in ONE combined Overpass request per z=14 parent tile, with shared in-flight deduplication,
 * L1 LRU caching, and persistent tile cache backing.
 */
export async function getCombinedZ14OverpassEnrichment(
  z14Tile: TileCoord,
  includeWoods: boolean
): Promise<OverpassResponse | null> {
  const cacheKey = `${COMBINED_Z14_CACHE_VERSION}/${z14Tile.key}${includeWoods ? '_w' : ''}`;
  const l1 = getCombinedZ14L1(cacheKey);
  if (l1) return l1;

  const negUntil = combinedZ14NegativeUntil.get(cacheKey) ?? 0;
  if (negUntil > Date.now()) return null;

  const inflight = combinedZ14Inflight.get(cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<OverpassResponse | null> => {
    try {
      const res = await loadOrBuildCachedTile<{ ok: true; osm: OverpassResponse }>(
        cacheKey,
        async () => {
          const { south, west, north, east } = z14Tile.bbox;
          const bboxStr = `${south.toFixed(6)},${west.toFixed(6)},${north.toFixed(6)},${east.toFixed(6)}`;
          const woodLines = includeWoods
            ? `  way["natural"="wood"](${bboxStr});\n  way["landuse"="forest"](${bboxStr});\n`
            : '';
          const query = `[out:json][timeout:6];
(
  way["building:part"]["building:part"!="no"](${bboxStr});
  way["building"]["roof:shape"]["roof:shape"!="flat"](${bboxStr});
  way["building"]["roof:height"](${bboxStr});
  way["building"]["height"](${bboxStr});
  way["building"]["roof:material"](${bboxStr});
  way["building"]["roof:colour"](${bboxStr});
  way["building"]["building:colour"](${bboxStr});
);
out body ${MAX_Z14_BUILDINGS};
>;
out skel qt;
(
  way["natural"="tree_row"](${bboxStr});
  way["leisure"~"^(park|garden)$"]["access"!="private"](${bboxStr});
${woodLines});
out body ${MAX_Z14_GREEN_WAYS};
>;
out skel qt;
node["natural"="tree"](${bboxStr});
out body ${MAX_Z14_TREES};`;

          try {
            const osm = await queryOverpass(query, {
              timeoutMs: 4200,
              maxEndpoints: 2,
              totalBudgetMs: 5200,
            });
            return {
              data: { ok: true as const, osm },
              ttlSeconds: COMBINED_Z14_TTL_SECONDS,
            };
          } catch (err) {
            console.warn(
              `[Overpass z14 ${z14Tile.key}] Combined enrichment skipped:`,
              err instanceof Error ? err.message : err
            );
            combinedZ14NegativeUntil.set(cacheKey, Date.now() + 60_000);
            throw new Error('OVERPASS_Z14_UNAVAILABLE');
          }
        }
      );
      setCombinedZ14L1(cacheKey, res.value.osm);
      return res.value.osm;
    } catch {
      return null;
    }
  })();

  combinedZ14Inflight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    combinedZ14Inflight.delete(cacheKey);
  }
}
