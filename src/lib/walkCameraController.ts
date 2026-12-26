import type * as maplibregl from 'maplibre-gl';

export const ZERO_PADDING = { top: 0, bottom: 0, left: 0, right: 0 } as const;

export type WalkFollowMode = 'chase' | 'north-up';

export interface SavedCameraPose {
  center: maplibregl.LngLat;
  zoom: number;
  pitch: number;
  bearing: number;
}

export function shortestAngleDelta(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

export function leadPoint(
  lat: number,
  lon: number,
  bearingDeg: number,
  meters = 28
): [number, number] {
  const rad = (bearingDeg * Math.PI) / 180;
  const mPerLon = 111319.49 * Math.max(0.05, Math.cos((lat * Math.PI) / 180));
  return [
    lon + (Math.sin(rad) * meters) / mPerLon,
    lat + (Math.cos(rad) * meters) / 111132.92,
  ];
}

export function getWalkCameraPadding(
  kind: 'live' | 'play',
  isMobile: boolean
): maplibregl.PaddingOptions {
  if (kind === 'live') {
    return { top: 72, bottom: 185, left: 16, right: 16 };
  }
  if (isMobile) {
    return { top: 96, bottom: 165, left: 16, right: 16 };
  }
  return { top: 56, bottom: 140, left: 400, right: 32 };
}

/**
 * Resets MapLibre's persistent camera padding to zero while keeping the currently
 * visible viewport center pinned so the map never jumps horizontally/vertically.
 */
export function clearMapPaddingPreservingView(m: maplibregl.Map): void {
  const p = m.getPadding();
  if (!p.top && !p.bottom && !p.left && !p.right) return;
  const rect = m.getCanvas().getBoundingClientRect();
  const visualCenter = m.unproject([rect.width / 2, rect.height / 2]);
  m.jumpTo({ center: visualCenter, padding: { ...ZERO_PADDING } });
}

/**
 * Shared camera follow controller for both Live GPS walk and Play 3D.
 * Contains zero internal RAF loops so Live GPS stays 100% event-driven and battery-safe.
 */
export class WalkCameraController {
  private followActive = true;
  private camLon = 0;
  private camLat = 0;
  private camBearing = 0;
  private camBearingVel = 0;

  isFollowActive(): boolean {
    return this.followActive;
  }

  attachUserGestureRelease(map: maplibregl.Map, onRelease?: () => void): () => void {
    const releaseFollow = (e: { originalEvent?: unknown }) => {
      // Only real user interactions release chase follow; ignore programmatic easeTo/jumpTo events.
      if (e && e.originalEvent) {
        this.followActive = false;
        onRelease?.();
      }
    };
    map.on('dragstart', releaseFollow);
    map.on('rotatestart', releaseFollow);
    map.on('pitchstart', releaseFollow);
    map.on('wheel', releaseFollow);
    return () => {
      map.off('dragstart', releaseFollow);
      map.off('rotatestart', releaseFollow);
      map.off('pitchstart', releaseFollow);
      map.off('wheel', releaseFollow);
    };
  }

  startPlayIntro(
    map: maplibregl.Map,
    opts: {
      lat: number;
      lon: number;
      bearingDeg: number;
      durationMs: number;
      isMobile: boolean;
    }
  ): void {
    const maxPitch = map.getMaxPitch() || 56;
    const targetPitch = Math.max(55, Math.min(58, maxPitch));
    const targetZoom = Math.max(16.6, Math.min(17.0, map.getZoom()));
    const [initLeadLon, initLeadLat] = leadPoint(opts.lat, opts.lon, opts.bearingDeg, 28);

    this.camLon = initLeadLon;
    this.camLat = initLeadLat;
    this.camBearing = opts.bearingDeg;
    this.camBearingVel = 0;
    this.followActive = true;

    map.easeTo({
      center: [initLeadLon, initLeadLat],
      zoom: targetZoom,
      pitch: targetPitch,
      bearing: opts.bearingDeg,
      padding: getWalkCameraPadding('play', opts.isMobile),
      duration: opts.durationMs,
    });
  }

  stepPlayChase(
    map: maplibregl.Map,
    opts: {
      dtSec: number;
      lat: number;
      lon: number;
      targetBearingDeg: number;
      isMobile: boolean;
    }
  ): void {
    if (this.followActive) {
      const omega = 1.65;
      const err = shortestAngleDelta(this.camBearing, opts.targetBearingDeg);
      const accel = err * (omega * omega) - this.camBearingVel * (2 * omega);
      this.camBearingVel = Math.max(-42, Math.min(42, this.camBearingVel + accel * opts.dtSec));
      this.camBearing = (this.camBearing + this.camBearingVel * opts.dtSec + 360) % 360;

      const [leadLon, leadLat] = leadPoint(opts.lat, opts.lon, this.camBearing, 28);
      const followBlend = 1 - Math.exp(-opts.dtSec * 4.2);
      this.camLon += (leadLon - this.camLon) * followBlend;
      this.camLat += (leadLat - this.camLat) * followBlend;

      map.jumpTo({
        center: [this.camLon, this.camLat],
        bearing: this.camBearing,
        padding: getWalkCameraPadding('play', opts.isMobile),
      });
    } else {
      const c = map.getCenter();
      this.camLon = c.lng;
      this.camLat = c.lat;
      this.camBearing = map.getBearing();
      this.camBearingVel = 0;
    }
  }

  applyLiveFix(
    map: maplibregl.Map,
    opts: {
      lat: number;
      lon: number;
      targetBearingDeg: number | null;
      followMode: WalkFollowMode;
      frameZoomPitch: boolean;
      resetBearingToNorth?: boolean;
      isMobile: boolean;
    }
  ): void {
    const padding = getWalkCameraPadding('live', opts.isMobile);
    const maxPitch = map.getMaxPitch() || 56;

    if (opts.followMode === 'chase') {
      const hasBearing = opts.targetBearingDeg !== null && Number.isFinite(opts.targetBearingDeg);
      const bearing = hasBearing ? (opts.targetBearingDeg as number) : map.getBearing();
      const center: [number, number] = hasBearing
        ? leadPoint(opts.lat, opts.lon, bearing, 24)
        : [opts.lon, opts.lat];
      const framing = opts.frameZoomPitch
        ? { zoom: Math.max(map.getZoom(), 16.8), pitch: Math.min(55, maxPitch) }
        : {};
      map.easeTo({ center, bearing, ...framing, padding, duration: 600 });
    } else {
      const framing = opts.frameZoomPitch
        ? { zoom: Math.max(map.getZoom(), 16.8), pitch: Math.min(50, maxPitch) }
        : {};
      const bearingOpt = opts.resetBearingToNorth ? { bearing: 0 } : {};
      map.easeTo({ center: [opts.lon, opts.lat], ...bearingOpt, ...framing, padding, duration: 600 });
    }
  }
}
