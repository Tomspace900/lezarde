import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { getCache, waitUntil } from '@vercel/functions';
import { get as blobGet, put as blobPut } from '@vercel/blob';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_CACHE_DIR = path.join(__dirname, '..', 'data', 'tile-cache');

const IS_VERCEL = Boolean(process.env.VERCEL);
const HAS_BLOB = Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
const BLOB_ACCESS: 'public' | 'private' =
  process.env.BLOB_ACCESS === 'private' ? 'private' : 'public';

const MEMORY_CACHE_MAX = 36;
const RUNTIME_CACHE_MAX_BYTES = 1_600_000; // stay safely under Vercel Runtime Cache 2 MB item limit

interface MemoryEntry<T> {
  value: T;
  expiresAt: number;
}

const memoryCache = new Map<string, MemoryEntry<unknown>>();
const inflightLoads = new Map<string, Promise<{ value: unknown; hit: boolean }>>();

function getRuntimeCacheSafe() {
  if (!IS_VERCEL) return null;
  try {
    return getCache({ namespace: 'lezarde-tiles-v1' });
  } catch {
    return null;
  }
}

function getMemory<T>(key: string, now: number): T | null {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    memoryCache.delete(key);
    return null;
  }
  // Promote MRU
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.value as T;
}

function setMemory<T>(key: string, value: T, ttlSeconds: number): void {
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  } else if (memoryCache.size >= MEMORY_CACHE_MAX) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
}

function safeFilePath(key: string): string {
  const normalized = key.replace(/[^a-zA-Z0-9/_-]/g, '_');
  return path.join(LOCAL_CACHE_DIR, `${normalized}.json.gz`);
}

function blobPathname(key: string): string {
  return `lezarde-tiles/${key}.json.gz`;
}

async function readStreamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks);
}

interface StoredEnvelope<T> {
  cachedAt: number;
  ttlSeconds: number;
  data: T;
}

async function readPersistent<T>(key: string): Promise<T | null> {
  const now = Date.now();

  // L2: Vercel Runtime Cache (ultra-fast regional KV on Vercel)
  const runtimeCache = getRuntimeCacheSafe();
  if (runtimeCache) {
    try {
      const b64 = (await runtimeCache.get(key)) as string | null;
      if (typeof b64 === 'string' && b64.length > 0) {
        const json = gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');
        const parsed = JSON.parse(json) as StoredEnvelope<T>;
        if (parsed && parsed.data !== undefined && now - parsed.cachedAt < parsed.ttlSeconds * 1000) {
          return parsed.data;
        }
      }
    } catch (err) {
      console.warn(`[TileCache] Runtime Cache read failed (${key}):`, err);
    }
  }

  // L3A: Vercel Blob (persistent worldwide storage across all regions & deploys)
  if (HAS_BLOB) {
    try {
      const result = await blobGet(blobPathname(key), { access: BLOB_ACCESS });
      if (result && result.statusCode === 200 && result.stream) {
        const compressed = await readStreamToBuffer(result.stream);
        const parsed = JSON.parse(gunzipSync(compressed).toString('utf8')) as StoredEnvelope<T>;
        if (parsed && parsed.data !== undefined && now - parsed.cachedAt < parsed.ttlSeconds * 1000) {
          // Warm L2 Runtime Cache in background for subsequent regional requests
          if (runtimeCache && compressed.byteLength * 1.35 < RUNTIME_CACHE_MAX_BYTES) {
            const b64 = compressed.toString('base64');
            const remTtl = Math.max(60, Math.round(parsed.ttlSeconds - (now - parsed.cachedAt) / 1000));
            const warm = runtimeCache.set(key, b64, { ttl: remTtl, tags: ['tiles'] }).catch(() => {});
            if (IS_VERCEL) waitUntil(warm);
          }
          return parsed.data;
        }
      }
    } catch (err) {
      // Missing blob throws or returns null depending on access; treat quietly as cache miss
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('not found') && !msg.includes('404')) {
        console.warn(`[TileCache] Blob read failed (${key}):`, msg);
      }
    }
  }

  // L3B: Local filesystem cache (development / `npm start` outside Vercel)
  if (!IS_VERCEL) {
    try {
      const file = safeFilePath(key);
      const compressed = await fs.readFile(file);
      const parsed = JSON.parse(gunzipSync(compressed).toString('utf8')) as StoredEnvelope<T>;
      if (parsed && parsed.data !== undefined && now - parsed.cachedAt < parsed.ttlSeconds * 1000) {
        return parsed.data;
      }
    } catch {
      // Cache miss
    }
  }

  return null;
}

async function writePersistent<T>(key: string, data: T, ttlSeconds: number): Promise<void> {
  const envelope: StoredEnvelope<T> = {
    cachedAt: Date.now(),
    ttlSeconds,
    data,
  };
  const compressed = gzipSync(Buffer.from(JSON.stringify(envelope), 'utf8'), { level: 6 });

  const tasks: Promise<unknown>[] = [];

  const runtimeCache = getRuntimeCacheSafe();
  if (runtimeCache && compressed.byteLength * 1.35 < RUNTIME_CACHE_MAX_BYTES) {
    const b64 = compressed.toString('base64');
    tasks.push(
      runtimeCache
        .set(key, b64, {
          ttl: ttlSeconds,
          tags: ['tiles', key.split('/')[0] ?? 'tiles'],
          name: key,
        })
        .catch((err) => console.warn(`[TileCache] Runtime Cache write failed (${key}):`, err))
    );
  }

  if (HAS_BLOB) {
    tasks.push(
      blobPut(blobPathname(key), compressed, {
        access: BLOB_ACCESS,
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: 'application/gzip',
        cacheControlMaxAge: ttlSeconds,
      }).catch((err) => console.warn(`[TileCache] Blob write failed (${key}):`, err))
    );
  }

  if (!IS_VERCEL) {
    tasks.push(
      (async () => {
        const file = safeFilePath(key);
        await fs.mkdir(path.dirname(file), { recursive: true });
        const tmpFile = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        await fs.writeFile(tmpFile, compressed);
        await fs.rename(tmpFile, file);
      })().catch((err) => console.warn(`[TileCache] Disk write failed (${key}):`, err))
    );
  }

  if (tasks.length === 0) return;

  const all = Promise.all(tasks);
  if (IS_VERCEL) {
    // Keep function alive until persistent cache write completes, while also racing a short
    // await so back-to-back requests (e.g. /api/buildings + /api/routes) see the cached tile immediately.
    waitUntil(all);
    await Promise.race([all, new Promise((r) => setTimeout(r, 350))]);
  } else {
    await all;
  }
}

export async function loadOrBuildCachedTile<T>(
  key: string,
  builder: () => Promise<{ data: T; ttlSeconds: number }>
): Promise<{ value: T; hit: boolean }> {
  const now = Date.now();
  const memHit = getMemory<T>(key, now);
  if (memHit !== null) {
    return { value: memHit, hit: true };
  }

  const inflight = inflightLoads.get(key);
  if (inflight) {
    return (await inflight) as { value: T; hit: boolean };
  }

  const task = (async (): Promise<{ value: T; hit: boolean }> => {
    const persistentHit = await readPersistent<T>(key);
    if (persistentHit !== null) {
      setMemory(key, persistentHit, 60 * 60);
      return { value: persistentHit, hit: true };
    }

    const { data, ttlSeconds } = await builder();
    setMemory(key, data, Math.min(ttlSeconds, 60 * 60));
    await writePersistent(key, data, ttlSeconds);
    return { value: data, hit: false };
  })();

  inflightLoads.set(key, task);
  try {
    return await task;
  } finally {
    inflightLoads.delete(key);
  }
}
