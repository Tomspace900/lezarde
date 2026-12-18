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
import { DEST_FLAG_SVG, START_PIN_SVG, STOP_MARKER_SVGS, SUN_MARKER_SVG } from './Icons';

export interface WalkMapHandle {
  fitActiveRoute: () => void;
  flyToPoint: (lat: number, lon: number, zoom?: number) => void;
  resetNorth: () => void;
  setBuildingFocus: (center: LatLon, radiusMeters: number, minBoundsSpanMeters?: number) => void;
  upsertBuildingTile: (pack: BuildingsTilePack) => void;
  hasBuildingTile: (tileKey: string) => boolean;
}

export interface MapPickedLocation {
  lat: number;
  lon: number;
  x: number;
  y: number;
}

interface WalkMapProps {
  mode: RouteMode;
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
  onGlRestore?: () => void;
}

function emptyFC(): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

function createStaticSvgFragment(svgMarkup: string): DocumentFragment {
  const tpl = document.createElement('template');
  tpl.innerHTML = svgMarkup;
  return tpl.content;
}

const DEFAULT_PITCH_3D = 46;
const DEFAULT_BEARING_3D = 0;

type StartMarkerVariant = 'gps' | 'pin';

export const WalkMap = forwardRef<WalkMapHandle, WalkMapProps>(function WalkMap(
  {
    mode,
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
    onGlRestore,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [glRestoreCount, setGlRestoreCount] = useState(0);

  const startMarkerRef = useRef<maplibregl.Marker | null>(null);
  const startMarkerVariantRef = useRef<StartMarkerVariant | null>(null);
  const endMarkerRef = useRef<maplibregl.Marker | null>(null);
  const isDraggingEndRef = useRef(false);
  const endDragTimerRef = useRef<number | null>(null);
  const flyBoundsHandlerRef = useRef<(() => void) | null>(null);
  const pickedMarkerRef = useRef<maplibregl.Marker | null>(null);
  const gpsMarkerRef = useRef<maplibregl.Marker | null>(null);
  const gpsConeRef = useRef<HTMLDivElement | null>(null);
  const poiMarkersRef = useRef<maplibregl.Marker[]>([]);

  const sunLayerRef = useRef<WebGLSunLayer | null>(null);
  const sunLayerVersionRef = useRef<number>(-1);
  const lastFittedTriggerRef = useRef<number>(-1);
  const latestBuildingsRef = useRef<BuildingsPack | null>(buildingsPack ?? null);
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
    map.fitBounds(bounds, {
      padding: getFitPadding(),
      maxZoom: 16.4,
      pitch: DEFAULT_PITCH_3D,
      bearing: DEFAULT_BEARING_3D,
      duration: 480,
    });
  };

  const computeSoftBounds = (lat: number, lon: number, spanMeters = 1850): maplibregl.LngLatBoundsLike => {
    const dLat = spanMeters / 111132.92;
    const dLon = spanMeters / (111319.49 * Math.max(0.05, Math.cos((lat * Math.PI) / 180)));
    return [
      [Math.max(-180, lon - dLon), Math.max(-85, lat - dLat)],
      [Math.min(180, lon + dLon), Math.min(85, lat + dLat)],
    ];
  };

  useImperativeHandle(ref, () => ({
    fitActiveRoute: () => {
      const active = loops.find((l) => l.id === selectedLoopId) ?? loops[0];
      if (active) {
        fitLoopBounds(active);
      } else {
        mapRef.current?.flyTo({
          center: [start.lon, start.lat],
          zoom: 15.6,
          pitch: DEFAULT_PITCH_3D,
          bearing: DEFAULT_BEARING_3D,
        });
      }
    },
    flyToPoint: (lat: number, lon: number, zoom = 15.8) => {
      const map = mapRef.current;
      if (!map) return;
      if (flyBoundsHandlerRef.current) {
        map.off('moveend', flyBoundsHandlerRef.current);
        flyBoundsHandlerRef.current = null;
      }
      const cur = map.getCenter();
      const approxDist = Math.hypot(
        (lat - cur.lat) * 111132,
        (lon - cur.lng) * 111320 * Math.max(0.05, Math.cos((lat * Math.PI) / 180))
      );
      map.setMaxBounds(null);
      if (approxDist > 12_000) {
        // Instant clean jump when switching to a different city
        map.jumpTo({
          center: [lon, lat],
          zoom,
          pitch: DEFAULT_PITCH_3D,
          bearing: DEFAULT_BEARING_3D,
        });
        map.setMaxBounds(computeSoftBounds(lat, lon));
      } else {
        // Apply soft bounds after flyTo settles so mid-city flight is never snapped mid-air
        const applyAfterFlight = () => {
          flyBoundsHandlerRef.current = null;
          const focus = pendingFocusRef.current;
          if (focus) {
            map.setMaxBounds(computeSoftBounds(focus.center.lat, focus.center.lon, Math.max(1850, focus.radius * 1.08)));
          } else {
            map.setMaxBounds(computeSoftBounds(lat, lon));
          }
        };
        flyBoundsHandlerRef.current = applyAfterFlight;
        map.once('moveend', applyAfterFlight);
        map.flyTo({
          center: [lon, lat],
          zoom,
          pitch: DEFAULT_PITCH_3D,
          bearing: DEFAULT_BEARING_3D,
        });
      }
    },
    resetNorth: () => {
      const map = mapRef.current;
      if (!map || !mapReady) return;
      map.easeTo({
        bearing: 0,
        pitch: DEFAULT_PITCH_3D,
        duration: 420,
      });
    },
    setBuildingFocus: (center: LatLon, radiusMeters: number, minBoundsSpanMeters = 1850) => {
      pendingFocusRef.current = { center, radius: Math.max(radiusMeters, minBoundsSpanMeters / 1.08) };
      sunLayerRef.current?.setFocusArea(center, radiusMeters);
      const map = mapRef.current;
      if (map && !flyBoundsHandlerRef.current) {
        map.setMaxBounds(
          computeSoftBounds(center.lat, center.lon, Math.max(minBoundsSpanMeters, radiusMeters * 1.08))
        );
      }
    },
    upsertBuildingTile: (pack: BuildingsTilePack) => {
      if (sunLayerRef.current) {
        sunLayerRef.current.upsertTile(pack);
      } else {
        pendingTilesRef.current.set(pack.tileKey, pack);
      }
    },
    hasBuildingTile: (tileKey: string) => {
      if (sunLayerRef.current) return sunLayerRef.current.hasTile(tileKey);
      return pendingTilesRef.current.has(tileKey);
    },
  }));

  // 1. Initialize MapLibre once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: 'https://tiles.openfreemap.org/styles/positron',
      center: [start.lon, start.lat],
      zoom: 15.6,
      pitch: DEFAULT_PITCH_3D,
      bearing: DEFAULT_BEARING_3D,
      maxZoom: 18.8,
      minZoom: 14.1,
      maxBounds: computeSoftBounds(start.lat, start.lon),
      antialias: true,
      attributionControl: false,
    });
    mapRef.current = map;

    map.on('webglcontextlost', () => {
      sunLayerVersionRef.current = -1;
    });

    map.on('webglcontextrestored', () => {
      if (map.getLayer('lezarde-webgl-sun')) {
        map.removeLayer('lezarde-webgl-sun');
      }
      sunLayerRef.current = null;
      sunLayerVersionRef.current = -1;
      setGlRestoreCount((c) => c + 1);
      cbRef.current.onGlRestore?.();
      map.triggerRepaint();
    });

    map.on('load', () => {
      setMapReady(true);

      for (const layer of map.getStyle().layers ?? []) {
        if (layer.id.includes('building') && layer.type === 'fill') {
          map.setPaintProperty(layer.id, 'fill-opacity', 0.14);
        }
      }

      map.addSource('alt-routes', { type: 'geojson', data: emptyFC() });
      map.addSource('active-route', { type: 'geojson', data: emptyFC() });

      map.addLayer({
        id: 'alt-routes-line',
        type: 'line',
        source: 'alt-routes',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#4A5D73',
          'line-width': 4,
          'line-opacity': 0.34,
          'line-dasharray': [2, 2],
        },
      });

      map.addLayer({
        id: 'active-route-casing',
        type: 'line',
        source: 'active-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#FFFFFF',
          'line-width': 10.5,
          'line-opacity': 0.96,
        },
      });

      map.addLayer({
        id: 'active-route-line',
        type: 'line',
        source: 'active-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': [
            'case',
            ['boolean', ['get', 'inGreenery'], false],
            '#4D7C5F',
            ['boolean', ['get', 'inSun'], false],
            '#E8921A',
            '#4A5D73',
          ],
          'line-width': 6,
          'line-opacity': 1,
        },
      });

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
      map.on('rotate', emitBearing);
      map.on('move', emitBearing);
    });

    return () => {
      setMapReady(false);
      if (endDragTimerRef.current) {
        window.clearTimeout(endDragTimerRef.current);
        endDragTimerRef.current = null;
      }
      if (flyBoundsHandlerRef.current) {
        map.off('moveend', flyBoundsHandlerRef.current);
        flyBoundsHandlerRef.current = null;
      }
      isDraggingEndRef.current = false;
      startMarkerRef.current = null;
      startMarkerVariantRef.current = null;
      endMarkerRef.current = null;
      pickedMarkerRef.current = null;
      gpsMarkerRef.current = null;
      gpsConeRef.current = null;
      poiMarkersRef.current = [];
      lastFittedTriggerRef.current = -1;
      sunLayerRef.current = null;
      sunLayerVersionRef.current = -1;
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

      const marker = new maplibregl.Marker({ element: el, draggable: true, anchor })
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
        endMarkerRef.current = new maplibregl.Marker({ element: el, draggable: true, anchor: 'bottom' })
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
        pickedMarkerRef.current = new maplibregl.Marker({ element: el })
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

    if (sunLayerRef.current && sunLayerVersionRef.current === glRestoreCount) return;

    if (map.getLayer('lezarde-webgl-sun')) {
      map.removeLayer('lezarde-webgl-sun');
    }

    const layer = createWebGLSunLayer();
    sunLayerRef.current = layer;
    sunLayerVersionRef.current = glRestoreCount;

    const beforeId = map.getLayer('alt-routes-line') ? 'alt-routes-line' : undefined;
    map.addLayer(layer, beforeId);

    layer.setEnvironment(latestEnvRef.current);
    if (pendingFocusRef.current) {
      layer.setFocusArea(pendingFocusRef.current.center, pendingFocusRef.current.radius);
    }
    if (pendingTilesRef.current.size > 0) {
      for (const pack of pendingTilesRef.current.values()) {
        layer.upsertTile(pack);
      }
      pendingTilesRef.current.clear();
    } else if (latestBuildingsRef.current) {
      layer.setBuildings(latestBuildingsRef.current);
    }
  }, [mapReady, glRestoreCount]);

  // 4b. Sync legacy monolithic 3D buildings pack (if provided)
  useEffect(() => {
    if (buildingsPack) {
      sunLayerRef.current?.setBuildings(buildingsPack);
    }
  }, [buildingsPack]);

  // 5. Sync physical sun, sky condition, weather shadows & night veil
  useEffect(() => {
    sunLayerRef.current?.setEnvironment({
      sun,
      skyCondition: resolvedSkyCondition,
      sunshineFactor: resolvedSunshineFactor,
    });
  }, [sun, resolvedSkyCondition, resolvedSunshineFactor]);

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

    const activeFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = activeLoop
      ? activeLoop.segments.map((seg) => ({
          type: 'Feature',
          properties: { inSun: seg.inSun, inGreenery: Boolean(seg.inGreenery) },
          geometry: { type: 'LineString', coordinates: seg.coords },
        }))
      : [];
    (map.getSource('active-route') as maplibregl.GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features: activeFeatures,
    });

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
      const m = new maplibregl.Marker({ element: el, anchor: 'bottom', offset: [0, -6] })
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
      const m = new maplibregl.Marker({ element: el, anchor: 'bottom', offset: [0, -4] })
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

    if (walkingLoop && followGps) {
      map.easeTo({
        center: [userGpsPos.lon, userGpsPos.lat],
        zoom: Math.max(map.getZoom(), 16.8),
        pitch: 52,
        duration: 600,
      });
    }
  }, [mapReady, userGpsPos, userHeadingDeg, walkingLoop, followGps, isStartGps]);

  return (
    <div
      ref={containerRef}
      data-walking={walkingLoop ? 'true' : 'false'}
      className="h-full w-full"
    />
  );
});
