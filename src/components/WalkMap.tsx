import { useEffect, useImperativeHandle, useRef, useState, forwardRef } from 'react';
import maplibregl from 'maplibre-gl';
import type {
  BuildingsPack,
  BuildingsTilePack,
  LatLon,
  RouteLoop,
  RouteMode,
  SkyCondition,
  StartPoint,
  SunPosition,
} from '../../shared/types';
import { createWebGLSunLayer, type SunEnvironmentParams, type WebGLSunLayer } from '../lib/webglSunEngine';
import { QUALITY_PRESETS, type MapQualityTier } from '../lib/mapQuality';
import {
  DEFAULT_PERF_DEBUG_OVERRIDES,
  isPerfDebugEnabled,
  type PerfDebugOverrides,
} from '../lib/perfDebug';
import { buildMapLibreSmoothRoute } from '../lib/routeSmoothing';
import { ZOOM_3D_FULL, ZOOM_3D_MIN } from '../lib/tileMath';
import { DEST_FLAG_SVG, START_PIN_SVG, STOP_MARKER_SVGS, SUN_MARKER_SVG } from './Icons';

const MAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';

export interface WalkMapHandle {
  fitActiveRoute: () => void;
  flyToPoint: (lat: number, lon: number, zoom?: number) => void;
  resetNorth: () => void;
  setBuildingFocus: (center: LatLon, radiusMeters: number, minBoundsSpanMeters?: number) => void;
  upsertBuildingTile: (pack: BuildingsTilePack) => void;
  fetchAndUpsertBuildingTile: (tileKey: string, url: string, signal?: AbortSignal) => Promise<boolean>;
  hasBuildingTile: (tileKey: string) => boolean;
  getMapInstance: () => maplibregl.Map | null;
}

export interface MapPickedLocation {
  lat: number;
  lon: number;
  x: number;
  y: number;
}

export interface MapViewportState {
  center: LatLon;
  lookAhead: LatLon;
  zoom: number;
  radiusMeters: number;
}

export interface MapCameraState {
  center: LatLon;
  zoom: number;
  pitch: number;
  bearing: number;
}

interface WalkMapProps {
  /** Camera to resume from when the map is rebuilt after a WebGL context loss */
  initialCamera?: MapCameraState | null;
  mode: RouteMode;
  qualityTier: MapQualityTier;
  perfDebugOverrides?: PerfDebugOverrides;
  start: StartPoint;
  isStartGps?: boolean;
  destination: StartPoint | null;
  pickedPoint: MapPickedLocation | null;
  buildingsPack?: BuildingsPack | null;
  sun: SunPosition;
  hasDirectSun?: boolean;
  skyCondition?: SkyCondition;
  sunshineFactor?: number;
  loops: RouteLoop[];
  selectedLoopId: string | null;
  fitTrigger?: number;
  mobileDeckCollapsed?: boolean;
  walkingLoop: RouteLoop | null;
  userGpsPos: LatLon | null;
  userHeadingDeg?: number | null;
  followGps: boolean;
  onSelectLoop: (id: string) => void;
  onPickMapPoint: (pt: MapPickedLocation | null) => void;
  onDragStartPin: (lat: number, lon: number) => void;
  onDragEndPin: (lat: number, lon: number) => void;
  onClickEndPin?: () => void;
  onUserDragMap: () => void;
  onBearingChange?: (bearingDeg: number) => void;
  onViewportSettled?: (vp: MapViewportState) => void;
  onGlRestore?: (camera: MapCameraState) => void;
}

function emptyFC(): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

function createStaticSvgFragment(svgMarkup: string): DocumentFragment {
  const tpl = document.createElement('template');
  tpl.innerHTML = svgMarkup;
  return tpl.content;
}

const DEFAULT_BEARING_3D = 0;
const FOLLOW_FRAMING_MS = 1500;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function lerpHexColor(a: number, b: number, t: number): number {
  const k = clamp01(t);
  const ar = (a >> 16) & 255;
  const ag = (a >> 8) & 255;
  const ab = a & 255;
  const br = (b >> 16) & 255;
  const bg = (b >> 8) & 255;
  const bb = b & 255;
  const r = Math.round(ar + (br - ar) * k);
  const g = Math.round(ag + (bg - ag) * k);
  const bl = Math.round(ab + (bb - ab) * k);
  return (r << 16) | (g << 8) | bl;
}

function toCssHex(hex: number): string {
  return `#${hex.toString(16).padStart(6, '0')}`;
}

function computeMapSkySpec(
  sun: SunPosition,
  skyCondition: SkyCondition,
  sunshineFactor: number
): maplibregl.SkySpecification {
  const altDeg = sun.altitudeDeg;
  const goldenMix = 1 - smoothstep(2.0, 17.5, altDeg);
  let nightFactor = 1 - smoothstep(-5.5, 2.5, altDeg);
  if (skyCondition === 'night') nightFactor = Math.max(nightFactor, 0.72);

  let skyHex: number;
  let horizonHex: number;
  let fogHex: number;

  if (skyCondition === 'night' || altDeg <= -0.5) {
    skyHex = 0x0d1526;
    horizonHex = 0x1e293b;
    fogHex = 0x152033;
  } else if (skyCondition === 'rain') {
    skyHex = lerpHexColor(0x7c8fa2, 0x0d1526, nightFactor);
    horizonHex = lerpHexColor(0xa6b3c0, 0x1e293b, nightFactor);
    fogHex = lerpHexColor(0xb4bfc9, 0x152033, nightFactor);
  } else if (skyCondition === 'overcast') {
    skyHex = lerpHexColor(0xb2c0ce, 0x0d1526, nightFactor);
    horizonHex = lerpHexColor(0xd8dde3, 0x1e293b, nightFactor);
    fogHex = lerpHexColor(0xe1e5ea, 0x152033, nightFactor);
  } else if (skyCondition === 'partly-cloudy') {
    const sf = clamp01(sunshineFactor);
    const daySky = lerpHexColor(0xa5c0d8, 0x8cc0ea, sf * 0.65);
    const dayHor = lerpHexColor(0xe5e3dd, 0xeae4d8, sf * 0.65);
    skyHex = lerpHexColor(lerpHexColor(daySky, 0x7794bc, goldenMix * 0.65), 0x0d1526, nightFactor);
    horizonHex = lerpHexColor(lerpHexColor(dayHor, 0xefc391, goldenMix * 0.65), 0x1e293b, nightFactor);
    fogHex = lerpHexColor(lerpHexColor(0xeeeae1, 0xf2dfc8, goldenMix * 0.6), 0x152033, nightFactor);
  } else {
    skyHex = lerpHexColor(lerpHexColor(0x8cc0ea, 0x6c8bb8, goldenMix), 0x0d1526, nightFactor);
    horizonHex = lerpHexColor(lerpHexColor(0xeae4d8, 0xf3bc82, goldenMix), 0x1e293b, nightFactor);
    fogHex = lerpHexColor(lerpHexColor(0xf3ede1, 0xf2dcc1, goldenMix), 0x152033, nightFactor);
  }

  const isNightSky = skyCondition === 'night' || altDeg <= -0.5;
  return {
    'sky-color': toCssHex(skyHex),
    'horizon-color': toCssHex(horizonHex),
    'fog-color': toCssHex(fogHex),
    'sky-horizon-blend': 0.55,
    'horizon-fog-blend': 0.78,
    'fog-ground-blend': isNightSky ? 0.2 : goldenMix > 0.35 ? 0.32 : 0.48,
    'atmosphere-blend': 0.72,
  };
}

function computeWaterPalette(
  sun: SunPosition,
  skyCondition: SkyCondition,
  sunshineFactor: number
): { fill: string; waterway: string; shore: string; shoreOpacity: number; label: string; halo: string } {
  const altDeg = sun.altitudeDeg;
  const goldenMix = 1 - smoothstep(2.0, 17.5, altDeg);
  let nightFactor = 1 - smoothstep(-5.5, 2.5, altDeg);
  if (skyCondition === 'night') nightFactor = Math.max(nightFactor, 0.85);

  if (skyCondition === 'night' || altDeg <= -0.5) {
    return {
      fill: '#26384F',
      waterway: '#2F4663',
      shore: '#3A5473',
      shoreOpacity: 0.36,
      label: '#94ADC7',
      halo: 'rgba(15, 23, 42, 0.72)',
    };
  }
  if (skyCondition === 'rain') {
    return {
      fill: toCssHex(lerpHexColor(0x8c9faa, 0x26384f, nightFactor)),
      waterway: toCssHex(lerpHexColor(0x7e94a1, 0x2f4663, nightFactor)),
      shore: '#6E8391',
      shoreOpacity: 0.4,
      label: '#4A5D73',
      halo: 'rgba(250, 246, 238, 0.72)',
    };
  }
  if (skyCondition === 'overcast') {
    return {
      fill: toCssHex(lerpHexColor(0x9fb1bc, 0x26384f, nightFactor)),
      waterway: toCssHex(lerpHexColor(0x90a4b0, 0x2f4663, nightFactor)),
      shore: '#7A8E9B',
      shoreOpacity: 0.42,
      label: '#4A5D73',
      halo: 'rgba(250, 246, 238, 0.75)',
    };
  }

  const sf = clamp01(sunshineFactor);
  const baseFill = lerpHexColor(0xb0c8d4, 0xb9d3de, sf);
  const fillHex = lerpHexColor(lerpHexColor(baseFill, 0xcfc4ae, goldenMix * 0.65), 0x26384f, nightFactor);
  const wayHex = lerpHexColor(lerpHexColor(0xa6c5d4, 0xbfb6a4, goldenMix * 0.65), 0x2f4663, nightFactor);
  const shoreHex = lerpHexColor(lerpHexColor(0x8baec0, 0xa59d8d, goldenMix * 0.6), 0x3a5473, nightFactor);
  return {
    fill: toCssHex(fillHex),
    waterway: toCssHex(wayHex),
    shore: toCssHex(shoreHex),
    shoreOpacity: 0.52,
    label: goldenMix > 0.5 ? '#4D5E6F' : '#3B6B8C',
    halo: 'rgba(250, 246, 238, 0.78)',
  };
}

type StartMarkerVariant = 'gps' | 'pin';

export const WalkMap = forwardRef<WalkMapHandle, WalkMapProps>(function WalkMap(
  {
    initialCamera = null,
    mode,
    qualityTier,
    perfDebugOverrides = DEFAULT_PERF_DEBUG_OVERRIDES,
    start,
    isStartGps = false,
    destination,
    pickedPoint,
    buildingsPack,
    sun,
    hasDirectSun = true,
    skyCondition,
    sunshineFactor,
    loops,
    selectedLoopId,
    fitTrigger = 0,
    mobileDeckCollapsed = false,
    walkingLoop,
    userGpsPos,
    userHeadingDeg = null,
    followGps,
    onSelectLoop,
    onPickMapPoint,
    onDragStartPin,
    onDragEndPin,
    onClickEndPin,
    onUserDragMap,
    onBearingChange,
    onViewportSettled,
    onGlRestore,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [autoReliefActive, setAutoReliefActive] = useState(false);

  const startMarkerRef = useRef<maplibregl.Marker | null>(null);
  const startMarkerVariantRef = useRef<StartMarkerVariant | null>(null);
  const endMarkerRef = useRef<maplibregl.Marker | null>(null);
  const isDraggingEndRef = useRef(false);
  const endDragTimerRef = useRef<number | null>(null);
  const viewportSettleTimerRef = useRef<number | null>(null);
  const activeRadiusRef = useRef<number>(2800);
  const isCoarseRef = useRef<boolean>(
    typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
  );
  const qualityTierRef = useRef<MapQualityTier>(qualityTier);
  qualityTierRef.current = qualityTier;
  const perfDebugRef = useRef<PerfDebugOverrides>(perfDebugOverrides);
  perfDebugRef.current = perfDebugOverrides;
  const pickedMarkerRef = useRef<maplibregl.Marker | null>(null);
  const gpsMarkerRef = useRef<maplibregl.Marker | null>(null);
  const gpsConeRef = useRef<HTMLDivElement | null>(null);
  const poiMarkersRef = useRef<maplibregl.Marker[]>([]);

  const sunLayerRef = useRef<WebGLSunLayer | null>(null);
  // A resumed camera must not be overridden by re-fitting the already displayed route
  const lastFittedTriggerRef = useRef<number>(initialCamera ? fitTrigger : -1);
  /** While following: end of the opening window during which zoom & pitch are still framed */
  const followFramingUntilRef = useRef<number | null>(null);
  const latestBuildingsRef = useRef<BuildingsPack | null>(buildingsPack ?? null);
  const latestActiveLoopRef = useRef<RouteLoop | null>(null);
  const terrainRefreshTimerRef = useRef<number | null>(null);
  const hillshadeDebounceRef = useRef<number | null>(null);
  const lastEnvPaintRef = useRef<{ hillshadeKey: string; waterKey: string }>({
    hillshadeKey: '',
    waterKey: '',
  });
  const pendingFocusRef = useRef<{ center: LatLon; radius: number } | null>(null);
  const pendingTilesRef = useRef<Map<string, BuildingsTilePack>>(new Map());
  const resolvedSkyCondition: SkyCondition =
    skyCondition ?? (!sun.isDay ? 'night' : hasDirectSun ? 'sunny' : 'overcast');
  const resolvedSunshineFactor =
    sunshineFactor ?? (resolvedSkyCondition === 'sunny' ? 1 : resolvedSkyCondition === 'partly-cloudy' ? 0.55 : 0);
  const latestEnvRef = useRef<SunEnvironmentParams>({
    sun,
    skyCondition: resolvedSkyCondition,
    sunshineFactor: resolvedSunshineFactor,
  });
  latestBuildingsRef.current = buildingsPack ?? null;
  latestEnvRef.current = {
    sun,
    skyCondition: resolvedSkyCondition,
    sunshineFactor: resolvedSunshineFactor,
  };

  const cbRef = useRef({
    onSelectLoop,
    onPickMapPoint,
    onDragStartPin,
    onDragEndPin,
    onClickEndPin,
    onUserDragMap,
    onBearingChange,
    onViewportSettled,
    onGlRestore,
    walkingLoop,
    mobileDeckCollapsed,
    pickedPoint,
  });
  cbRef.current = {
    onSelectLoop,
    onPickMapPoint,
    onDragStartPin,
    onDragEndPin,
    onClickEndPin,
    onUserDragMap,
    onBearingChange,
    onViewportSettled,
    onGlRestore,
    walkingLoop,
    mobileDeckCollapsed,
    pickedPoint,
  };

  const getFitPadding = () => {
    const mobile = window.matchMedia('(max-width: 767px)').matches;
    if (cbRef.current.walkingLoop) {
      return { top: 88, bottom: 155, left: 44, right: 44 };
    }
    if (mobile) {
      return { top: 144, bottom: cbRef.current.mobileDeckCollapsed ? 168 : 264, left: 36, right: 36 };
    }
    return { top: 64, bottom: 164, left: 424, right: 64 };
  };

  const fitLoopBounds = (loop: RouteLoop | undefined) => {
    const map = mapRef.current;
    if (!map || !mapReady || !loop || loop.fullCoords.length < 2) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const c of loop.fullCoords) bounds.extend(c);
    const preset = QUALITY_PRESETS[qualityTierRef.current];
    map.fitBounds(bounds, {
      padding: getFitPadding(),
      maxZoom: 16.4,
      pitch: preset.defaultPitch,
      bearing: DEFAULT_BEARING_3D,
      duration: 480,
    });
  };

  const computeViewportLookAhead = (map: maplibregl.Map): MapViewportState => {
    const c = map.getCenter();
    const zoom = map.getZoom();
    const pitchRad = (map.getPitch() * Math.PI) / 180;
    const bearingRad = (map.getBearing() * Math.PI) / 180;
    const preset = QUALITY_PRESETS[qualityTierRef.current];
    const baseRadius = isCoarseRef.current ? preset.streamRadiusMobile : preset.streamRadiusDesktop;
    const radiusMeters = baseRadius > 0 ? Math.max(baseRadius, activeRadiusRef.current) : 0;

    // Shift focus slightly forward along camera bearing when pitched in 3D so forward horizon fills cleanly
    const lookAheadM = Math.min(380, radiusMeters * 0.14 * Math.sin(pitchRad));
    const mPerLon = 111319.49 * Math.max(0.05, Math.cos((c.lat * Math.PI) / 180));
    const dLat = (Math.cos(bearingRad) * lookAheadM) / 111132.92;
    const dLon = (Math.sin(bearingRad) * lookAheadM) / mPerLon;

    return {
      center: { lat: c.lat, lon: c.lng },
      lookAhead: {
        lat: Math.max(-85, Math.min(85, c.lat + dLat)),
        lon: Math.max(-180, Math.min(180, c.lng + dLon)),
      },
      zoom,
      radiusMeters,
    };
  };

  useImperativeHandle(ref, () => ({
    fitActiveRoute: () => {
      const active = loops.find((l) => l.id === selectedLoopId) ?? loops[0];
      if (active) {
        fitLoopBounds(active);
      } else {
        const preset = QUALITY_PRESETS[qualityTierRef.current];
        mapRef.current?.flyTo({
          center: [start.lon, start.lat],
          zoom: 15.6,
          pitch: preset.defaultPitch,
          bearing: DEFAULT_BEARING_3D,
        });
      }
    },
    flyToPoint: (lat: number, lon: number, zoom = 15.8) => {
      const map = mapRef.current;
      if (!map) return;
      const preset = QUALITY_PRESETS[qualityTierRef.current];
      const cur = map.getCenter();
      const approxDist = Math.hypot(
        (lat - cur.lat) * 111132,
        (lon - cur.lng) * 111320 * Math.max(0.05, Math.cos((lat * Math.PI) / 180))
      );
      if (approxDist > 12_000) {
        map.jumpTo({
          center: [lon, lat],
          zoom,
          pitch: preset.defaultPitch,
          bearing: DEFAULT_BEARING_3D,
        });
      } else {
        map.flyTo({
          center: [lon, lat],
          zoom,
          pitch: preset.defaultPitch,
          bearing: DEFAULT_BEARING_3D,
        });
      }
    },
    resetNorth: () => {
      const map = mapRef.current;
      if (!map || !mapReady) return;
      const preset = QUALITY_PRESETS[qualityTierRef.current];
      map.easeTo({
        bearing: 0,
        pitch: preset.defaultPitch,
        duration: 420,
      });
    },
    setBuildingFocus: (center: LatLon, radiusMeters: number) => {
      activeRadiusRef.current = radiusMeters;
      pendingFocusRef.current = { center, radius: radiusMeters };
      const zoom = mapRef.current ? mapRef.current.getZoom() : 15.6;
      sunLayerRef.current?.setCameraFocus(center, radiusMeters, zoom, true);
    },
    upsertBuildingTile: (pack: BuildingsTilePack) => {
      if (sunLayerRef.current) {
        sunLayerRef.current.upsertTile(pack);
      } else {
        pendingTilesRef.current.set(pack.tileKey, pack);
      }
    },
    fetchAndUpsertBuildingTile: async (tileKey: string, url: string, signal?: AbortSignal) => {
      if (sunLayerRef.current) {
        return sunLayerRef.current.fetchAndUpsertTile(tileKey, url, signal);
      }
      if (signal?.aborted) return false;
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = window.setTimeout(() => ctrl.abort(), 15_000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (!res.ok) return false;
        const pack = (await res.json()) as BuildingsTilePack;
        if (signal?.aborted || !Array.isArray(pack?.buildings)) return false;
        const mountedLayer = sunLayerRef.current as WebGLSunLayer | null;
        if (mountedLayer) {
          mountedLayer.upsertTile(pack);
        } else {
          pendingTilesRef.current.set(pack.tileKey || tileKey, pack);
        }
        return true;
      } catch {
        return false;
      } finally {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    },
    hasBuildingTile: (tileKey: string) => {
      if (sunLayerRef.current) return sunLayerRef.current.hasTile(tileKey);
      return pendingTilesRef.current.has(tileKey);
    },
    getMapInstance: () => mapRef.current,
  }));

  // 1. Initialize MapLibre once (unlimited global panning & adaptive quality tier)
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const initPreset = QUALITY_PRESETS[qualityTierRef.current];
    const initDbg = perfDebugRef.current;
    const nativeDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const initMaxDpr =
      initDbg.maxPixelRatio === 'auto' ? initPreset.maxPixelRatio : initDbg.maxPixelRatio;
    const initAntialias = initDbg.antialias === 'auto' ? true : initDbg.antialias;
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: MAP_STYLE_URL,
      center: initialCamera
        ? [initialCamera.center.lon, initialCamera.center.lat]
        : [start.lon, start.lat],
      zoom: initialCamera?.zoom ?? 15.6,
      pitch: initialCamera?.pitch ?? initPreset.defaultPitch,
      bearing: initialCamera?.bearing ?? DEFAULT_BEARING_3D,
      maxZoom: 18.8,
      minZoom: 2.5,
      maxPitch: initPreset.maxPitch,
      pixelRatio: Math.min(nativeDpr, initMaxDpr),
      antialias: initAntialias,
      attributionControl: false,
    });
    mapRef.current = map;
    if (isPerfDebugEnabled()) {
      (window as unknown as { __lezardeMap?: maplibregl.Map | null }).__lezardeMap = map;
    }

    let styleLoaded = false;
    let styleRetryCount = 0;
    let styleRetryTimer: number | null = null;

    // Recover cleanly if initial style JSON fails transiently (e.g. right after Hard Refresh / SW unregister)
    map.on('error', () => {
      if (styleLoaded || map.isStyleLoaded() || styleRetryCount >= 2 || styleRetryTimer !== null) {
        return;
      }
      styleRetryCount++;
      styleRetryTimer = window.setTimeout(() => {
        styleRetryTimer = null;
        if (!styleLoaded && mapRef.current === map) {
          map.setStyle(MAP_STYLE_URL);
        }
      }, 1500 * styleRetryCount);
    });

    // MapLibre 4.7 keeps tile buffers & textures of the lost context (streets & labels never come
    // back), so the parent rebuilds the whole map from the current camera.
    map.on('webglcontextrestored', () => {
      const c = map.getCenter();
      cbRef.current.onGlRestore?.({
        center: { lat: c.lat, lon: c.lng },
        zoom: map.getZoom(),
        pitch: map.getPitch(),
        bearing: map.getBearing(),
      });
    });

    // MapLibre 4.7 easeTo/flyTo/fitBounds freeze the camera elevation when terrain is on and never
    // release it: late DEM tiles or a terrain toggle then leave the camera at a stale altitude.
    // (Its `freezeElevation` option releases it but re-derives zoom, which breaks on steep climbs.)
    map.on('moveend', () => {
      const m = map as unknown as { _elevationFreeze?: boolean };
      if (m._elevationFreeze) {
        m._elevationFreeze = false;
        if (map.getTerrain()) map.triggerRepaint();
      }
    });

    map.on('load', () => {
      styleLoaded = true;
      if (styleRetryTimer !== null) {
        window.clearTimeout(styleRetryTimer);
        styleRetryTimer = null;
      }
      setMapReady(true);

      // Enable high-res 3D relief via Mapterhorn Terrarium DEM (1m IGN RGE ALTI in France + global LiDAR)
      if (!map.getSource('lezarde-terrain-dem')) {
        map.addSource('lezarde-terrain-dem', {
          type: 'raster-dem',
          tiles: ['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'],
          encoding: 'terrarium',
          tileSize: 512,
          maxzoom: 15,
        });
      }
      if (!map.getSource('lezarde-hillshade-dem')) {
        map.addSource('lezarde-hillshade-dem', {
          type: 'raster-dem',
          tiles: ['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'],
          encoding: 'terrarium',
          tileSize: 512,
          maxzoom: 15,
        });
      }
      const loadDbg = perfDebugRef.current;
      // In Auto mode, start flat until nearby tile elevation confirms significant relief (>26m),
      // avoiding MapLibre's costly RenderToTexture terrain drape on flat cities like Bordeaux!
      const loadTerrain =
        loadDbg.enableTerrain3D === 'auto'
          ? false
          : loadDbg.enableTerrain3D;
      const loadHillshade =
        loadDbg.enableHillshade === 'auto'
          ? qualityTierRef.current !== '2d'
          : loadDbg.enableHillshade;
      const loadSky = loadDbg.enableSky === 'auto' ? true : loadDbg.enableSky;

      if (loadTerrain) {
        map.setTerrain({ source: 'lezarde-terrain-dem', exaggeration: 1 });
      } else {
        map.setTerrain(null);
      }

      // Dynamic solar hillshade placed BEFORE water so hills & valleys sculpt cleanly while ponds/rivers stay crisp
      const styleLayers = map.getStyle().layers ?? [];
      const waterLayerId = styleLayers.find((l) => l.id === 'water')?.id;
      const firstSymbolLayerId = styleLayers.find((l) => l.type === 'symbol')?.id;
      const firstRoadOrLabelId = styleLayers.find(
        (l) => l.type === 'symbol' || l.id.includes('road') || l.id.includes('highway')
      )?.id;
      if (!map.getLayer('lezarde-relief-hillshade')) {
        const initEnv = latestEnvRef.current;
        map.addLayer(
          {
            id: 'lezarde-relief-hillshade',
            type: 'hillshade',
            source: 'lezarde-hillshade-dem',
            layout: {
              visibility: loadHillshade ? 'visible' : 'none',
            },
            paint: {
              'hillshade-illumination-anchor': 'map',
              'hillshade-illumination-direction': ((initEnv.sun.azimuthDeg % 360) + 360) % 360,
              'hillshade-exaggeration': initEnv.skyCondition === 'night' ? 0.16 : 0.45,
              'hillshade-shadow-color': '#354A66',
              'hillshade-highlight-color': '#FFF9EE',
              'hillshade-accent-color': '#64748B',
            },
          },
          waterLayerId ?? firstRoadOrLabelId
        );
      }

      // Harmonized MapLibre atmospheric sky & horizon
      try {
        if (loadSky) {
          const env = latestEnvRef.current;
          map.setSky(computeMapSkySpec(env.sun, env.skyCondition, env.sunshineFactor));
        } else {
          map.setSky(undefined as unknown as maplibregl.SkySpecification);
        }
      } catch {
        // Ignore if style does not support sky
      }

      map.on('sourcedata', (e) => {
        if (e.sourceId !== 'lezarde-terrain-dem') return;
        if (terrainRefreshTimerRef.current) window.clearTimeout(terrainRefreshTimerRef.current);
        terrainRefreshTimerRef.current = window.setTimeout(() => {
          terrainRefreshTimerRef.current = null;
          sunLayerRef.current?.refreshTerrainAlignment();
        }, 180);
      });

      const initWater = computeWaterPalette(
        latestEnvRef.current.sun,
        latestEnvRef.current.skyCondition,
        latestEnvRef.current.sunshineFactor
      );
      const initPresetLoad = QUALITY_PRESETS[qualityTierRef.current];
      for (const layer of styleLayers) {
        if (layer.id === 'background' && layer.type === 'background') {
          // Warm « Pierre Blonde » mineral limestone canvas (replaces Positron cool grey)
          map.setPaintProperty(layer.id, 'background-color', '#F5EFE4');
        } else if (layer.id === 'landuse_residential' && layer.type === 'fill') {
          map.setPaintProperty(layer.id, 'fill-color', '#EFE8DB');
        } else if (layer.id.includes('building') && layer.type === 'fill') {
          map.setPaintProperty(layer.id, 'fill-color', '#E6DDD0');
          map.setPaintProperty(layer.id, 'fill-outline-color', '#D6CABA');
          map.setPaintProperty(
            layer.id,
            'fill-opacity',
            initPresetLoad.enable3D
              ? ['interpolate', ['linear'], ['zoom'], ZOOM_3D_MIN, 0.52, ZOOM_3D_FULL, 0]
              : 0.55
          );
        } else if (layer.id === 'highway_minor' && layer.type === 'line') {
          // Sunlit warm alabaster street fills for crisp Midi Doré solar shadow contrast
          map.setPaintProperty(layer.id, 'line-color', '#FCF9F3');
        } else if (layer.id === 'highway_path' && layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', '#E5DCCD');
        } else if (layer.id === 'highway_major_inner' && layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', '#FFFDF8');
        } else if (layer.id === 'highway_major_casing' && layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', '#DDD2C0');
        } else if (layer.id === 'highway_major_subtle' && layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', 'rgba(221, 210, 192, 0.72)');
        } else if (
          (layer.id === 'highway_motorway_inner' ||
            layer.id === 'highway_motorway_bridge_inner') &&
          layer.type === 'line'
        ) {
          map.setPaintProperty(layer.id, 'line-color', '#FBF6EC');
        } else if (
          (layer.id === 'highway_motorway_casing' ||
            layer.id === 'highway_motorway_bridge_casing') &&
          layer.type === 'line'
        ) {
          map.setPaintProperty(layer.id, 'line-color', '#D5C8B4');
        } else if (layer.id === 'highway_motorway_subtle' && layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', '#E3D7C4');
        } else if (layer.id === 'tunnel_motorway_inner' && layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', '#F2EAE0');
        } else if (layer.id === 'tunnel_motorway_casing' && layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', '#D9CEBC');
        } else if (layer.id === 'park' && layer.type === 'fill') {
          // Warm botanical sage harmonized with limestone #FAF6EE & lifted 3D tree crowns
          map.setPaintProperty(layer.id, 'fill-color', '#DDE8D5');
        } else if (layer.id === 'landcover_wood' && layer.type === 'fill') {
          map.setPaintProperty(layer.id, 'fill-color', '#CFDDC7');
        } else if (layer.id === 'water' && layer.type === 'fill') {
          map.setPaintProperty(layer.id, 'fill-color', initWater.fill);
        } else if (layer.id === 'waterway' && layer.type === 'line') {
          map.setPaintProperty(layer.id, 'line-color', initWater.waterway);
          map.setPaintProperty(layer.id, 'line-width', [
            'interpolate',
            ['linear'],
            ['zoom'],
            14,
            1.6,
            17.5,
            4.5,
          ]);
        } else if (
          (layer.id === 'water_name_point_label' ||
            layer.id === 'water_name_line_label' ||
            layer.id === 'waterway_line_label') &&
          layer.type === 'symbol'
        ) {
          map.setPaintProperty(layer.id, 'text-color', initWater.label);
          map.setPaintProperty(layer.id, 'text-halo-color', initWater.halo);
        }
      }

      // Subtle mineral shoreline outline around lakes, ponds, and rivers
      if (map.getSource('openmaptiles') && waterLayerId && !map.getLayer('lezarde-water-shore')) {
        const waterIdx = styleLayers.findIndex((l) => l.id === waterLayerId);
        const afterWaterId = waterIdx >= 0 ? styleLayers[waterIdx + 1]?.id : firstRoadOrLabelId;
        map.addLayer(
          {
            id: 'lezarde-water-shore',
            type: 'line',
            source: 'openmaptiles',
            'source-layer': 'water',
            paint: {
              'line-color': initWater.shore,
              'line-width': 1.2,
              'line-opacity': initWater.shoreOpacity,
            },
          },
          afterWaterId
        );
      }

      // Add soft grass/garden tint from OpenFreeMap landcover so urban squares & lawns read as green
      if (map.getSource('openmaptiles') && !map.getLayer('lezarde-landcover-grass')) {
        const parkLayerId = map.getLayer('park') ? 'park' : firstRoadOrLabelId;
        map.addLayer(
          {
            id: 'lezarde-landcover-grass',
            type: 'fill',
            source: 'openmaptiles',
            'source-layer': 'landcover',
            filter: ['==', ['get', 'class'], 'grass'],
            paint: {
              'fill-color': '#E3EDE0',
              'fill-opacity': 0.78,
            },
          },
          parkLayerId
        );
      }

      map.addSource('alt-routes', { type: 'geojson', data: emptyFC() });
      map.addSource('active-route', { type: 'geojson', lineMetrics: true, data: emptyFC() });

      // IMPORTANT: Mount route line layers BEFORE the first symbol layer so MapLibre keeps a SINGLE
      // RenderToTexture stack when 3D terrain is active (avoids a duplicate 2nd drawTerrain() pass!).
      map.addLayer(
        {
          id: 'alt-routes-line',
          type: 'line',
          source: 'alt-routes',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': '#4A5D73',
            'line-width': ['interpolate', ['exponential', 1.35], ['zoom'], 13, 2.8, 15.6, 4.2, 18, 6.4],
            'line-opacity': 0.34,
            'line-dasharray': [2, 2],
          },
        },
        firstSymbolLayerId
      );

      // Native MapLibre smooth route ribbon (active in 2D mode & zoomed-out views; hidden at 3D zooms
      // >= 13.05 where Three.js renders the unified, always-opaque terrain-conforming smooth ribbon).
      map.addLayer(
        {
          id: 'active-route-casing',
          type: 'line',
          source: 'active-route',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': '#FFFFFF',
            'line-width': ['interpolate', ['exponential', 1.35], ['zoom'], 13, 7.5, 15.6, 10.8, 18, 16],
            'line-opacity': initPresetLoad.enable3D
              ? ['interpolate', ['linear'], ['zoom'], ZOOM_3D_MIN, 0.96, ZOOM_3D_MIN + 0.25, 0]
              : 0.96,
          },
        },
        firstSymbolLayerId
      );

      map.addLayer(
        {
          id: 'active-route-line',
          type: 'line',
          source: 'active-route',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': '#E8921A',
            'line-width': ['interpolate', ['exponential', 1.35], ['zoom'], 13, 4.0, 15.6, 6.2, 18, 10.0],
            'line-opacity': initPresetLoad.enable3D
              ? ['interpolate', ['linear'], ['zoom'], ZOOM_3D_MIN, 1, ZOOM_3D_MIN + 0.25, 0]
              : 1,
          },
        },
        firstSymbolLayerId
      );

      map.on('click', 'alt-routes-line', (e) => {
        const loopId = e.features?.[0]?.properties?.loopId as string | undefined;
        if (loopId) {
          cbRef.current.onSelectLoop(loopId);
          e.originalEvent.stopPropagation();
        }
      });
      map.on('mouseenter', 'alt-routes-line', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'alt-routes-line', () => {
        map.getCanvas().style.cursor = '';
      });

      map.on('click', (e) => {
        if (cbRef.current.walkingLoop) return;
        // If the map popup is already open, clicking elsewhere simply dismisses it without spawning a new one
        if (cbRef.current.pickedPoint) {
          cbRef.current.onPickMapPoint(null);
          return;
        }
        const hitAlt = map.queryRenderedFeatures(e.point, { layers: ['alt-routes-line'] });
        if (hitAlt.length > 0) return;
        cbRef.current.onPickMapPoint({
          lat: e.lngLat.lat,
          lon: e.lngLat.lng,
          x: e.point.x,
          y: e.point.y,
        });
      });

      map.on('dragstart', () => {
        cbRef.current.onPickMapPoint(null);
        cbRef.current.onUserDragMap();
      });

      map.on('zoomstart', () => {
        cbRef.current.onPickMapPoint(null);
      });

      let lastReportedBearing = map.getBearing();
      const emitBearing = () => {
        const b = map.getBearing();
        if (Math.abs(b - lastReportedBearing) > 0.05) {
          lastReportedBearing = b;
          cbRef.current.onBearingChange?.(b);
        }
      };
      const syncLiveCameraFocus = (settled: boolean) => {
        const vp = computeViewportLookAhead(map);
        pendingFocusRef.current = { center: vp.lookAhead, radius: vp.radiusMeters };
        sunLayerRef.current?.setCameraFocus(vp.lookAhead, vp.radiusMeters, vp.zoom, settled);
        if (settled) {
          if (viewportSettleTimerRef.current) {
            window.clearTimeout(viewportSettleTimerRef.current);
          }
          viewportSettleTimerRef.current = window.setTimeout(() => {
            viewportSettleTimerRef.current = null;
            cbRef.current.onViewportSettled?.(computeViewportLookAhead(map));
          }, 140);
        }
      };
      map.on('rotate', emitBearing);
      map.on('move', () => {
        emitBearing();
        syncLiveCameraFocus(false);
      });
      map.on('moveend', () => {
        // Gently flatten pitch at regional/world zoom so horizon stays clean
        if (map.getZoom() < 8.5 && map.getPitch() > 8) {
          map.easeTo({ pitch: 0, duration: 280 });
        }
        syncLiveCameraFocus(true);
      });
    });

    return () => {
      setMapReady(false);
      if (styleRetryTimer !== null) {
        window.clearTimeout(styleRetryTimer);
        styleRetryTimer = null;
      }
      if (endDragTimerRef.current) {
        window.clearTimeout(endDragTimerRef.current);
        endDragTimerRef.current = null;
      }
      if (terrainRefreshTimerRef.current) {
        window.clearTimeout(terrainRefreshTimerRef.current);
        terrainRefreshTimerRef.current = null;
      }
      if (hillshadeDebounceRef.current) {
        window.clearTimeout(hillshadeDebounceRef.current);
        hillshadeDebounceRef.current = null;
      }
      lastEnvPaintRef.current = { hillshadeKey: '', waterKey: '' };
      if (viewportSettleTimerRef.current) {
        window.clearTimeout(viewportSettleTimerRef.current);
        viewportSettleTimerRef.current = null;
      }
      isDraggingEndRef.current = false;
      startMarkerRef.current = null;
      startMarkerVariantRef.current = null;
      endMarkerRef.current = null;
      pickedMarkerRef.current = null;
      gpsMarkerRef.current = null;
      gpsConeRef.current = null;
      poiMarkersRef.current = [];
      lastFittedTriggerRef.current = initialCamera ? fitTrigger : -1;
      sunLayerRef.current = null;
      if (isPerfDebugEnabled()) {
        (window as unknown as { __lezardeMap?: maplibregl.Map | null }).__lezardeMap = null;
      }
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 2. Sync Start (Pin / GPS) & Destination (Clickable Orange Flag) markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const desiredVariant: StartMarkerVariant = isStartGps ? 'gps' : 'pin';

    if (!startMarkerRef.current || startMarkerVariantRef.current !== desiredVariant) {
      startMarkerRef.current?.remove();
      const el = document.createElement('div');
      let anchor: maplibregl.PositionAnchor = 'bottom';

      if (desiredVariant === 'gps') {
        el.className = 'bs-start-gps';
        el.title = 'Ma position (glisser pour déplacer)';
        anchor = 'center';
      } else {
        el.className = 'bs-start-pin';
        el.appendChild(createStaticSvgFragment(START_PIN_SVG));
        el.title = 'Point de départ (glisser pour déplacer)';
        anchor = 'bottom';
      }

      const marker = new maplibregl.Marker({
        element: el,
        draggable: true,
        anchor,
        opacityWhenCovered: '1',
      })
        .setLngLat([start.lon, start.lat])
        .addTo(map);
      marker.on('dragend', () => {
        const ll = marker.getLngLat();
        cbRef.current.onDragStartPin(ll.lat, ll.lng);
      });
      startMarkerRef.current = marker;
      startMarkerVariantRef.current = desiredVariant;
    } else {
      startMarkerRef.current.setLngLat([start.lon, start.lat]);
    }
  }, [mapReady, start.lat, start.lon, isStartGps]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    if (mode === 'point-to-point' && destination) {
      if (!endMarkerRef.current) {
        const el = document.createElement('div');
        el.className = 'bs-end-pin';
        el.setAttribute('role', 'button');
        el.setAttribute('aria-label', 'Retirer l’arrivée et revenir en boucle');
        el.title = 'Cliquer pour retirer l’arrivée (ou glisser pour déplacer)';
        el.appendChild(createStaticSvgFragment(DEST_FLAG_SVG));
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          if (isDraggingEndRef.current || cbRef.current.walkingLoop) return;
          cbRef.current.onClickEndPin?.();
        });
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            if (!cbRef.current.walkingLoop) cbRef.current.onClickEndPin?.();
          }
        });
        endMarkerRef.current = new maplibregl.Marker({
          element: el,
          draggable: true,
          anchor: 'bottom',
          opacityWhenCovered: '1',
        })
          .setLngLat([destination.lon, destination.lat])
          .addTo(map);
        // Set after addTo(map) so MapLibre does not overwrite aria-label with "Map marker"
        el.setAttribute('aria-label', 'Retirer l’arrivée et revenir en boucle');
        endMarkerRef.current.on('dragstart', () => {
          isDraggingEndRef.current = true;
        });
        endMarkerRef.current.on('dragend', () => {
          const ll = endMarkerRef.current?.getLngLat();
          if (ll) cbRef.current.onDragEndPin(ll.lat, ll.lng);
          if (endDragTimerRef.current) window.clearTimeout(endDragTimerRef.current);
          endDragTimerRef.current = window.setTimeout(() => {
            isDraggingEndRef.current = false;
            endDragTimerRef.current = null;
          }, 80);
        });
      } else {
        endMarkerRef.current.setLngLat([destination.lon, destination.lat]);
      }
    } else if (endMarkerRef.current) {
      endMarkerRef.current.remove();
      endMarkerRef.current = null;
      isDraggingEndRef.current = false;
      if (endDragTimerRef.current) {
        window.clearTimeout(endDragTimerRef.current);
        endDragTimerRef.current = null;
      }
    }
  }, [mapReady, mode, destination]);

  // 3. Temporary picked-point pin when user clicks the map
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    if (pickedPoint) {
      if (!pickedMarkerRef.current) {
        const el = document.createElement('div');
        el.className = 'bs-picked-marker';
        pickedMarkerRef.current = new maplibregl.Marker({ element: el, opacityWhenCovered: '1' })
          .setLngLat([pickedPoint.lon, pickedPoint.lat])
          .addTo(map);
      } else {
        pickedMarkerRef.current.setLngLat([pickedPoint.lon, pickedPoint.lat]);
      }
    } else if (pickedMarkerRef.current) {
      pickedMarkerRef.current.remove();
      pickedMarkerRef.current = null;
    }
  }, [mapReady, pickedPoint]);

  // 4. Mount Three.js WebGL GPU Shadow & Physical Lighting Engine once map is ready
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    if (sunLayerRef.current) return;

    if (map.getLayer('lezarde-webgl-sun')) {
      map.removeLayer('lezarde-webgl-sun');
    }

    const layer = createWebGLSunLayer();
    sunLayerRef.current = layer;

    // Mount 3D WebGL layer ABOVE native terrain-draped active-route-line so 3D buildings naturally
    // occlude the vivid street route, while Three.js draws a GreaterDepth terrain-draped X-Ray pass
    // strictly on pixels occluded behind 3D buildings (0 double-trace on open streets!).
    map.addLayer(layer);

    layer.setQualityTier(qualityTierRef.current);
    layer.setPerfDebugOverrides(perfDebugRef.current);
    layer.setOnSignificantReliefChange(setAutoReliefActive);
    layer.setEnvironment(latestEnvRef.current);
    const liveVp = computeViewportLookAhead(map);
    const initRadius = Math.max(liveVp.radiusMeters, pendingFocusRef.current?.radius ?? 0);
    if (initRadius > 0) {
      layer.setCameraFocus(liveVp.lookAhead, initRadius, liveVp.zoom, true);
    } else if (pendingFocusRef.current) {
      layer.setFocusArea(pendingFocusRef.current.center, pendingFocusRef.current.radius);
    }
    if (latestActiveLoopRef.current) {
      layer.setActiveRoute(latestActiveLoopRef.current);
    }
    if (pendingTilesRef.current.size > 0) {
      for (const pack of pendingTilesRef.current.values()) {
        layer.upsertTile(pack);
      }
      pendingTilesRef.current.clear();
    } else if (latestBuildingsRef.current) {
      layer.setBuildings(latestBuildingsRef.current);
    }
  }, [mapReady]);

  // 4b. Live runtime quality tier & PerfDebug override switching with zero map reload
  const prevQualityTierRef = useRef<MapQualityTier>(qualityTier);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const prev = prevQualityTierRef.current;
    prevQualityTierRef.current = qualityTier;
    const preset = QUALITY_PRESETS[qualityTier];
    const dbg = perfDebugOverrides;
    const nativeDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const isCoarse =
      typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

    const effectiveTerrain =
      dbg.enableTerrain3D === 'auto'
        ? preset.enableTerrain3D && autoReliefActive
        : dbg.enableTerrain3D;

    const autoMaxDpr =
      isCoarse && effectiveTerrain ? preset.maxPixelRatioTerrainMobile : preset.maxPixelRatio;
    const effectiveMaxDpr =
      dbg.maxPixelRatio === 'auto' ? autoMaxDpr : dbg.maxPixelRatio;
    const targetDpr = Math.min(nativeDpr, effectiveMaxDpr);

    // IMPORTANT: Apply setPixelRatio BEFORE setTerrain (and ONLY when changed!) so MapLibre
    // never resizes/wipes the WebGL buffer right after constructing Terrain FBOs, which caused
    // blank cream maps on reload when Auto-Terrain engaged on hilly areas like Montjuïc.
    // Also defer automatic relief toggles while the user is actively panning/zooming so touch
    // gestures are never interrupted mid-drag.
    const applyTerrainAndDpr = () => {
      try {
        if (Math.abs(map.getPixelRatio() - targetDpr) > 0.02) {
          map.setPixelRatio(targetDpr);
        }
      } catch {
        // Ignore if setPixelRatio is unsupported
      }

      let terrainJustEnabled = false;
      if (effectiveTerrain && map.getSource('lezarde-terrain-dem')) {
        if (!map.getTerrain()) {
          map.setTerrain({ source: 'lezarde-terrain-dem', exaggeration: 1 });
          terrainJustEnabled = true;
        }
      } else if (map.getTerrain()) {
        map.setTerrain(null);
      }

      if (terrainJustEnabled) {
        map.jumpTo({ center: map.getCenter() });
        map.triggerRepaint();
      }
      sunLayerRef.current?.refreshTerrainAlignment();
    };

    const isAutoReliefOnlyChange = prev === qualityTier && dbg.enableTerrain3D === 'auto';
    let deferredMoveEndHandler: (() => void) | null = null;
    if (isAutoReliefOnlyChange && map.isMoving()) {
      deferredMoveEndHandler = () => {
        deferredMoveEndHandler = null;
        applyTerrainAndDpr();
      };
      map.once('moveend', deferredMoveEndHandler);
    } else {
      applyTerrainAndDpr();
    }

    map.setMaxPitch(preset.maxPitch);
    if (prev !== qualityTier) {
      if (!preset.enable3D) {
        map.easeTo({ pitch: 0, duration: 320 });
      } else if (prev === '2d' && map.getPitch() < 12) {
        map.easeTo({ pitch: preset.defaultPitch, duration: 360 });
      }
    }

    const effectiveHillshade =
      dbg.enableHillshade === 'auto' ? qualityTier !== '2d' : dbg.enableHillshade;
    if (map.getLayer('lezarde-relief-hillshade')) {
      map.setLayoutProperty(
        'lezarde-relief-hillshade',
        'visibility',
        effectiveHillshade ? 'visible' : 'none'
      );
    }

    const effectiveSky = dbg.enableSky === 'auto' ? true : dbg.enableSky;
    try {
      if (effectiveSky) {
        const env = latestEnvRef.current;
        map.setSky(computeMapSkySpec(env.sun, env.skyCondition, env.sunshineFactor));
      } else {
        map.setSky(undefined as unknown as maplibregl.SkySpecification);
      }
    } catch {
      // Ignore if style sky is unsupported
    }

    const useBuildings3D = preset.enable3D && dbg.enable3DEngine && dbg.enableBuildings;
    const styleLayers = map.getStyle()?.layers ?? [];
    for (const l of styleLayers) {
      if (l.id.includes('building') && l.type === 'fill') {
        map.setPaintProperty(
          l.id,
          'fill-opacity',
          useBuildings3D
            ? ['interpolate', ['linear'], ['zoom'], ZOOM_3D_MIN, 0.52, ZOOM_3D_FULL, 0]
            : 0.55
        );
      }
    }

    const useRoute3D = preset.enable3D && dbg.enable3DEngine && dbg.enableRoute3D;
    if (map.getLayer('active-route-casing')) {
      map.setPaintProperty(
        'active-route-casing',
        'line-opacity',
        useRoute3D
          ? ['interpolate', ['linear'], ['zoom'], ZOOM_3D_MIN, 0.96, ZOOM_3D_MIN + 0.25, 0]
          : 0.96
      );
    }
    if (map.getLayer('active-route-line')) {
      map.setPaintProperty(
        'active-route-line',
        'line-opacity',
        useRoute3D
          ? ['interpolate', ['linear'], ['zoom'], ZOOM_3D_MIN, 1, ZOOM_3D_MIN + 0.25, 0]
          : 1
      );
    }

    sunLayerRef.current?.setQualityTier(qualityTier);
    sunLayerRef.current?.setPerfDebugOverrides(dbg);
    sunLayerRef.current?.refreshTerrainAlignment();

    return () => {
      if (deferredMoveEndHandler) {
        map.off('moveend', deferredMoveEndHandler);
      }
    };
  }, [mapReady, qualityTier, perfDebugOverrides, autoReliefActive]);

  // 4c. Sync legacy monolithic 3D buildings pack (if provided)
  useEffect(() => {
    if (buildingsPack) {
      sunLayerRef.current?.setBuildings(buildingsPack);
    }
  }, [buildingsPack]);

  // 5. Sync physical sun, sky condition, weather shadows, night veil, hillshade & atmospheric sky
  useEffect(() => {
    sunLayerRef.current?.setEnvironment({
      sun,
      skyCondition: resolvedSkyCondition,
      sunshineFactor: resolvedSunshineFactor,
    });
    const map = mapRef.current;
    if (map && mapReady) {
      const effectiveSky = perfDebugRef.current.enableSky === 'auto' ? true : perfDebugRef.current.enableSky;
      try {
        if (effectiveSky) {
          map.setSky(computeMapSkySpec(sun, resolvedSkyCondition, resolvedSunshineFactor));
        } else {
          map.setSky(undefined as unknown as maplibregl.SkySpecification);
        }
      } catch {
        // Ignore if style sky is temporarily unavailable
      }
      if (map.getLayer('lezarde-relief-hillshade')) {
        const azQuant = Math.round((((sun.azimuthDeg % 360) + 360) % 360) / 15) * 15 % 360;
        const golden = 1 - smoothstep(2.0, 17.5, sun.altitudeDeg);
        const isNight = resolvedSkyCondition === 'night' || sun.altitudeDeg <= -0.5;
        const isFlatSky = resolvedSkyCondition === 'overcast' || resolvedSkyCondition === 'rain';
        const exag = Math.round((isNight ? 0.16 : isFlatSky ? 0.24 : 0.42 + golden * 0.16) * 20) / 20;
        const hiColor = isNight ? '#334155' : golden > 0.45 ? '#FFE5BC' : '#FFF9EE';
        const hillshadeKey = `${azQuant}|${exag}|${hiColor}`;

        if (hillshadeKey !== lastEnvPaintRef.current.hillshadeKey) {
          const applyHillshade = () => {
            if (!mapRef.current?.getLayer('lezarde-relief-hillshade')) return;
            lastEnvPaintRef.current.hillshadeKey = hillshadeKey;
            mapRef.current.setPaintProperty('lezarde-relief-hillshade', 'hillshade-illumination-direction', azQuant);
            mapRef.current.setPaintProperty('lezarde-relief-hillshade', 'hillshade-exaggeration', exag);
            mapRef.current.setPaintProperty('lezarde-relief-hillshade', 'hillshade-highlight-color', hiColor);
          };
          if (hillshadeDebounceRef.current) {
            window.clearTimeout(hillshadeDebounceRef.current);
            hillshadeDebounceRef.current = null;
          }
          // Avoid invalidating MapLibre's 1024x1024 terrain RTT FBO cache on every sun-scrub frame
          if (map.getTerrain()) {
            hillshadeDebounceRef.current = window.setTimeout(() => {
              hillshadeDebounceRef.current = null;
              applyHillshade();
            }, 240);
          } else {
            applyHillshade();
          }
        }
      }
      const waterPal = computeWaterPalette(sun, resolvedSkyCondition, resolvedSunshineFactor);
      const waterKey = `${waterPal.fill}|${waterPal.waterway}|${waterPal.shore}|${waterPal.shoreOpacity}|${waterPal.label}|${waterPal.halo}`;
      if (waterKey !== lastEnvPaintRef.current.waterKey) {
        lastEnvPaintRef.current.waterKey = waterKey;
        if (map.getLayer('water')) {
          map.setPaintProperty('water', 'fill-color', waterPal.fill);
        }
        if (map.getLayer('waterway')) {
          map.setPaintProperty('waterway', 'line-color', waterPal.waterway);
        }
        if (map.getLayer('lezarde-water-shore')) {
          map.setPaintProperty('lezarde-water-shore', 'line-color', waterPal.shore);
          map.setPaintProperty('lezarde-water-shore', 'line-opacity', waterPal.shoreOpacity);
        }
        for (const lblId of ['water_name_point_label', 'water_name_line_label', 'waterway_line_label']) {
          if (map.getLayer(lblId)) {
            map.setPaintProperty(lblId, 'text-color', waterPal.label);
            map.setPaintProperty(lblId, 'text-halo-color', waterPal.halo);
          }
        }
      }
    }
  }, [mapReady, sun, resolvedSkyCondition, resolvedSunshineFactor]);

  // 6. Sync routes & POI markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    for (const m of poiMarkersRef.current) m.remove();
    poiMarkersRef.current = [];

    const activeLoop = loops.find((l) => l.id === selectedLoopId) ?? loops[0];

    const altFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = loops
      .filter((l) => !activeLoop || l.id !== activeLoop.id)
      .map((l) => ({
        type: 'Feature',
        properties: { loopId: l.id },
        geometry: { type: 'LineString', coordinates: l.fullCoords },
      }));
    (map.getSource('alt-routes') as maplibregl.GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features: altFeatures,
    });

    const smoothActive = activeLoop ? buildMapLibreSmoothRoute(activeLoop) : null;
    (map.getSource('active-route') as maplibregl.GeoJSONSource | undefined)?.setData(
      smoothActive ? smoothActive.featureCollection : emptyFC()
    );
    if (map.getLayer('active-route-line')) {
      map.setPaintProperty(
        'active-route-line',
        'line-gradient',
        smoothActive?.lineGradient ?? null
      );
    }
    latestActiveLoopRef.current = activeLoop ?? null;
    sunLayerRef.current?.setActiveRoute(activeLoop ?? null);

    if (!activeLoop) return;

    const placedPts: LatLon[] = [{ lat: start.lat, lon: start.lon }];
    if (destination && mode === 'point-to-point') {
      placedPts.push({ lat: destination.lat, lon: destination.lon });
    }
    const mPerLon = 111320 * Math.cos((start.lat * Math.PI) / 180);
    const isTooClose = (lat: number, lon: number, minM = 135) =>
      placedPts.some((p) => Math.hypot((lat - p.lat) * 111132, (lon - p.lon) * mPerLon) < minM);

    const showSun = hasDirectSun && activeLoop.hasDirectSun;
    const isShadeMode = showSun && activeLoop.effectivePreference === 'shade';

    if (activeLoop.stop) {
      const el = document.createElement('div');
      el.className = isShadeMode
        ? 'bs-stop-marker bs-stop-marker--shade'
        : showSun
          ? 'bs-stop-marker'
          : 'bs-stop-marker bs-stop-marker--muted';
      const stopSvg = Object.hasOwn(STOP_MARKER_SVGS, activeLoop.stop.category)
        ? STOP_MARKER_SVGS[activeLoop.stop.category]
        : undefined;
      if (stopSvg) el.appendChild(createStaticSvgFragment(stopSvg));
      const labelSpan = document.createElement('span');
      labelSpan.textContent = activeLoop.stop.name;
      el.appendChild(labelSpan);
      const m = new maplibregl.Marker({
        element: el,
        anchor: 'bottom',
        offset: [0, -6],
        opacityWhenCovered: '1',
      })
        .setLngLat([activeLoop.stop.lon, activeLoop.stop.lat])
        .addTo(map);
      poiMarkersRef.current.push(m);
      placedPts.push({ lat: activeLoop.stop.lat, lon: activeLoop.stop.lon });
    }

    // Scale minimum separation between waypoint pills with route length so 50-min walks never stack labels
    const minSpotDistM = Math.max(150, Math.min(340, Math.round(activeLoop.distanceMeters * 0.085)));
    for (const sp of activeLoop.spots.slice(0, 4)) {
      if (isTooClose(sp.lat, sp.lon, minSpotDistM)) continue;
      const el = document.createElement('div');
      el.className = isShadeMode
        ? 'bs-spot-marker bs-spot-marker--shade'
        : showSun
          ? 'bs-spot-marker'
          : 'bs-spot-marker bs-spot-marker--muted';
      if (isShadeMode) {
        const nameSpan = document.createElement('span');
        nameSpan.textContent = sp.name;
        const pctSpan = document.createElement('span');
        pctSpan.className = 'bs-spot-pct bs-spot-pct--shade';
        pctSpan.textContent = `${Math.max(0, 100 - sp.sunPct)}% ombre`;
        el.appendChild(nameSpan);
        el.appendChild(pctSpan);
      } else if (showSun) {
        const nameSpan = document.createElement('span');
        nameSpan.textContent = sp.name;
        const pctSpan = document.createElement('span');
        pctSpan.className = 'bs-spot-pct';
        pctSpan.appendChild(document.createTextNode(`${sp.sunPct}% `));
        pctSpan.appendChild(createStaticSvgFragment(SUN_MARKER_SVG));
        el.appendChild(nameSpan);
        el.appendChild(pctSpan);
      } else {
        el.textContent = sp.name;
      }
      const m = new maplibregl.Marker({
        element: el,
        anchor: 'bottom',
        offset: [0, -4],
        opacityWhenCovered: '1',
      })
        .setLngLat([sp.lon, sp.lat])
        .addTo(map);
      poiMarkersRef.current.push(m);
      placedPts.push({ lat: sp.lat, lon: sp.lon });
    }

    if (!walkingLoop && fitTrigger !== lastFittedTriggerRef.current) {
      lastFittedTriggerRef.current = fitTrigger;
      fitLoopBounds(activeLoop);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, loops, selectedLoopId, hasDirectSun, fitTrigger]);

  // 7. Live GPS marker (hidden outside walk mode when start marker is already the GPS dot to avoid double halo)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    if (!userGpsPos || (!walkingLoop && isStartGps)) {
      if (gpsMarkerRef.current) {
        gpsMarkerRef.current.remove();
        gpsMarkerRef.current = null;
        gpsConeRef.current = null;
      }
      return;
    }

    if (!gpsMarkerRef.current) {
      const el = document.createElement('div');
      el.className = 'bs-gps-marker';
      el.title = 'Ma position en direct';
      const cone = document.createElement('div');
      cone.className = 'bs-gps-cone';
      el.appendChild(cone);
      gpsConeRef.current = cone;
      gpsMarkerRef.current = new maplibregl.Marker({
        element: el,
        anchor: 'center',
        rotationAlignment: 'map',
        pitchAlignment: 'map',
        opacityWhenCovered: '1',
      })
        .setLngLat([userGpsPos.lon, userGpsPos.lat])
        .addTo(map);
    } else {
      gpsMarkerRef.current.setLngLat([userGpsPos.lon, userGpsPos.lat]);
    }

    if (gpsConeRef.current) {
      if (userHeadingDeg !== null && Number.isFinite(userHeadingDeg)) {
        gpsConeRef.current.style.opacity = '1';
        gpsMarkerRef.current.setRotation(userHeadingDeg);
      } else {
        gpsConeRef.current.style.opacity = '0';
        gpsMarkerRef.current.setRotation(0);
      }
    }
  }, [mapReady, userGpsPos, userHeadingDeg, walkingLoop, isStartGps]);

  // 7b. Follow the walker on GPS fixes only (never on compass events). Zoom & pitch are framed when
  // following starts (the next fix may interrupt the first ease), then left to the user.
  useEffect(() => {
    const map = mapRef.current;
    if (!walkingLoop || !followGps) {
      followFramingUntilRef.current = null;
      return;
    }
    if (!map || !mapReady || !userGpsPos) return;
    const now = performance.now();
    followFramingUntilRef.current ??= now + FOLLOW_FRAMING_MS;
    const framing =
      now <= followFramingUntilRef.current
        ? { zoom: Math.max(map.getZoom(), 16.8), pitch: 52 }
        : {};
    map.easeTo({ center: [userGpsPos.lon, userGpsPos.lat], ...framing, duration: 600 });
  }, [mapReady, userGpsPos, walkingLoop, followGps]);

  return (
    <div
      ref={containerRef}
      data-walking={walkingLoop ? 'true' : 'false'}
      className="h-full w-full"
    />
  );
});
