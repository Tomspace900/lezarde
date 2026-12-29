import type * as maplibregl from 'maplibre-gl';
import type { RouteLoop, SkyCondition, WeatherDay } from '../../shared/types';
import {
  buildSmoothedRoute,
  computeHorizonBearing,
  sampleSmoothedRouteAt,
} from './routeSmoothing';
import { getInstantInTimeZone, getSunPositionClient } from './sun';
import {
  clearMapPaddingPreservingView,
  shortestAngleDelta,
  WalkCameraController,
  ZERO_PADDING,
  type SavedCameraPose,
} from './walkCameraController';
import type { SunEnvironmentParams, WebGLSunLayer } from './webglSunEngine';

export interface PreviewPlayerOptions {
  map: maplibregl.Map;
  sunLayer: WebGLSunLayer | null;
  loop: RouteLoop;
  startDate: string;
  startMinutes: number;
  timeZone: string;
  getSpeed: () => number;
  getWeatherDay: () => WeatherDay | undefined;
  getLatestEnv: () => SunEnvironmentParams;
  isSkyEnabled: () => boolean;
  computeSkySpec: (
    sun: SunEnvironmentParams['sun'],
    skyCondition: SkyCondition,
    sunshineFactor: number
  ) => maplibregl.SkySpecification;
  onMinuteChange?: (minuteOfDay: number) => void;
  onEnd?: () => void;
  prePreviewCameraRef: { current: SavedCameraPose | null };
  previewReturnActiveRef: { current: boolean };
  getSelectedLoopId: () => string | null;
  isMapCurrent: () => boolean;
}

const INTRO_MS = 550;

/**
 * Starts the 60fps accelerated 3D walk flythrough along `loop`, reusing the shared
 * `WalkCameraController`, `WalkerCursor3D`, and live route shadows.
 * Returns a cleanup function that restores environment, cursor, and camera cleanly.
 */
export function startPreviewPlayer(opts: PreviewPlayerOptions): () => void {
  const { map, sunLayer, loop } = opts;
  const smoothed = buildSmoothedRoute(loop);
  const p0 = sampleSmoothedRouteAt(smoothed, 0, 14);
  if (smoothed.points.length < 2 || smoothed.totalLengthM <= 0 || !p0) {
    opts.onEnd?.();
    return () => {};
  }

  const startEpochMs = getInstantInTimeZone(opts.startDate, opts.startMinutes, opts.timeZone).getTime();
  const walkDurationMin = Math.max(5, loop.durationMin);
  const playbackDurationMs = Math.max(18_000, Math.min(36_000, walkDurationMin * 650));
  const isMobile = () => window.matchMedia('(max-width: 767px)').matches;

  sunLayer?.setLiveWalkVisuals(true);
  sunLayer?.setWalkerCursor({
    lat: p0.lat,
    lon: p0.lon,
    bearingDeg: p0.bearingDeg,
    green: p0.green,
  });

  const cameraController = new WalkCameraController();
  const detachGestures = cameraController.attachUserGestureRelease(map);

  const previewLoopId = loop.id;
  if (!opts.previewReturnActiveRef.current || !opts.prePreviewCameraRef.current) {
    opts.prePreviewCameraRef.current = {
      center: map.getCenter(),
      zoom: map.getZoom(),
      pitch: map.getPitch(),
      bearing: map.getBearing(),
    };
  }
  opts.previewReturnActiveRef.current = false;

  const initCamBearing = computeHorizonBearing(smoothed, 0, p0.bearingDeg);
  cameraController.startPlayIntro(map, {
    lat: p0.lat,
    lon: p0.lon,
    bearingDeg: initCamBearing,
    durationMs: INTRO_MS,
    isMobile: isMobile(),
  });

  let rafId: number | null = null;
  let endTimer: number | null = null;
  let startTs = 0;
  let prevTs = 0;
  let lastSkyAt = 0;
  let lastReportedMinute = -1;
  let progress = 0;
  let smoothedBearing = p0.bearingDeg;
  let cancelled = false;

  const tick = (ts: number) => {
    if (cancelled) return;
    if (!startTs) {
      startTs = ts;
      prevTs = ts;
    }
    const elapsedMs = ts - startTs;
    const dtSec = Math.max(0.001, Math.min(0.1, (ts - prevTs) / 1000));
    prevTs = ts;

    if (elapsedMs >= INTRO_MS) {
      progress = Math.min(1, progress + (dtSec * 1000 * opts.getSpeed()) / playbackDurationMs);
    }
    const t = progress;
    const curDist = t * smoothed.totalLengthM;
    const pos = sampleSmoothedRouteAt(smoothed, curDist, 14) ?? p0;

    const rotBlend = 1 - Math.exp(-dtSec * 8);
    smoothedBearing =
      (smoothedBearing + shortestAngleDelta(smoothedBearing, pos.bearingDeg) * rotBlend + 360) % 360;

    const simMinutes = opts.startMinutes + t * walkDurationMin;
    const simDate = new Date(startEpochMs + t * walkDurationMin * 60_000);
    const simSun = getSunPositionClient(simDate, pos.lat, pos.lon);

    const simHour = Math.floor(simMinutes / 60) % 24;
    const daySlot = opts.getWeatherDay()?.hours.find((h) => h.hour === simHour);
    const baseEnv = opts.getLatestEnv();
    const simSky: SkyCondition = !simSun.isDay
      ? 'night'
      : daySlot
        ? daySlot.skyCondition
        : baseEnv.skyCondition;
    const simSF = !simSun.isDay
      ? 0
      : daySlot
        ? daySlot.sunshineFactor
        : baseEnv.sunshineFactor;

    sunLayer?.setEnvironment({
      sun: simSun,
      skyCondition: simSky,
      sunshineFactor: simSF,
      leafAmount: baseEnv.leafAmount,
      isAutumn: baseEnv.isAutumn,
    });
    sunLayer?.setWalkerCursor({
      lat: pos.lat,
      lon: pos.lon,
      bearingDeg: smoothedBearing,
      green: pos.green,
    });

    if (ts - lastSkyAt >= 120) {
      lastSkyAt = ts;
      if (opts.isSkyEnabled()) {
        try {
          map.setSky(opts.computeSkySpec(simSun, simSky, simSF));
        } catch {
          // Ignore transient sky updates
        }
      }
    }

    const intMin = Math.floor(simMinutes);
    if (intMin !== lastReportedMinute) {
      lastReportedMinute = intMin;
      opts.onMinuteChange?.(intMin);
    }

    if (elapsedMs >= INTRO_MS || !cameraController.isFollowActive()) {
      cameraController.stepPlayChase(map, {
        dtSec,
        lat: pos.lat,
        lon: pos.lon,
        targetBearingDeg: computeHorizonBearing(smoothed, curDist, p0.bearingDeg),
        isMobile: isMobile(),
      });
    }

    if (t < 1) {
      rafId = requestAnimationFrame(tick);
    } else {
      endTimer = window.setTimeout(() => {
        endTimer = null;
        if (!cancelled) opts.onEnd?.();
      }, 600);
    }
  };

  rafId = requestAnimationFrame(tick);

  return () => {
    cancelled = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (endTimer !== null) window.clearTimeout(endTimer);
    detachGestures();
    sunLayer?.setWalkerCursor(null);
    sunLayer?.setLiveWalkVisuals(false);
    sunLayer?.setEnvironment(opts.getLatestEnv());
    if (opts.isSkyEnabled()) {
      try {
        const env = opts.getLatestEnv();
        map.setSky(opts.computeSkySpec(env.sun, env.skyCondition, env.sunshineFactor));
      } catch {
        // Ignore if map was already disposed
      }
    }
    if (opts.isMapCurrent()) {
      const switchedLoop = opts.getSelectedLoopId() !== previewLoopId;
      if (switchedLoop) {
        opts.prePreviewCameraRef.current = null;
        opts.previewReturnActiveRef.current = false;
        clearMapPaddingPreservingView(map);
      } else if (cameraController.isFollowActive() && opts.prePreviewCameraRef.current) {
        const saved = opts.prePreviewCameraRef.current;
        opts.previewReturnActiveRef.current = true;
        // Defer past React's passive-effect flush so quality-tier restoration (e.g. map.setMaxPitch(0)
        // when returning to 2D) cannot interrupt this return animation.
        queueMicrotask(() => {
          if (!opts.isMapCurrent() || !opts.previewReturnActiveRef.current) return;
          map.easeTo({
            center: saved.center,
            zoom: saved.zoom,
            pitch: Math.min(saved.pitch, map.getMaxPitch()),
            bearing: saved.bearing,
            padding: { ...ZERO_PADDING },
            duration: 550,
          });
          map.once('moveend', () => {
            if (opts.previewReturnActiveRef.current) {
              opts.previewReturnActiveRef.current = false;
              opts.prePreviewCameraRef.current = null;
            }
          });
        });
      } else {
        opts.prePreviewCameraRef.current = null;
        opts.previewReturnActiveRef.current = false;
        clearMapPaddingPreservingView(map);
      }
    }
  };
}
