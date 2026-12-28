/**
 * Shared rate-limited HTTP client for IGN Géoplateforme WFS (`data.geopf.fr/wfs/ows`).
 * Enforces a global concurrency cap across `BDTOPO_V3:batiment` and `BDTOPO_V3:zone_de_vegetation`,
 * serves queued waiters LIFO (newest viewport tiles first), removes aborted callers immediately
 * from the wait queue, and honors `Retry-After` on HTTP 429/503 with jittered backoff.
 */

const MAX_IGN_CONCURRENCY = 3;
const MIN_DISPATCH_GAP_MS = 35;

interface QueueWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

let activeCount = 0;
let lastDispatchAt = 0;
let globalPauseUntil = 0;
const waitQueue: QueueWaiter[] = [];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('IGN request aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('IGN request aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function acquireSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('IGN request aborted', 'AbortError');
  }

  if (activeCount >= MAX_IGN_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      const waiter: QueueWaiter = { resolve, reject };
      if (signal) {
        const onAbort = () => {
          const idx = waitQueue.indexOf(waiter);
          if (idx >= 0) waitQueue.splice(idx, 1);
          reject(new DOMException('IGN request aborted', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      waitQueue.push(waiter);
    });
  }

  if (signal?.aborted) {
    // Re-wake next waiter if we aborted between wake and resume
    const next = waitQueue.pop();
    if (next) {
      next.cleanup?.();
      next.resolve();
    }
    throw new DOMException('IGN request aborted', 'AbortError');
  }

  activeCount++;

  const now = Date.now();
  const pauseWait = Math.max(0, globalPauseUntil - now);
  const gapWait = Math.max(0, lastDispatchAt + MIN_DISPATCH_GAP_MS - (now + pauseWait));
  const totalWait = pauseWait + gapWait;
  if (totalWait > 0) {
    try {
      await sleep(totalWait, signal);
    } catch (err) {
      releaseSlot();
      throw err;
    }
  }
  lastDispatchAt = Date.now();
}

function releaseSlot(): void {
  activeCount = Math.max(0, activeCount - 1);
  // LIFO: serve the most recent viewport tile ahead of abandoned older pans
  const next = waitQueue.pop();
  if (next) {
    next.cleanup?.();
    next.resolve();
  }
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 0;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs > 0) return Math.min(6000, secs * 1000);
  const dt = Date.parse(header);
  if (Number.isFinite(dt)) return Math.max(0, Math.min(6000, dt - Date.now()));
  return 0;
}

export async function fetchIgnWfsJson<T>(
  url: string,
  opts: { timeoutMs?: number; maxRetries?: number; signal?: AbortSignal } = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 9_000;
  const maxRetries = opts.maxRetries ?? 1;
  const callerSignal = opts.signal;
  let lastErr: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let slotHeld = false;
    let retryDelayMs = 0;
    await acquireSlot(callerSignal);
    slotHeld = true;
    try {
      const fetchSignal = callerSignal
        ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, { signal: fetchSignal });
      if (res.status === 429 || res.status === 503 || res.status === 502) {
        const retryHdr = parseRetryAfterMs(res.headers.get('retry-after'));
        const jitter = 200 + Math.floor(Math.random() * 450);
        const backoff = Math.min(Math.max(retryHdr, (attempt + 1) * 900) + jitter, 3200);
        globalPauseUntil = Math.max(globalPauseUntil, Date.now() + backoff);
        lastErr = new Error(`IGN WFS HTTP ${res.status}`);
        if (attempt < maxRetries) {
          retryDelayMs = backoff;
        } else {
          throw lastErr;
        }
      } else if (!res.ok) {
        throw new Error(`IGN WFS HTTP ${res.status}`);
      } else {
        return (await res.json()) as T;
      }
    } catch (err) {
      if (callerSignal?.aborted) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxRetries && lastErr.name === 'TimeoutError') {
        // Usual answer: 1 to 2 s. A stalled request goes through at once on a second try
        retryDelayMs = 50;
      } else if (attempt < maxRetries && /429|503|502/.test(lastErr.message)) {
        retryDelayMs = Math.min((attempt + 1) * 900 + 250, 3200);
      } else {
        throw lastErr;
      }
    } finally {
      if (slotHeld) {
        slotHeld = false;
        releaseSlot();
      }
    }

    if (retryDelayMs > 0) {
      await sleep(retryDelayMs, callerSignal);
    }
  }

  throw lastErr ?? new Error('IGN WFS request failed');
}
