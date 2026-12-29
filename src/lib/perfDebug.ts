import type { MapQualityTier } from './mapQuality';

export const PERF_DEBUG_STORAGE_KEY = 'lezarde:perf-debug:v1';

/**
 * Enables the temporary Auto-Test overlay & debug hooks ONLY on localhost, private LAN IPs
 * (for local Wi-Fi phone testing), or when explicitly requested via `?debug=1` — never in prod.
 */
export function isPerfDebugEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const { hostname, search } = window.location;
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '[::1]' ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
    ) {
      return true;
    }
    return new URLSearchParams(search).get('debug') === '1';
  } catch {
    return false;
  }
}

export type ShadowFilterMode = 'pcf' | 'pcf-soft' | 'basic';
export type TreeDetailMode = 'auto' | 'low' | 'high';
export type TreeDensityScale = 1 | 0.5 | 0.25;
export type ShadowMapSizeOverride = 'auto' | 512 | 1024 | 2048 | 4096;
export type MaxPixelRatioOverride = 'auto' | 1 | 1.5 | 2 | 3;
export type RenderRadiusOverride = 'auto' | 600 | 900 | 1200 | 1600 | 2000;
export type ShadowRadiusOverride = 'auto' | 400 | 650 | 950 | 1250;
export type MaxTilePoolOverride = 'auto' | 16 | 28 | 40 | 56;

export interface PerfDebugOverrides {
  // MapLibre & Canvas
  enableTerrain3D: 'auto' | boolean;
  enableHillshade: 'auto' | boolean;
  enableSky: 'auto' | boolean;
  maxPixelRatio: MaxPixelRatioOverride;
  antialias: 'auto' | boolean;

  // Three.js Engine & Shadow Pipeline
  enable3DEngine: boolean;
  enableShadows: boolean;
  shadowMapSize: ShadowMapSizeOverride;
  shadowFilter: ShadowFilterMode;
  enableShadowCache: boolean;
  enableShadowPlane: boolean;
  enableSkyView: boolean;
  bldgCastShadow: boolean;
  bldgReceiveShadow: 'auto' | boolean;
  treeCastShadow: boolean;
  treeReceiveShadow: 'auto' | boolean;
  terrainCastShadow: 'auto' | boolean;

  // Geometry, Shaders & Culling
  enableBuildings: boolean;
  enableEdges: 'auto' | boolean;
  enableMicroCraft: boolean;
  enableTrees: boolean;
  treeDetail: TreeDetailMode;
  treeDensity: TreeDensityScale;
  enableRoute3D: boolean;
  enableFrustumCulling: boolean;

  // Distance & Tile Pool Budget
  renderRadiusM: RenderRadiusOverride;
  shadowRadiusM: ShadowRadiusOverride;
  maxTilePool: MaxTilePoolOverride;
}

export const DEFAULT_PERF_DEBUG_OVERRIDES: PerfDebugOverrides = {
  enableTerrain3D: 'auto',
  enableHillshade: 'auto',
  enableSky: 'auto',
  maxPixelRatio: 'auto',
  antialias: 'auto',

  enable3DEngine: true,
  enableShadows: true,
  shadowMapSize: 'auto',
  shadowFilter: 'pcf',
  enableShadowCache: true,
  enableShadowPlane: true,
  enableSkyView: true,
  bldgCastShadow: true,
  bldgReceiveShadow: 'auto',
  treeCastShadow: true,
  treeReceiveShadow: 'auto',
  terrainCastShadow: 'auto',

  enableBuildings: true,
  enableEdges: 'auto',
  enableMicroCraft: true,
  enableTrees: true,
  treeDetail: 'auto',
  treeDensity: 1,
  enableRoute3D: true,
  enableFrustumCulling: true,

  renderRadiusM: 'auto',
  shadowRadiusM: 'auto',
  maxTilePool: 'auto',
};

function sanitizeAutoBool(v: unknown, fallback: 'auto' | boolean): 'auto' | boolean {
  if (v === 'auto' || typeof v === 'boolean') return v;
  return fallback;
}

function sanitizeBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function sanitizeChoice<T>(v: unknown, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly unknown[]).includes(v) ? (v as T) : fallback;
}

export function loadPerfDebugOverrides(): PerfDebugOverrides {
  if (typeof window === 'undefined') return { ...DEFAULT_PERF_DEBUG_OVERRIDES };
  try {
    const raw = window.localStorage.getItem(PERF_DEBUG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PERF_DEBUG_OVERRIDES };
    const p = JSON.parse(raw) as Partial<Record<keyof PerfDebugOverrides, unknown>> | null;
    if (!p || typeof p !== 'object') return { ...DEFAULT_PERF_DEBUG_OVERRIDES };
    const d = DEFAULT_PERF_DEBUG_OVERRIDES;
    return {
      enableTerrain3D: sanitizeAutoBool(p.enableTerrain3D, d.enableTerrain3D),
      enableHillshade: sanitizeAutoBool(p.enableHillshade, d.enableHillshade),
      enableSky: sanitizeAutoBool(p.enableSky, d.enableSky),
      maxPixelRatio: sanitizeChoice(p.maxPixelRatio, ['auto', 1, 1.5, 2, 3] as const, d.maxPixelRatio),
      antialias: sanitizeAutoBool(p.antialias, d.antialias),

      enable3DEngine: sanitizeBool(p.enable3DEngine, d.enable3DEngine),
      enableShadows: sanitizeBool(p.enableShadows, d.enableShadows),
      shadowMapSize: sanitizeChoice(p.shadowMapSize, ['auto', 512, 1024, 2048, 4096] as const, d.shadowMapSize),
      shadowFilter: sanitizeChoice(p.shadowFilter, ['pcf', 'pcf-soft', 'basic'] as const, d.shadowFilter),
      enableShadowCache: sanitizeBool(p.enableShadowCache, d.enableShadowCache),
      enableShadowPlane: sanitizeBool(p.enableShadowPlane, d.enableShadowPlane),
      enableSkyView: sanitizeBool(p.enableSkyView, d.enableSkyView),
      bldgCastShadow: sanitizeBool(p.bldgCastShadow, d.bldgCastShadow),
      bldgReceiveShadow: sanitizeAutoBool(p.bldgReceiveShadow, d.bldgReceiveShadow),
      treeCastShadow: sanitizeBool(p.treeCastShadow, d.treeCastShadow),
      treeReceiveShadow: sanitizeAutoBool(p.treeReceiveShadow, d.treeReceiveShadow),
      terrainCastShadow: sanitizeAutoBool(p.terrainCastShadow, d.terrainCastShadow),

      enableBuildings: sanitizeBool(p.enableBuildings, d.enableBuildings),
      enableEdges: sanitizeAutoBool(p.enableEdges, d.enableEdges),
      enableMicroCraft: sanitizeBool(p.enableMicroCraft, d.enableMicroCraft),
      enableTrees: sanitizeBool(p.enableTrees, d.enableTrees),
      treeDetail: sanitizeChoice(p.treeDetail, ['auto', 'low', 'high'] as const, d.treeDetail),
      treeDensity: sanitizeChoice(p.treeDensity, [1, 0.5, 0.25] as const, d.treeDensity),
      enableRoute3D: sanitizeBool(p.enableRoute3D, d.enableRoute3D),
      enableFrustumCulling: sanitizeBool(p.enableFrustumCulling, d.enableFrustumCulling),

      renderRadiusM: sanitizeChoice(p.renderRadiusM, ['auto', 600, 900, 1200, 1600, 2000] as const, d.renderRadiusM),
      shadowRadiusM: sanitizeChoice(p.shadowRadiusM, ['auto', 400, 650, 950, 1250] as const, d.shadowRadiusM),
      maxTilePool: sanitizeChoice(p.maxTilePool, ['auto', 16, 28, 40, 56] as const, d.maxTilePool),
    };
  } catch {
    return { ...DEFAULT_PERF_DEBUG_OVERRIDES };
  }
}

export function savePerfDebugOverrides(overrides: PerfDebugOverrides): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PERF_DEBUG_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // Ignore storage quota/private-mode errors
  }
}

export function countActiveOverrides(overrides: PerfDebugOverrides): number {
  let count = 0;
  const keys = Object.keys(DEFAULT_PERF_DEBUG_OVERRIDES) as (keyof PerfDebugOverrides)[];
  for (const k of keys) {
    if (overrides[k] !== DEFAULT_PERF_DEBUG_OVERRIDES[k]) count++;
  }
  return count;
}

export interface PerfTelemetrySnapshot {
  fps: number;
  fpsLow: number;
  frameMs: number;
  frameP95Ms: number;
  frameHistoryMs: number[];
  threeTotalMs: number;
  threeShadowMs: number;
  threeCullMs: number;
  threeMainMs: number;
  maplibreRestMs: number;
  gpuMs: number | null;

  drawCalls: number;
  triangles: number;
  programs: number;
  geometries: number;
  textures: number;

  tilesLoaded: number;
  tilesVisible: number;
  tilesInShadow: number;

  bldgMeshesVisible: number;
  treeMeshesVisible: number;
  treeShadowMeshesVisible: number;
  terrainMeshesVisible: number;

  shadowMapSize: number;
  shadowCacheHits: number;
  shadowCacheMisses: number;
  shadowCacheEntries: number;

  canvasWidth: number;
  canvasHeight: number;
  effectiveDpr: number;
  nativeDpr: number;
  webglRenderer: string;

  terrainActive: boolean;
  qualityTier: MapQualityTier;
  zoom: number;
  pitch: number;
  jsHeapMB: number | null;
}

export interface ThreeFrameSample {
  totalMs: number;
  shadowMs: number;
  cullMs: number;
  mainMs: number;
  drawCalls: number;
  triangles: number;
  programs: number;
  geometries: number;
  textures: number;
  tilesLoaded: number;
  tilesVisible: number;
  tilesInShadow: number;
  bldgMeshesVisible: number;
  treeMeshesVisible: number;
  treeShadowMeshesVisible: number;
  terrainMeshesVisible: number;
  shadowMapSize: number;
  shadowCacheHits: number;
  shadowCacheMisses: number;
  shadowCacheEntries: number;
  canvasWidth: number;
  canvasHeight: number;
  effectiveDpr: number;
  terrainActive: boolean;
  qualityTier: MapQualityTier;
  zoom: number;
  pitch: number;
}

type TelemetryListener = (snap: PerfTelemetrySnapshot) => void;

const FRAME_WINDOW = 60;
const HISTORY_LEN = 36;
const EMIT_INTERVAL_MS = 250;

class PerfTelemetryCollector {
  private listeners = new Set<TelemetryListener>();
  private rafId: number | null = null;
  private emitTimerId: number | null = null;
  private lastRafTs = 0;
  private expanded = false;

  private readonly frameDeltas = new Float64Array(FRAME_WINDOW);
  private frameWriteIdx = 0;
  private frameCount = 0;

  private threeTotalEma = 0;
  private threeShadowEma = 0;
  private threeCullEma = 0;
  private threeMainEma = 0;
  private gpuMsEma: number | null = null;
  private lastThreeSampleTs = 0;
  private webglRenderer = '';

  private latest: Omit<
    PerfTelemetrySnapshot,
    | 'fps'
    | 'fpsLow'
    | 'frameMs'
    | 'frameP95Ms'
    | 'frameHistoryMs'
    | 'threeTotalMs'
    | 'threeShadowMs'
    | 'threeCullMs'
    | 'threeMainMs'
    | 'maplibreRestMs'
    | 'gpuMs'
    | 'nativeDpr'
    | 'webglRenderer'
    | 'jsHeapMB'
  > = {
    drawCalls: 0,
    triangles: 0,
    programs: 0,
    geometries: 0,
    textures: 0,
    tilesLoaded: 0,
    tilesVisible: 0,
    tilesInShadow: 0,
    bldgMeshesVisible: 0,
    treeMeshesVisible: 0,
    treeShadowMeshesVisible: 0,
    terrainMeshesVisible: 0,
    shadowMapSize: 0,
    shadowCacheHits: 0,
    shadowCacheMisses: 0,
    shadowCacheEntries: 0,
    canvasWidth: 0,
    canvasHeight: 0,
    effectiveDpr: 1,
    terrainActive: false,
    qualityTier: '3d-plus',
    zoom: 15.6,
    pitch: 46,
  };

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    if (!expanded) {
      this.gpuMsEma = null;
    }
  }

  isGpuTimingWanted(): boolean {
    return this.expanded && this.listeners.size > 0;
  }

  isActive(): boolean {
    return this.listeners.size > 0;
  }

  setGlRenderer(renderer: string): void {
    this.webglRenderer = renderer;
  }

  recordGpuMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || ms > 500) return;
    this.gpuMsEma = this.gpuMsEma === null ? ms : this.gpuMsEma * 0.8 + ms * 0.2;
  }

  recordThreeFrame(sample: ThreeFrameSample): void {
    const now = performance.now();
    const fresh = now - this.lastThreeSampleTs > 800;
    const alpha = fresh ? 1.0 : 0.22;
    this.threeTotalEma = this.threeTotalEma * (1 - alpha) + sample.totalMs * alpha;
    this.threeCullEma = this.threeCullEma * (1 - alpha) + sample.cullMs * alpha;
    this.threeMainEma = this.threeMainEma * (1 - alpha) + sample.mainMs * alpha;
    // Keep shadow pass EMA responsive: decay gently when 0, jump quickly when shadow renders
    if (sample.shadowMs > 0) {
      this.threeShadowEma =
        this.threeShadowEma < 0.05
          ? sample.shadowMs
          : this.threeShadowEma * 0.65 + sample.shadowMs * 0.35;
    } else {
      this.threeShadowEma *= 0.92;
      if (this.threeShadowEma < 0.01) this.threeShadowEma = 0;
    }
    this.lastThreeSampleTs = now;

    this.latest = {
      drawCalls: sample.drawCalls,
      triangles: sample.triangles,
      programs: sample.programs,
      geometries: sample.geometries,
      textures: sample.textures,
      tilesLoaded: sample.tilesLoaded,
      tilesVisible: sample.tilesVisible,
      tilesInShadow: sample.tilesInShadow,
      bldgMeshesVisible: sample.bldgMeshesVisible,
      treeMeshesVisible: sample.treeMeshesVisible,
      treeShadowMeshesVisible: sample.treeShadowMeshesVisible,
      terrainMeshesVisible: sample.terrainMeshesVisible,
      shadowMapSize: sample.shadowMapSize,
      shadowCacheHits: sample.shadowCacheHits,
      shadowCacheMisses: sample.shadowCacheMisses,
      shadowCacheEntries: sample.shadowCacheEntries,
      canvasWidth: sample.canvasWidth,
      canvasHeight: sample.canvasHeight,
      effectiveDpr: sample.effectiveDpr,
      terrainActive: sample.terrainActive,
      qualityTier: sample.qualityTier,
      zoom: sample.zoom,
      pitch: sample.pitch,
    };
  }

  private readonly tickRaf = (ts: number): void => {
    if (this.listeners.size === 0) {
      this.rafId = null;
      return;
    }
    if (this.lastRafTs > 0) {
      const dt = ts - this.lastRafTs;
      // Filter background-tab pauses (> 500ms)
      if (dt > 0.5 && dt < 500) {
        this.frameDeltas[this.frameWriteIdx] = dt;
        this.frameWriteIdx = (this.frameWriteIdx + 1) % FRAME_WINDOW;
        if (this.frameCount < FRAME_WINDOW) this.frameCount++;
      }
    }
    this.lastRafTs = ts;
    this.rafId = window.requestAnimationFrame(this.tickRaf);
  };

  private startLoops(): void {
    if (typeof window === 'undefined') return;
    if (this.rafId === null) {
      this.lastRafTs = 0;
      this.rafId = window.requestAnimationFrame(this.tickRaf);
    }
    if (this.emitTimerId === null) {
      this.emitTimerId = window.setInterval(() => {
        if (this.listeners.size === 0) return;
        const snap = this.getSnapshot();
        for (const fn of this.listeners) fn(snap);
      }, EMIT_INTERVAL_MS);
    }
  }

  private stopLoops(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.emitTimerId !== null) {
      window.clearInterval(this.emitTimerId);
      this.emitTimerId = null;
    }
  }

  subscribe(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      this.startLoops();
    }
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stopLoops();
      }
    };
  }

  getSnapshot(): PerfTelemetrySnapshot {
    const n = this.frameCount;
    let sum = 0;
    let worstDt = 16.67;
    const sorted: number[] = [];
    const history: number[] = [];

    if (n > 0) {
      for (let i = 0; i < n; i++) {
        const dt = this.frameDeltas[i];
        sum += dt;
        if (dt > worstDt) worstDt = dt;
        sorted.push(dt);
      }
      sorted.sort((a, b) => a - b);

      const histCount = Math.min(HISTORY_LEN, n);
      for (let i = 0; i < histCount; i++) {
        const idx = (this.frameWriteIdx - histCount + i + FRAME_WINDOW) % FRAME_WINDOW;
        history.push(Math.round(this.frameDeltas[idx] * 10) / 10);
      }
    }

    const avgMs = n > 0 ? sum / n : 16.67;
    const p95Ms = n > 0 ? sorted[Math.min(n - 1, Math.floor(n * 0.95))] : 16.67;
    const fps = Math.min(240, Math.round(1000 / Math.max(1, avgMs)));
    const fpsLow = Math.min(fps, Math.round(1000 / Math.max(1, worstDt)));

    const threeTotal = Math.round(this.threeTotalEma * 100) / 100;
    const threeShadow = Math.round(this.threeShadowEma * 100) / 100;
    const threeCull = Math.round(this.threeCullEma * 100) / 100;
    const threeMain = Math.round(this.threeMainEma * 100) / 100;
    const maplibreRest = Math.round(Math.max(0, avgMs - threeTotal) * 100) / 100;

    const perfMem = (
      performance as Performance & { memory?: { usedJSHeapSize?: number } }
    ).memory;
    const jsHeapMB =
      perfMem && typeof perfMem.usedJSHeapSize === 'number'
        ? Math.round((perfMem.usedJSHeapSize / (1024 * 1024)) * 10) / 10
        : null;

    return {
      fps,
      fpsLow,
      frameMs: Math.round(avgMs * 10) / 10,
      frameP95Ms: Math.round(p95Ms * 10) / 10,
      frameHistoryMs: history,
      threeTotalMs: threeTotal,
      threeShadowMs: threeShadow,
      threeCullMs: threeCull,
      threeMainMs: threeMain,
      maplibreRestMs: maplibreRest,
      gpuMs: this.gpuMsEma !== null ? Math.round(this.gpuMsEma * 100) / 100 : null,
      ...this.latest,
      nativeDpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      webglRenderer: this.webglRenderer,
      jsHeapMB,
    };
  }

  buildReportJson(overrides: PerfDebugOverrides): string {
    const snap = this.getSnapshot();
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    const devMem = (nav as (Navigator & { deviceMemory?: number }) | undefined)?.deviceMemory ?? null;
    const report = {
      timestamp: new Date().toISOString(),
      device: {
        userAgent: nav?.userAgent ?? '',
        hardwareConcurrency: nav?.hardwareConcurrency ?? null,
        deviceMemoryGB: devMem,
        screen:
          typeof window !== 'undefined'
            ? `${window.screen.width}x${window.screen.height}`
            : '',
        viewport:
          typeof window !== 'undefined'
            ? `${window.innerWidth}x${window.innerHeight}`
            : '',
        nativeDpr: snap.nativeDpr,
        webglRenderer: snap.webglRenderer || 'unknown',
      },
      telemetry: snap,
      overrides,
    };
    return JSON.stringify(report, null, 2);
  }
}

export const perfTelemetry = new PerfTelemetryCollector();

/**
 * Unregisters all Service Workers, purges all CacheStorage caches,
 * preserves `localStorage` (including perf debug overrides), and forces a clean reload.
 */
export async function performHardRefresh(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
    }
  } catch {
    // Ignore SW errors
  }
  try {
    if ('caches' in window) {
      const keys = await window.caches.keys();
      await Promise.all(keys.map((k) => window.caches.delete(k).catch(() => false)));
    }
  } catch {
    // Ignore CacheStorage errors
  }
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('_hr', String(Date.now()));
    window.location.replace(url.toString());
  } catch {
    window.location.reload();
  }
}
