import type * as maplibregl from 'maplibre-gl';
import type { SunPosition } from '../../shared/types';
import type { MapQualityTier } from './mapQuality';
import {
  DEFAULT_PERF_DEBUG_OVERRIDES,
  perfTelemetry,
  type PerfDebugOverrides,
} from './perfDebug';

export type AutoTestSuiteId =
  | 'ab-perf'
  | 'zoom-pan'
  | 'tier-switch'
  | 'sun-scrub'
  | 'leaks-health';

export type AutoTestStatus = 'pass' | 'warn' | 'fail';

export interface BenchScenarioDef {
  id: string;
  label: string;
  tier: MapQualityTier;
  overrides: PerfDebugOverrides;
  scrubSun?: boolean;
}

export interface BenchScenarioResult {
  id: string;
  label: string;
  frames: number;
  fpsAvg: number;
  fpsLow1Pct: number;
  frameMedMs: number;
  frameP95Ms: number;
  frameMaxMs: number;
  maplibreRestMs: number;
  threeMainMs: number;
  threeShadowMs: number;
  gpuMs: number | null;
  calls: number;
  tris: number;
  canvasLabel: string;
}

export interface AutoTestSuiteMeta {
  id: AutoTestSuiteId;
  label: string;
  shortDesc: string;
  approxSec: number;
}

export interface AutoTestSuiteResult {
  id: AutoTestSuiteId;
  label: string;
  status: AutoTestStatus;
  durationMs: number;
  summary: string;
  metrics: Record<string, string | number | boolean | null>;
  errors: string[];
  abRows?: BenchScenarioResult[];
}

export interface AutoTestFullReport {
  timestamp: string;
  location: { lat: number; lon: number; zoom: number; pitch: number };
  device: {
    gpu: string;
    userAgent: string;
    viewport: string;
    nativeDpr: number;
  };
  suites: AutoTestSuiteResult[];
}

export interface AutoTestProgress {
  suiteId: AutoTestSuiteId;
  suiteLabel: string;
  stepIndex: number;
  totalSteps: number;
  detail: string;
}

export interface BenchDriver {
  map: maplibregl.Map;
  getQualityTier: () => MapQualityTier;
  setQualityTier: (tier: MapQualityTier) => void;
  getOverrides: () => PerfDebugOverrides;
  setOverrides: (next: PerfDebugOverrides) => void;
  setBenchSun: (sun: SunPosition | null) => void;
}

export const AUTO_TEST_SUITES: readonly AutoTestSuiteMeta[] = [
  {
    id: 'zoom-pan',
    label: 'Stress Dézoom & Tuiles',
    shortDesc: 'Pan 2,2 km à z13.25 + orbite z16.5 · vérifie streaming 3D',
    approxSec: 9,
  },
  {
    id: 'tier-switch',
    label: 'Bascules 3D+ / 3D / 2D',
    shortDesc: 'Cycles rapides + DEM · vérifie 0 écran blanc & 0 reload tuiles',
    approxSec: 8,
  },
  {
    id: 'sun-scrub',
    label: 'Scrub Soleil & Ombres',
    shortDesc: 'Aube → midi → golden → nuit · vérifie RTT MapLibre & shadow pass',
    approxSec: 7,
  },
  {
    id: 'leaks-health',
    label: 'Fuites GPU / RAM & WebGL',
    shortDesc: 'Excursion 4 km + retour · delta geom/tex/heap & erreurs GL',
    approxSec: 8,
  },
  {
    id: 'ab-perf',
    label: 'Benchmark A/B (12 configs)',
    shortDesc: 'Même trajectoire caméra + soleil forcé · isolation goulots',
    approxSec: 32,
  },
];

const d = DEFAULT_PERF_DEBUG_OVERRIDES;

export const BENCH_SCENARIOS: readonly BenchScenarioDef[] = [
  { id: 'baseline-3dp', label: '3D+ Défaut (ref)', tier: '3d-plus', overrides: { ...d } },
  {
    id: 'no-terrain',
    label: '3D+ sans setTerrain',
    tier: '3d-plus',
    overrides: { ...d, enableTerrain3D: false },
  },
  {
    id: 'maplibre-dem-on',
    label: 'MapLibre seul (DEM ON)',
    tier: '3d-plus',
    overrides: { ...d, enable3DEngine: false, enableTerrain3D: true },
  },
  {
    id: 'maplibre-dem-off',
    label: 'MapLibre seul (DEM OFF)',
    tier: '3d-plus',
    overrides: { ...d, enable3DEngine: false, enableTerrain3D: false },
  },
  {
    id: 'dpr-1.5',
    label: '3D+ DPR 1.5×',
    tier: '3d-plus',
    overrides: { ...d, maxPixelRatio: 1.5 },
  },
  {
    id: 'dpr-1.0',
    label: '3D+ DPR 1.0×',
    tier: '3d-plus',
    overrides: { ...d, maxPixelRatio: 1 },
  },
  {
    id: 'shadow-1k-basic-norecv',
    label: '3D+ Ombre 1K Basic + NoRecv',
    tier: '3d-plus',
    overrides: {
      ...d,
      shadowMapSize: 1024,
      shadowFilter: 'basic',
      bldgReceiveShadow: false,
      treeReceiveShadow: false,
    },
  },
  {
    id: 'shadows-off',
    label: '3D+ Ombres OFF',
    tier: '3d-plus',
    overrides: { ...d, enableShadows: false },
  },
  {
    id: 'sky-view-off',
    label: '3D+ Ciel visible OFF',
    tier: '3d-plus',
    overrides: { ...d, enableSkyView: false },
  },
  {
    id: 'geom-lite',
    label: '3D+ Arbres Low + Arêtes/Micro OFF',
    tier: '3d-plus',
    overrides: { ...d, treeDetail: 'low', enableEdges: false, enableMicroCraft: false },
  },
  {
    id: 'sun-scrub',
    label: '3D+ Scrub Soleil Live',
    tier: '3d-plus',
    overrides: { ...d, enableShadowCache: false },
    scrubSun: true,
  },
  { id: 'tier-3d', label: '3D Équilibré (tier 3D)', tier: '3d', overrides: { ...d } },
];

function makeBenchSun(azimuthDeg: number, altitudeDeg = 32): SunPosition {
  const altitude = (altitudeDeg * Math.PI) / 180;
  const azimuth = (azimuthDeg * Math.PI) / 180;
  return {
    altitude,
    altitudeDeg,
    azimuth,
    azimuthDeg,
    sunDir: [Math.sin(azimuth), Math.cos(azimuth)],
    isDay: altitudeDeg > -0.5,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  return percentile(s, 0.5);
}

/** Below ~10 fps over the shortest measure window, percentiles are meaningless (throttled or stalled page) */
const MIN_MEASURED_FRAMES = 22;

function frameCountError(frames: number, label: string): string | null {
  return frames < MIN_MEASURED_FRAMES
    ? `${label} : ${frames} images mesurées (minimum ${MIN_MEASURED_FRAMES}), page ralentie ou bloquée`
    : null;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function nextRaf(): Promise<number> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(resolve);
  });
}

async function waitMs(ms: number, signal: AbortSignal): Promise<boolean> {
  const start = performance.now();
  while (!signal.aborted) {
    const now = await nextRaf();
    if (now - start >= ms) return true;
  }
  return false;
}

function checkGlHealth(map: maplibregl.Map): {
  contextLost: boolean;
  glError: number;
  canvasOk: boolean;
} {
  try {
    const canvas = map.getCanvas();
    const canvasOk = canvas.width > 0 && canvas.height > 0;
    const gl =
      (canvas.getContext('webgl2') as WebGL2RenderingContext | null) ||
      (canvas.getContext('webgl') as WebGLRenderingContext | null);
    if (!gl) return { contextLost: true, glError: -1, canvasOk };
    const contextLost = gl.isContextLost();
    const glError = contextLost ? -1 : gl.getError();
    return { contextLost, glError, canvasOk };
  } catch {
    return { contextLost: false, glError: 0, canvasOk: true };
  }
}

function startErrorCapture(): { stop: () => string[] } {
  const captured: string[] = [];
  const push = (msg: string) => {
    if (captured.length < 30) captured.push(msg.slice(0, 220));
  };

  const onError = (ev: ErrorEvent) => {
    push(`ErrorEvent: ${ev.message || 'unknown'}`);
  };
  const onRejection = (ev: PromiseRejectionEvent) => {
    push(`UnhandledRejection: ${String(ev.reason)}`);
  };
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    push(`console.error: ${args.map((a) => String(a)).join(' ')}`);
    origConsoleError.apply(console, args);
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  return {
    stop: () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      console.error = origConsoleError;
      return captured;
    },
  };
}

function summarizeFrameDeltas(deltas: number[]) {
  const sorted = [...deltas].sort((a, b) => a - b);
  const sum = deltas.reduce((acc, v) => acc + v, 0);
  const avg = deltas.length > 0 ? sum / deltas.length : 0;
  const med = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  const p99 = percentile(sorted, 0.99);
  const max = sorted.length > 0 ? sorted[sorted.length - 1] : 0;
  return {
    frames: deltas.length,
    fpsAvg: avg > 0 ? round1(1000 / avg) : 0,
    fpsLow1Pct: p99 > 0 ? round1(1000 / p99) : 0,
    frameMedMs: round1(med),
    frameP95Ms: round1(p95),
    frameMaxMs: round1(max),
  };
}

async function runAbPerfSuite(
  driver: BenchDriver,
  signal: AbortSignal,
  onProgress: (p: AutoTestProgress) => void
): Promise<AutoTestSuiteResult | null> {
  const suiteStart = performance.now();
  const { map } = driver;
  const origCenter = map.getCenter();
  const baseLat = origCenter.lat;
  const baseLon = origCenter.lng;
  const baseZoom = Math.max(15.2, Math.min(16.6, map.getZoom()));
  const basePitch = Math.max(42, Math.min(54, map.getPitch() < 25 ? 46 : map.getPitch()));
  const baseBearing = map.getBearing();
  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos((baseLat * Math.PI) / 180);

  const WARMUP_MS = 750;
  const MEASURE_MS = 2200;
  const rows: BenchScenarioResult[] = [];
  const errCap = startErrorCapture();

  try {
    driver.setBenchSun(makeBenchSun(155, 32));
    for (let idx = 0; idx < BENCH_SCENARIOS.length; idx++) {
      if (signal.aborted) return null;
      const sc = BENCH_SCENARIOS[idx];
      driver.setQualityTier(sc.tier);
      driver.setOverrides({ ...sc.overrides });
      driver.setBenchSun(makeBenchSun(155, 32));

      map.jumpTo({
        center: [baseLon, baseLat],
        zoom: baseZoom,
        pitch: basePitch,
        bearing: baseBearing,
      });
      await nextRaf();
      await nextRaf();
      if (signal.aborted) return null;

      onProgress({
        suiteId: 'ab-perf',
        suiteLabel: 'Benchmark A/B',
        stepIndex: idx + 1,
        totalSteps: BENCH_SCENARIOS.length,
        detail: sc.label,
      });

      const warmStart = performance.now();
      let prevT = warmStart;
      let measureStart = 0;
      let inMeasure = false;

      const deltas: number[] = [];
      const threeMains: number[] = [];
      const threeShadows: number[] = [];
      const gpus: number[] = [];
      const calls: number[] = [];
      const tris: number[] = [];
      let canvasLabel = '';

      while (!signal.aborted) {
        const now = await nextRaf();
        if (signal.aborted) return null;
        const dt = now - prevT;
        prevT = now;

        if (!inMeasure && now - warmStart >= WARMUP_MS) {
          inMeasure = true;
          measureStart = now;
        }

        const totalElapsed = now - warmStart;
        const cycleT = (totalElapsed / (WARMUP_MS + MEASURE_MS)) * Math.PI * 2;
        map.jumpTo({
          center: [
            baseLon + (Math.sin(cycleT) * 85) / mPerDegLon,
            baseLat + (Math.sin(cycleT * 2) * 55) / mPerDegLat,
          ],
          zoom: baseZoom + Math.sin(cycleT * 1.5) * 0.18,
          pitch: basePitch,
          bearing: baseBearing + Math.sin(cycleT) * 20,
        });

        if (sc.scrubSun) {
          const az = 115 + 120 * (0.5 + 0.5 * Math.sin(cycleT * 1.5));
          driver.setBenchSun(makeBenchSun(az, 26));
        }

        if (inMeasure) {
          if (dt > 1) deltas.push(dt);
          const snap = perfTelemetry.getSnapshot();
          threeMains.push(snap.threeMainMs);
          threeShadows.push(snap.threeShadowMs);
          if (snap.gpuMs !== null && Number.isFinite(snap.gpuMs)) gpus.push(snap.gpuMs);
          calls.push(snap.drawCalls);
          tris.push(snap.triangles);
          canvasLabel = `${snap.canvasWidth}×${snap.canvasHeight}@${snap.effectiveDpr.toFixed(1)}`;
          if (now - measureStart >= MEASURE_MS) break;
        }
      }

      const f = summarizeFrameDeltas(deltas);
      const tMain = median(threeMains);
      const tShadow = median(threeShadows);
      rows.push({
        id: sc.id,
        label: sc.label,
        ...f,
        maplibreRestMs: round1(Math.max(0, f.frameMedMs - tMain - tShadow)),
        threeMainMs: Math.round(tMain * 100) / 100,
        threeShadowMs: Math.round(tShadow * 100) / 100,
        gpuMs: gpus.length > 0 ? round1(median(gpus)) : null,
        calls: Math.round(median(calls)),
        tris: Math.round(median(tris)),
        canvasLabel,
      });
    }

    const errors = errCap.stop();
    for (const r of rows) {
      const frameErr = frameCountError(r.frames, r.label);
      if (frameErr) errors.push(frameErr);
    }
    const base = rows[0];
    const tier3d = rows[rows.length - 1];
    const status: AutoTestStatus =
      errors.length > 0 || (base && base.frameP95Ms > 90)
        ? 'fail'
        : base && base.frameP95Ms > 40
          ? 'warn'
          : 'pass';

    return {
      id: 'ab-perf',
      label: 'Benchmark A/B (12 configs)',
      status,
      durationMs: Math.round(performance.now() - suiteStart),
      summary: base
        ? `3D+ ${base.fpsAvg} fps (P95 ${base.frameP95Ms}ms) · 3D ${tier3d?.fpsAvg ?? '—'} fps`
        : 'Terminé',
      metrics: {
        fps3dPlus: base?.fpsAvg ?? 0,
        p95_3dPlusMs: base?.frameP95Ms ?? 0,
        fps3d: tier3d?.fpsAvg ?? 0,
        p95_3dMs: tier3d?.frameP95Ms ?? 0,
        errors: errors.length,
      },
      errors,
      abRows: rows,
    };
  } catch (err) {
    const errors = errCap.stop();
    errors.push(String(err));
    return null;
  }
}

async function runZoomPanSuite(
  driver: BenchDriver,
  signal: AbortSignal,
  onProgress: (p: AutoTestProgress) => void
): Promise<AutoTestSuiteResult | null> {
  const suiteStart = performance.now();
  const { map } = driver;
  const orig = map.getCenter();
  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos((orig.lat * Math.PI) / 180);
  const errCap = startErrorCapture();

  driver.setQualityTier('3d-plus');
  driver.setOverrides({ ...d });
  driver.setBenchSun(makeBenchSun(155, 32));

  const beforeSnap = perfTelemetry.getSnapshot();
  const deltas: number[] = [];

  // Step 1: Zoom out to z13.25 and pan 2.2 km northeast into a fresh district
  onProgress({
    suiteId: 'zoom-pan',
    suiteLabel: 'Stress Dézoom & Tuiles',
    stepIndex: 1,
    totalSteps: 3,
    detail: 'Pan 2,2 km à z13.25…',
  });
  const targetLat = orig.lat + 1550 / mPerDegLat;
  const targetLon = orig.lng + 1550 / mPerDegLon;

  let prevT = performance.now();
  const panStart = prevT;
  const PAN_MS = 2200;
  while (!signal.aborted) {
    const now = await nextRaf();
    const dt = now - prevT;
    prevT = now;
    if (dt > 1) deltas.push(dt);
    const t = Math.min(1, (now - panStart) / PAN_MS);
    const ease = t * t * (3 - 2 * t);
    map.jumpTo({
      center: [orig.lng + (targetLon - orig.lng) * ease, orig.lat + (targetLat - orig.lat) * ease],
      zoom: 13.25,
      pitch: 46,
      bearing: 25 * ease,
    });
    if (t >= 1) break;
  }
  if (signal.aborted) {
    errCap.stop();
    return null;
  }

  // Trigger moveend settle for viewport tile streaming, then wait up to 3.2s for tiles to arrive
  map.fire('moveend');
  onProgress({
    suiteId: 'zoom-pan',
    suiteLabel: 'Stress Dézoom & Tuiles',
    stepIndex: 2,
    totalSteps: 3,
    detail: 'Attente streaming tuiles z13.25…',
  });
  if (!(await waitMs(3200, signal))) {
    errCap.stop();
    return null;
  }
  const zoomedOutSnap = perfTelemetry.getSnapshot();

  // Step 3: Zoom in to z16.4 and run a 2.4s 180° 3D orbit
  onProgress({
    suiteId: 'zoom-pan',
    suiteLabel: 'Stress Dézoom & Tuiles',
    stepIndex: 3,
    totalSteps: 3,
    detail: 'Orbite 180° à z16.4…',
  });
  prevT = performance.now();
  const orbitStart = prevT;
  const ORBIT_MS = 2400;
  while (!signal.aborted) {
    const now = await nextRaf();
    const dt = now - prevT;
    prevT = now;
    if (dt > 1) deltas.push(dt);
    const t = Math.min(1, (now - orbitStart) / ORBIT_MS);
    map.jumpTo({
      center: [targetLon, targetLat],
      zoom: 13.25 + (16.4 - 13.25) * Math.min(1, t * 2.5),
      pitch: 50,
      bearing: 25 + 180 * t,
    });
    if (t >= 1) break;
  }

  const afterSnap = perfTelemetry.getSnapshot();
  const glHealth = checkGlHealth(map);
  const errors = errCap.stop();
  const f = summarizeFrameDeltas(deltas);
  const frameErr = frameCountError(f.frames, 'Stress Dézoom');
  if (frameErr) errors.push(frameErr);

  const tilesOk = zoomedOutSnap.tilesVisible > 0 && afterSnap.tilesLoaded > 0;
  const status: AutoTestStatus =
    errors.length > 0 || glHealth.contextLost || glHealth.glError !== 0 || !tilesOk
      ? 'fail'
      : f.frameP95Ms > 60 || f.frameMaxMs > 160
        ? 'warn'
        : 'pass';

  return {
    id: 'zoom-pan',
    label: 'Stress Dézoom & Tuiles',
    status,
    durationMs: Math.round(performance.now() - suiteStart),
    summary: `z13.25 vis ${zoomedOutSnap.tilesVisible}/${zoomedOutSnap.tilesLoaded} · ${f.fpsAvg} fps · P95 ${f.frameP95Ms}ms`,
    metrics: {
      tilesBefore: beforeSnap.tilesLoaded,
      tilesZoomOutVis: zoomedOutSnap.tilesVisible,
      tilesZoomOutTot: zoomedOutSnap.tilesLoaded,
      bldgZoomOutVis: zoomedOutSnap.bldgMeshesVisible,
      tilesAfterTot: afterSnap.tilesLoaded,
      fpsAvg: f.fpsAvg,
      fpsLow1Pct: f.fpsLow1Pct,
      p95Ms: f.frameP95Ms,
      maxHitchMs: f.frameMaxMs,
      glError: glHealth.glError,
    },
    errors,
  };
}

async function runTierSwitchSuite(
  driver: BenchDriver,
  signal: AbortSignal,
  onProgress: (p: AutoTestProgress) => void
): Promise<AutoTestSuiteResult | null> {
  const suiteStart = performance.now();
  const { map } = driver;
  const errCap = startErrorCapture();
  const sequence: MapQualityTier[] = ['3d-plus', '3d', '2d', '3d-plus', '3d', '3d-plus'];

  driver.setOverrides({ ...d });
  driver.setBenchSun(makeBenchSun(155, 32));

  const startSnap = perfTelemetry.getSnapshot();
  let maxSwitchMs = 0;
  let zeroReloadViolations = 0;
  let blankCanvasDetected = false;
  let prev3DTiles = startSnap.tilesLoaded;
  let prevTier: MapQualityTier | null = null;

  for (let i = 0; i < sequence.length; i++) {
    if (signal.aborted) {
      errCap.stop();
      return null;
    }
    const tier = sequence[i];
    onProgress({
      suiteId: 'tier-switch',
      suiteLabel: 'Bascules 3D+ / 3D / 2D',
      stepIndex: i + 1,
      totalSteps: sequence.length,
      detail: `Passage en ${tier.toUpperCase()}…`,
    });

    const t0 = performance.now();
    driver.setQualityTier(tier);
    await nextRaf();
    await nextRaf();
    const switchDt = performance.now() - t0;
    if (switchDt > maxSwitchMs) maxSwitchMs = switchDt;

    // Gentle pan for 900ms on each tier
    const c = map.getCenter();
    const panStart = performance.now();
    while (!signal.aborted) {
      const now = await nextRaf();
      const el = now - panStart;
      map.jumpTo({
        center: [c.lng + Math.sin(el / 300) * 0.0004, c.lat],
        bearing: Math.sin(el / 400) * 8,
      });
      if (el >= 900) break;
    }
    if (signal.aborted) {
      errCap.stop();
      return null;
    }

    const snap = perfTelemetry.getSnapshot();
    const glHealth = checkGlHealth(map);
    if (!glHealth.canvasOk || glHealth.contextLost) {
      blankCanvasDetected = true;
    }
    if (
      (prevTier === '3d-plus' && tier === '3d') ||
      (prevTier === '3d' && tier === '3d-plus')
    ) {
      if (prev3DTiles > 0 && snap.tilesLoaded < Math.max(1, Math.floor(prev3DTiles * 0.5))) {
        zeroReloadViolations++;
      }
    }
    if (tier !== '2d') prev3DTiles = snap.tilesLoaded;
    prevTier = tier;
  }

  const endSnap = perfTelemetry.getSnapshot();
  const glHealth = checkGlHealth(map);
  const errors = errCap.stop();
  const deltaGeoms = endSnap.geometries - startSnap.geometries;
  const deltaTexs = endSnap.textures - startSnap.textures;

  const status: AutoTestStatus =
    errors.length > 0 ||
    blankCanvasDetected ||
    glHealth.contextLost ||
    glHealth.glError !== 0 ||
    zeroReloadViolations > 0
      ? 'fail'
      : maxSwitchMs > 180 || deltaTexs > 12
        ? 'warn'
        : 'pass';

  return {
    id: 'tier-switch',
    label: 'Bascules 3D+ / 3D / 2D',
    status,
    durationMs: Math.round(performance.now() - suiteStart),
    summary: `Max switch ${Math.round(maxSwitchMs)}ms · reload=0:${zeroReloadViolations === 0 ? 'OK' : 'KO'} · Δtex ${deltaTexs >= 0 ? '+' : ''}${deltaTexs}`,
    metrics: {
      maxSwitchMs: Math.round(maxSwitchMs),
      zeroReloadViolations,
      blankCanvasDetected,
      deltaGeoms,
      deltaTexs,
      glError: glHealth.glError,
    },
    errors,
  };
}

async function runSunScrubSuite(
  driver: BenchDriver,
  signal: AbortSignal,
  onProgress: (p: AutoTestProgress) => void
): Promise<AutoTestSuiteResult | null> {
  const suiteStart = performance.now();
  const { map } = driver;
  const errCap = startErrorCapture();

  driver.setQualityTier('3d-plus');
  driver.setOverrides({ ...d });

  const deltas: number[] = [];
  const maplibreMs: number[] = [];
  const shadowMs: number[] = [];
  const startSnap = perfTelemetry.getSnapshot();

  const TOTAL_MS = 5500;
  let prevT = performance.now();
  const sweepStart = prevT;
  const baseBearing = map.getBearing();

  while (!signal.aborted) {
    const now = await nextRaf();
    const dt = now - prevT;
    prevT = now;
    if (dt > 1) deltas.push(dt);

    const t = Math.min(1, (now - sweepStart) / TOTAL_MS);
    // Sweep dawn (6°) -> midday (44°) -> golden hour (9°) -> night (-6°)
    let alt = 32;
    let az = 95 + t * 200;
    let phaseLabel = 'Aube';
    if (t < 0.35) {
      alt = 6 + (t / 0.35) * 38;
      phaseLabel = 'Matin → Midi';
    } else if (t < 0.72) {
      alt = 44 - ((t - 0.35) / 0.37) * 36;
      phaseLabel = 'Midi → Golden Hour';
    } else {
      alt = 8 - ((t - 0.72) / 0.28) * 14;
      phaseLabel = 'Crépuscule → Nuit';
    }
    driver.setBenchSun(makeBenchSun(az, alt));
    map.jumpTo({ bearing: baseBearing + Math.sin(t * Math.PI * 2) * 12 });

    onProgress({
      suiteId: 'sun-scrub',
      suiteLabel: 'Scrub Soleil & Ombres',
      stepIndex: Math.min(4, Math.floor(t * 4) + 1),
      totalSteps: 4,
      detail: `${phaseLabel} (${Math.round(alt)}°)`,
    });

    const snap = perfTelemetry.getSnapshot();
    maplibreMs.push(snap.maplibreRestMs);
    shadowMs.push(snap.threeShadowMs);

    if (t >= 1) break;
  }
  if (signal.aborted) {
    errCap.stop();
    return null;
  }

  const endSnap = perfTelemetry.getSnapshot();
  const glHealth = checkGlHealth(map);
  const errors = errCap.stop();
  const f = summarizeFrameDeltas(deltas);
  const frameErr = frameCountError(f.frames, 'Scrub Soleil');
  if (frameErr) errors.push(frameErr);
  const mlMed = round1(median(maplibreMs));
  const shMed = Math.round(median(shadowMs) * 100) / 100;
  const hitsDelta = endSnap.shadowCacheHits - startSnap.shadowCacheHits;
  const missDelta = endSnap.shadowCacheMisses - startSnap.shadowCacheMisses;

  const status: AutoTestStatus =
    errors.length > 0 || glHealth.contextLost || glHealth.glError !== 0
      ? 'fail'
      : f.frameP95Ms > 60 || mlMed > 45
        ? 'warn'
        : 'pass';

  return {
    id: 'sun-scrub',
    label: 'Scrub Soleil & Ombres',
    status,
    durationMs: Math.round(performance.now() - suiteStart),
    summary: `${f.fpsAvg} fps · P95 ${f.frameP95Ms}ms · MapLibre ${mlMed}ms · Shadow ${shMed}ms`,
    metrics: {
      fpsAvg: f.fpsAvg,
      fpsLow1Pct: f.fpsLow1Pct,
      p95Ms: f.frameP95Ms,
      maplibreMedMs: mlMed,
      shadowMedMs: shMed,
      cacheHitsDelta: hitsDelta,
      cacheMissDelta: missDelta,
      glError: glHealth.glError,
    },
    errors,
  };
}

async function runLeaksHealthSuite(
  driver: BenchDriver,
  signal: AbortSignal,
  onProgress: (p: AutoTestProgress) => void
): Promise<AutoTestSuiteResult | null> {
  const suiteStart = performance.now();
  const { map } = driver;
  const orig = map.getCenter();
  const origZoom = map.getZoom();
  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos((orig.lat * Math.PI) / 180);
  const errCap = startErrorCapture();

  driver.setQualityTier('3d-plus');
  driver.setOverrides({ ...d });
  driver.setBenchSun(makeBenchSun(155, 32));
  await waitMs(400, signal);
  if (signal.aborted) {
    errCap.stop();
    return null;
  }

  const baseSnap = perfTelemetry.getSnapshot();
  const waypoints: [number, number][] = [
    [orig.lng + 2200 / mPerDegLon, orig.lat],
    [orig.lng + 2200 / mPerDegLon, orig.lat + 2200 / mPerDegLat],
    [orig.lng - 1800 / mPerDegLon, orig.lat + 1400 / mPerDegLat],
    [orig.lng, orig.lat],
  ];

  for (let i = 0; i < waypoints.length; i++) {
    if (signal.aborted) {
      errCap.stop();
      return null;
    }
    onProgress({
      suiteId: 'leaks-health',
      suiteLabel: 'Fuites GPU / RAM & WebGL',
      stepIndex: i + 1,
      totalSteps: waypoints.length,
      detail: i < waypoints.length - 1 ? `Excursion étape ${i + 1}/3…` : 'Retour origine + audit…',
    });
    const from = map.getCenter();
    const [tLon, tLat] = waypoints[i];
    const legStart = performance.now();
    const LEG_MS = 1400;
    while (!signal.aborted) {
      const now = await nextRaf();
      const t = Math.min(1, (now - legStart) / LEG_MS);
      map.jumpTo({
        center: [from.lng + (tLon - from.lng) * t, from.lat + (tLat - from.lat) * t],
        zoom: Math.max(14.8, Math.min(16.0, origZoom)),
        pitch: 46,
      });
      if (t >= 1) break;
    }
    map.fire('moveend');
    await waitMs(350, signal);
  }
  if (signal.aborted) {
    errCap.stop();
    return null;
  }

  await waitMs(700, signal);
  const endSnap = perfTelemetry.getSnapshot();
  const glHealth = checkGlHealth(map);
  const errors = errCap.stop();

  const deltaGeoms = endSnap.geometries - baseSnap.geometries;
  const deltaTexs = endSnap.textures - baseSnap.textures;
  const deltaHeapMB =
    baseSnap.jsHeapMB !== null && endSnap.jsHeapMB !== null
      ? round1(endSnap.jsHeapMB - baseSnap.jsHeapMB)
      : null;

  const status: AutoTestStatus =
    errors.length > 0 ||
    glHealth.contextLost ||
    glHealth.glError !== 0 ||
    !glHealth.canvasOk ||
    deltaTexs > 24 ||
    endSnap.tilesLoaded > 90
      ? 'fail'
      : deltaGeoms > 300 || (deltaHeapMB !== null && deltaHeapMB > 90)
        ? 'warn'
        : 'pass';

  return {
    id: 'leaks-health',
    label: 'Fuites GPU / RAM & WebGL',
    status,
    durationMs: Math.round(performance.now() - suiteStart),
    summary: `GL=${glHealth.glError} · Δgeom ${deltaGeoms >= 0 ? '+' : ''}${deltaGeoms} · Δtex ${deltaTexs >= 0 ? '+' : ''}${deltaTexs} · Tiles ${endSnap.tilesLoaded}`,
    metrics: {
      glError: glHealth.glError,
      contextLost: glHealth.contextLost,
      canvasOk: glHealth.canvasOk,
      geomsBefore: baseSnap.geometries,
      geomsAfter: endSnap.geometries,
      deltaGeoms,
      texsBefore: baseSnap.textures,
      texsAfter: endSnap.textures,
      deltaTexs,
      tilesAfter: endSnap.tilesLoaded,
      heapBeforeMB: baseSnap.jsHeapMB,
      heapAfterMB: endSnap.jsHeapMB,
      deltaHeapMB,
    },
    errors,
  };
}

export async function runAutoTestSuites(
  suiteIds: AutoTestSuiteId[],
  driver: BenchDriver,
  signal: AbortSignal,
  onProgress: (p: AutoTestProgress) => void,
  onSuiteComplete?: (res: AutoTestSuiteResult) => void
): Promise<AutoTestFullReport | null> {
  const { map } = driver;
  const origCenter = map.getCenter();
  const origZoom = map.getZoom();
  const origPitch = map.getPitch();
  const origBearing = map.getBearing();
  const origTier = driver.getQualityTier();
  const origOverrides = { ...driver.getOverrides() };

  const suites: AutoTestSuiteResult[] = [];
  try {
    for (const id of suiteIds) {
      if (signal.aborted) return null;
      let res: AutoTestSuiteResult | null = null;
      if (id === 'ab-perf') res = await runAbPerfSuite(driver, signal, onProgress);
      else if (id === 'zoom-pan') res = await runZoomPanSuite(driver, signal, onProgress);
      else if (id === 'tier-switch') res = await runTierSwitchSuite(driver, signal, onProgress);
      else if (id === 'sun-scrub') res = await runSunScrubSuite(driver, signal, onProgress);
      else if (id === 'leaks-health') res = await runLeaksHealthSuite(driver, signal, onProgress);

      if (!res || signal.aborted) return null;
      suites.push(res);
      onSuiteComplete?.(res);

      // Restore anchor cleanly between suites
      map.jumpTo({
        center: [origCenter.lng, origCenter.lat],
        zoom: origZoom,
        pitch: origPitch,
        bearing: origBearing,
      });
    }

    const snapFinal = perfTelemetry.getSnapshot();
    return {
      timestamp: new Date().toISOString(),
      location: {
        lat: Number(origCenter.lat.toFixed(5)),
        lon: Number(origCenter.lng.toFixed(5)),
        zoom: Number(origZoom.toFixed(2)),
        pitch: Math.round(origPitch),
      },
      device: {
        gpu: snapFinal.webglRenderer,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
        viewport:
          typeof window !== 'undefined' ? `${window.innerWidth}×${window.innerHeight}` : '0×0',
        nativeDpr: snapFinal.nativeDpr,
      },
      suites,
    };
  } finally {
    driver.setBenchSun(null);
    driver.setQualityTier(origTier);
    driver.setOverrides(origOverrides);
    map.jumpTo({
      center: [origCenter.lng, origCenter.lat],
      zoom: origZoom,
      pitch: origPitch,
      bearing: origBearing,
    });
  }
}

export function formatAutoTestMarkdown(report: AutoTestFullReport): string {
  const lines: string[] = [
    `### Auto-Tests Lézarde (${report.timestamp})`,
    `- **GPU**: ${report.device.gpu}`,
    `- **Viewport**: ${report.device.viewport} (native DPR ${report.device.nativeDpr})`,
    `- **Lieu**: ${report.location.lat}, ${report.location.lon} (z${report.location.zoom}, p${report.location.pitch}°)`,
    `- **UA**: ${report.device.userAgent}`,
    '',
    '| Suite | Statut | Durée | Résumé | Erreurs |',
    '|---|---|---:|---|---:|',
  ];

  for (const s of report.suites) {
    lines.push(
      `| ${s.label} | ${s.status.toUpperCase()} | ${(s.durationMs / 1000).toFixed(1)}s | ${s.summary} | ${s.errors.length} |`
    );
  }

  for (const s of report.suites) {
    if (s.abRows && s.abRows.length > 0) {
      const base = s.abRows[0];
      lines.push(
        '',
        '#### Détail Benchmark A/B (12 configs)',
        '| Scénario | FPS moy | 1% low | Med ms | P95 ms | Max ms | Δ P95 | MapLibre | Three | Shadow | GPU | Calls/Tris | Canvas |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|'
      );
      for (const r of s.abRows) {
        const deltaP95 =
          base && base.frameP95Ms > 0
            ? `${r.frameP95Ms - base.frameP95Ms >= 0 ? '+' : ''}${(r.frameP95Ms - base.frameP95Ms).toFixed(1)}ms`
            : '—';
        const trisStr =
          r.tris >= 1_000_000
            ? `${(r.tris / 1_000_000).toFixed(2)}M`
            : r.tris >= 1000
              ? `${(r.tris / 1000).toFixed(0)}k`
              : String(r.tris);
        lines.push(
          `| ${r.label} | ${r.fpsAvg.toFixed(1)} | ${r.fpsLow1Pct.toFixed(1)} | ${r.frameMedMs.toFixed(1)} | ${r.frameP95Ms.toFixed(1)} | ${r.frameMaxMs.toFixed(1)} | ${deltaP95} | ${r.maplibreRestMs.toFixed(1)}ms | ${r.threeMainMs.toFixed(2)}ms | ${r.threeShadowMs.toFixed(2)}ms | ${r.gpuMs !== null ? `${r.gpuMs.toFixed(1)}ms` : 'n/a'} | ${r.calls}/${trisStr} | ${r.canvasLabel} |`
        );
      }
    } else {
      lines.push('', `#### ${s.label}`, '```json', JSON.stringify({ status: s.status, metrics: s.metrics, errors: s.errors }, null, 2), '```');
    }
  }

  return lines.join('\n');
}
