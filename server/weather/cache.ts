import { getCache, waitUntil } from '@vercel/functions';

/**
 * Two-tier cache for upstream weather payloads: process memory, then the Vercel Runtime Cache so
 * serverless instances share one upstream call. Entries keep their own absolute expiry: weather
 * goes stale in minutes, so a persistent hit must never have its lifetime extended in memory
 * (which is what the tile cache does).
 */
interface Entry {
  value: unknown;
  expiresAt: number;
}

const MEMORY_MAX = 200;
const memory = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

function runtimeCache() {
  if (!process.env.VERCEL) return null;
  try {
    return getCache({ namespace: 'lezarde-weather-v1' });
  } catch {
    return null;
  }
}

function remember(key: string, entry: Entry): void {
  memory.delete(key);
  if (memory.size >= MEMORY_MAX) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
  memory.set(key, entry);
}

function isEntry(raw: unknown): raw is Entry {
  return typeof raw === 'object' && raw !== null && 'value' in raw && 'expiresAt' in raw;
}

export async function cachedWeather<T>(
  key: string,
  ttlSeconds: number | ((value: T) => number),
  load: () => Promise<T>
): Promise<T> {
  const hit = memory.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    remember(key, hit);
    return hit.value as T;
  }
  const pending = inflight.get(key);
  if (pending) return (await pending) as T;

  const task = (async (): Promise<T> => {
    const shared = runtimeCache();
    if (shared) {
      try {
        const stored = await shared.get(key);
        if (isEntry(stored) && stored.expiresAt > Date.now()) {
          remember(key, stored);
          return stored.value as T;
        }
      } catch (err) {
        console.warn(`[Weather] Runtime Cache read failed (${key}):`, err);
      }
    }

    const value = await load();
    const ttl = typeof ttlSeconds === 'function' ? ttlSeconds(value) : ttlSeconds;
    const entry: Entry = { value, expiresAt: Date.now() + ttl * 1000 };
    remember(key, entry);
    if (shared) {
      waitUntil(
        shared
          .set(key, entry, { ttl, tags: ['weather'], name: key })
          .catch((err) => console.warn(`[Weather] Runtime Cache write failed (${key}):`, err))
      );
    }
    return value;
  })();

  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}
