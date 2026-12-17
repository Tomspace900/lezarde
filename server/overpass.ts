export interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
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

export async function queryOverpass(
  query: string,
  opts: { timeoutMs?: number; maxEndpoints?: number } = {}
): Promise<OverpassResponse> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const maxEndpoints = Math.min(opts.maxEndpoints ?? 4, OVERPASS_ENDPOINTS.length);
  const now = Date.now();

  // Always prefer healthy endpoints first (keeping the fastest/most reliable mirror first)
  const healthy: string[] = [];
  const cooledDown: string[] = [];
  for (const ep of OVERPASS_ENDPOINTS) {
    const until = endpointCooldownUntil.get(ep) ?? 0;
    if (until > now) cooledDown.push(ep);
    else healthy.push(ep);
  }
  const candidates = [...healthy, ...cooledDown].slice(0, maxEndpoints);

  let lastErr: Error | null = null;
  for (const ep of candidates) {
    try {
      const res = await fetch(ep, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json',
          'User-Agent': 'Lezarde/2.0 (sunny pedestrian routing; https://github.com/Tomspace900/lezarde)',
        },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(timeoutMs),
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
