import { useEffect, useImperativeHandle, useRef, useState, forwardRef } from 'react';
import maplibregl from 'maplibre-gl';
import type {
  BuildingsPack,
  DatasetMeta,
  LatLon,
  RouteLoop,
  RouteMode,
  SkyCondition,
  StartPoint,
  SunPosition,
} from '../../shared/types';
import { createWebGLSunLayer, type SunEnvironmentParams, type WebGLSunLayer } from '../lib/webglSunEngine';
import { STOP_MARKER_SVGS, SUN_MARKER_SVG } from './Icons';

export interface BordeauxMapHandle {
  fitActiveRoute: () => void;
  flyToPoint: (lat: number, lon: number, zoom?: number) => void;
  set3DView: (enabled: boolean) => void;
}

export interface MapPickedLocation {
  lat: number;
  lon: number;
  x: number;
  y: number;
}

interface BordeauxMapProps {
  mode: RouteMode;
  start: StartPoint;
  destination: StartPoint | null;
  pickedPoint: MapPickedLocation | null;
  meta: DatasetMeta | null;
  buildingsPack: BuildingsPack | null;
  sun: SunPosition;
  hasDirectSun?: boolean;
  skyCondition?: SkyCondition;
  sunshineFactor?: number;
  is3D: boolean;
  loops: RouteLoop[];
  selectedLoopId: string | null;
  fitTrigger?: number;
  walkingLoop: RouteLoop | null;
  userGpsPos: LatLon | null;
  followGps: boolean;
  onSelectLoop: (id: string) => void;
  onPickMapPoint: (pt: MapPickedLocation | null) => void;
  onDragStartPin: (lat: number, lon: number) => void;
  onDragEndPin: (lat: number, lon: number) => void;
  onUserDragMap: () => void;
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
const DEFAULT_BEARING_3D = 20;

export const BordeauxMap = forwardRef<BordeauxMapHandle, BordeauxMapProps>(function BordeauxMap(
  {
    mode,
    start,
    destination,
    pickedPoint,
    meta,
    buildingsPack,
    sun,
    hasDirectSun = true,
    skyCondition,
    sunshineFactor,
    is3D,
    loops,
    selectedLoopId,
    fitTrigger = 0,
    walkingLoop,
    userGpsPos,
    followGps,
    onSelectLoop,
    onPickMapPoint,
    onDragStartPin,
    onDragEndPin,
    onUserDragMap,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [glRestoreCount, setGlRestoreCount] = useState(0);

  const startMarkerRef = useRef<maplibregl.Marker | null>(null);
  const endMarkerRef = useRef<maplibregl.Marker | null>(null);
  const pickedMarkerRef = useRef<maplibregl.Marker | null>(null);
  const gpsMarkerRef = useRef<maplibregl.Marker | null>(null);
  const poiMarkersRef = useRef<maplibregl.Marker[]>([]);

  const sunLayerRef = useRef<WebGLSunLayer | null>(null);
  const sunLayerMetaKeyRef = useRef<string | null>(null);
  const lastFittedTriggerRef = useRef<number>(-1);
  const latestBuildingsRef = useRef<BuildingsPack | null>(buildingsPack);
  const resolvedSkyCondition: SkyCondition =
    skyCondition ?? (!sun.isDay ? 'night' : hasDirectSun ? 'sunny' : 'overcast');
  const resolvedSunshineFactor =
    sunshineFactor ?? (resolvedSkyCondition === 'sunny' ? 1 : resolvedSkyCondition === 'partly-cloudy' ? 0.55 : 0);
  const latestEnvRef = useRef<SunEnvironmentParams>({
    sun,
    skyCondition: resolvedSkyCondition,
    sunshineFactor: resolvedSunshineFactor,
  });
  latestBuildingsRef.current = buildingsPack;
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
    onUserDragMap,
    walkingLoop,
    is3D,
  });
  cbRef.current = {
    onSelectLoop,
    onPickMapPoint,
    onDragStartPin,
    onDragEndPin,
    onUserDragMap,
    walkingLoop,
    is3D,
  };

  const getFitPadding = () => {
    const mobile = window.matchMedia('(max-width: 767px)').matches;
    if (cbRef.current.walkingLoop) {
      return { top: 88, bottom: 155, left: 44, right: 44 };
    }
    if (mobile) {
      return { top: 132, bottom: 300, left: 36, right: 36 };
    }
    return { top: 76, bottom: 120, left: 424, right: 56 };
  };

  const fitLoopBounds = (loop: RouteLoop | undefined) => {
    const map = mapRef.current;
    if (!map || !mapReady || !loop || loop.fullCoords.length < 2) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const c of loop.fullCoords) bounds.extend(c);
    map.fitBounds(bounds, {
      padding: getFitPadding(),
      maxZoom: 16.4,
      pitch: cbRef.current.is3D ? DEFAULT_PITCH_3D : 0,
      bearing: cbRef.current.is3D ? DEFAULT_BEARING_3D : 0,
      duration: 480,
    });
  };

  useImperativeHandle(ref, () => ({
    fitActiveRoute: () => {
      const active = loops.find((l) => l.id === selectedLoopId) ?? loops[0];
      fitLoopBounds(active);
    },
    flyToPoint: (lat: number, lon: number, zoom = 16) => {
      mapRef.current?.flyTo({
        center: [lon, lat],
        zoom,
        pitch: cbRef.current.is3D ? DEFAULT_PITCH_3D : 0,
        bearing: cbRef.current.is3D ? DEFAULT_BEARING_3D : 0,
      });
    },
    set3DView: (enabled: boolean) => {
      const map = mapRef.current;
      if (!map || !mapReady) return;
      map.easeTo({
        pitch: enabled ? DEFAULT_PITCH_3D : 0,
        bearing: enabled ? DEFAULT_BEARING_3D : 0,
        duration: 450,
      });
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
      pitch: is3D ? DEFAULT_PITCH_3D : 0,
      bearing: is3D ? DEFAULT_BEARING_3D : 0,
      maxZoom: 18.8,
      minZoom: 12.2,
      antialias: true,
      attributionControl: false,
    });
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    mapRef.current = map;

    map.on('webglcontextlost', () => {
      // Allow clean re-initialization when the browser restores the WebGL context (common on iOS Safari)
      sunLayerMetaKeyRef.current = null;
    });

    map.on('webglcontextrestored', () => {
      if (map.getLayer('lezarde-webgl-sun')) {
        map.removeLayer('lezarde-webgl-sun');
      }
      sunLayerRef.current = null;
      sunLayerMetaKeyRef.current = null;
      setGlRestoreCount((c) => c + 1);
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
          'line-color': ['case', ['get', 'inSun'], '#E8921A', '#4A5D73'],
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

      // Safe click: opens contextual menu instead of overwriting the current route!
      map.on('click', (e) => {
        if (cbRef.current.walkingLoop) return;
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

      const el = document.createElement('div');
      el.className = 'bs-start-marker';
      el.textContent = mode === 'point-to-point' ? 'A' : '';
      el.title = 'Point de départ (glisser pour déplacer)';
      startMarkerRef.current = new maplibregl.Marker({ element: el, draggable: true })
        .setLngLat([start.lon, start.lat])
        .addTo(map);
      startMarkerRef.current.on('dragend', () => {
        const ll = startMarkerRef.current?.getLngLat();
        if (ll) cbRef.current.onDragStartPin(ll.lat, ll.lng);
      });
    });

    return () => {
      setMapReady(false);
      startMarkerRef.current = null;
      endMarkerRef.current = null;
      pickedMarkerRef.current = null;
      gpsMarkerRef.current = null;
      poiMarkersRef.current = [];
      lastFittedTriggerRef.current = -1;
      sunLayerRef.current = null;
      sunLayerMetaKeyRef.current = null;
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 2. Sync Start (A) & Destination (B) markers
  useEffect(() => {
    const marker = startMarkerRef.current;
    if (marker) {
      marker.setLngLat([start.lon, start.lat]);
      marker.getElement().textContent = mode === 'point-to-point' ? 'A' : '';
    }
  }, [mapReady, start.lat, start.lon, mode]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    if (mode === 'point-to-point' && destination) {
      if (!endMarkerRef.current) {
        const el = document.createElement('div');
        el.className = 'bs-end-marker';
        el.textContent = 'B';
        el.title = 'Destination (glisser pour déplacer)';
        endMarkerRef.current = new maplibregl.Marker({ element: el, draggable: true })
          .setLngLat([destination.lon, destination.lat])
          .addTo(map);
        endMarkerRef.current.on('dragend', () => {
          const ll = endMarkerRef.current?.getLngLat();
          if (ll) cbRef.current.onDragEndPin(ll.lat, ll.lng);
        });
      } else {
        endMarkerRef.current.setLngLat([destination.lon, destination.lat]);
      }
    } else if (endMarkerRef.current) {
      endMarkerRef.current.remove();
      endMarkerRef.current = null;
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

  // 4. Mount Three.js WebGL GPU Shadow & Physical Lighting Engine once map + meta are ready
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !meta) return;

    const metaKey = `${meta.center.lat}:${meta.center.lon}:${glRestoreCount}`;
    if (sunLayerRef.current && sunLayerMetaKeyRef.current === metaKey) return;

    if (map.getLayer('lezarde-webgl-sun')) {
      map.removeLayer('lezarde-webgl-sun');
    }

    const layer = createWebGLSunLayer(meta);
    sunLayerRef.current = layer;
    sunLayerMetaKeyRef.current = metaKey;

    const beforeId = map.getLayer('alt-routes-line') ? 'alt-routes-line' : undefined;
    map.addLayer(layer, beforeId);

    layer.setEnvironment(latestEnvRef.current);
    if (latestBuildingsRef.current) {
      layer.setBuildings(latestBuildingsRef.current);
    }
  }, [mapReady, meta, glRestoreCount]);

  // 4b. Sync IGN 3D buildings into merged GPU BufferGeometry
  useEffect(() => {
    sunLayerRef.current?.setBuildings(buildingsPack);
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
          properties: { inSun: seg.inSun },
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

    if (activeLoop.stop) {
      const el = document.createElement('div');
      el.className = showSun ? 'bs-stop-marker' : 'bs-stop-marker bs-stop-marker--muted';
      const stopSvg = STOP_MARKER_SVGS[activeLoop.stop.category];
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

    for (const sp of activeLoop.spots.slice(0, 4)) {
      if (isTooClose(sp.lat, sp.lon, 140)) continue;
      const el = document.createElement('div');
      el.className = showSun ? 'bs-spot-marker' : 'bs-spot-marker bs-spot-marker--muted';
      if (showSun) {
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

  // 7. Live GPS marker
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !userGpsPos) return;

    if (!gpsMarkerRef.current) {
      const el = document.createElement('div');
      el.className = 'bs-gps-marker';
      el.title = 'Votre position en direct';
      gpsMarkerRef.current = new maplibregl.Marker({ element: el })
        .setLngLat([userGpsPos.lon, userGpsPos.lat])
        .addTo(map);
    } else {
      gpsMarkerRef.current.setLngLat([userGpsPos.lon, userGpsPos.lat]);
    }

    if (walkingLoop && followGps) {
      map.easeTo({
        center: [userGpsPos.lon, userGpsPos.lat],
        zoom: Math.max(map.getZoom(), 16.8),
        pitch: is3D ? 52 : 0,
        duration: 600,
      });
    }
  }, [mapReady, userGpsPos, walkingLoop, followGps, is3D]);

  return (
    <div
      ref={containerRef}
      data-walking={walkingLoop ? 'true' : 'false'}
      className="h-full w-full"
    />
  );
});
