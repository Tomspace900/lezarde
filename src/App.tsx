import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tabs } from '@base-ui/react/tabs';
import type {
  BuildingsPack,
  ConfigResponse,
  DatasetMeta,
  LatLon,
  RouteLoop,
  RouteMode,
  RoutesResponse,
  SkyCondition,
  StartPoint,
  StopCategory,
  WeatherDay,
  WeatherResponse,
} from '../shared/types';
import { getParisInstant, getParisTodayDate, getSunPositionClient } from './lib/sun';
import { computeLoopProgress } from './lib/gpx';
import { setWalkActiveForPwa } from './lib/pwaUpdate';
import { BordeauxMap, type BordeauxMapHandle, type MapPickedLocation } from './components/BordeauxMap';
import { TopHud } from './components/TopHud';
import { SunDock } from './components/SunDock';
import { FilterChipsBar } from './components/FilterChipsBar';
import { RouteDeck } from './components/RouteDeck';
import { WalkHud } from './components/WalkHud';
import { MapClickMenu } from './components/MapClickMenu';
import { IosInstallDialog } from './components/IosInstallDialog';
import { WeatherIcon } from './components/Icons';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

function detectIosNonStandalone(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return isIos && !isStandalone;
}

const DEFAULT_START: StartPoint = {
  label: 'Place Saint-Michel, 33000 Bordeaux',
  lat: 44.8344,
  lon: -0.5653,
};

const CLIENT_ROUTE_CACHE_MAX = 48;

function buildRouteCacheKey(args: {
  mode: RouteMode;
  startLat: number;
  startLon: number;
  destLat?: number;
  destLon?: number;
  date: string;
  minutes: number;
  duration: number;
  stop: StopCategory;
}): string {
  const destPart =
    args.mode === 'point-to-point' && args.destLat !== undefined && args.destLon !== undefined
      ? `${args.destLat.toFixed(5)},${args.destLon.toFixed(5)}`
      : '-';
  return `${args.mode}|${args.startLat.toFixed(5)},${args.startLon.toFixed(5)}|${destPart}|${args.date}|${args.minutes}|${args.duration}|${args.stop}`;
}

function getCachedRoute(
  cache: Map<string, RoutesResponse>,
  key: string
): RoutesResponse | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  // Promote to MRU
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function setCachedRoute(
  cache: Map<string, RoutesResponse>,
  key: string,
  value: RoutesResponse
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= CLIENT_ROUTE_CACHE_MAX) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function pickDefaultMinutesForDay(day: WeatherDay): number {
  if (day.bestWindow) {
    return day.bestWindow.startHour * 60 + 30;
  }
  if (day.leastBadSlot) {
    return day.leastBadSlot.hour * 60 + 15;
  }
  if (day.hours.length > 0) {
    const daytime = day.hours.filter((h) => h.isDay);
    const pool = daytime.length > 0 ? daytime : day.hours;
    const leastRainy = [...pool].sort(
      (a, b) =>
        a.rainMm - b.rainMm ||
        a.rainProb - b.rainProb ||
        a.cloudCover - b.cloudCover ||
        Math.abs(a.hour - 13) - Math.abs(b.hour - 13)
    )[0];
    if (leastRainy) return leastRainy.hour * 60 + 15;
  }
  return 13 * 60;
}

export function App() {
  const mapRef = useRef<BordeauxMapHandle | null>(null);

  const [meta, setMeta] = useState<DatasetMeta | null>(null);
  const [mode, setMode] = useState<RouteMode>('loop');

  const [start, setStart] = useState<StartPoint>(DEFAULT_START);
  const [startInput, setStartInput] = useState(DEFAULT_START.label);
  const [isStartGps, setIsStartGps] = useState(false);

  const [destination, setDestination] = useState<StartPoint | null>(null);
  const [destInput, setDestInput] = useState('');

  const [pickedPoint, setPickedPoint] = useState<MapPickedLocation | null>(null);
  const [pickedLabel, setPickedLabel] = useState('Point sur la carte');

  const [weather, setWeather] = useState<WeatherResponse | null>(null);
  const [bootReady, setBootReady] = useState(false);
  const [selectedDayIdx, setSelectedDayIdx] = useState(0);
  const [selectedDate, setSelectedDate] = useState(() => getParisTodayDate());
  const [minutesOfDay, setMinutesOfDay] = useState(780);
  const [showRainyRoutes, setShowRainyRoutes] = useState(false);

  const [durationMin, setDurationMin] = useState<number>(25);
  const [stopType, setStopType] = useState<StopCategory>('none');
  const [is3D, setIs3D] = useState(true);

  const [mobileLocationOpen, setMobileLocationOpen] = useState(false);
  const [desktopLocationOpen, setDesktopLocationOpen] = useState(false);

  const [buildingsPack, setBuildingsPack] = useState<BuildingsPack | null>(null);
  const buildingsCenterRef = useRef<LatLon | null>(null);

  const [routesData, setRoutesData] = useState<RoutesResponse | null>(null);
  const [routesLoading, setRoutesLoading] = useState(true);
  const [selectedLoopId, setSelectedLoopId] = useState<string | null>(null);
  const [fitTrigger, setFitTrigger] = useState(0);

  const routeCacheRef = useRef<Map<string, RoutesResponse>>(new Map());
  const geometryKeyRef = useRef<string>('');
  const pendingFitRef = useRef(true);
  const selectedLoopIdRef = useRef<string | null>(null);
  selectedLoopIdRef.current = selectedLoopId;

  // Live Walk Mode & GPS
  const [walkingLoop, setWalkingLoop] = useState<RouteLoop | null>(null);
  const [userGpsPos, setUserGpsPos] = useState<LatLon | null>(null);
  const [followGps, setFollowGps] = useState(true);
  const [walkGpsStatus, setWalkGpsStatus] = useState('Recherche GPS…');
  const [walkMetrics, setWalkMetrics] = useState('');
  const gpsWatchRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const walkSessionIdRef = useRef(0);
  const walkProgressIdxRef = useRef(0);
  const walkFitTimerRef = useRef<number | null>(null);
  const reverseStartAbortRef = useRef<AbortController | null>(null);
  const reverseDestAbortRef = useRef<AbortController | null>(null);

  // PWA Install Prompt & iOS Safari Guide
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isIosInstallable] = useState(() => detectIosNonStandalone());
  const [iosInstallOpen, setIosInstallOpen] = useState(false);

  const [toast, setToast] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string, ms = 3600) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), ms);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (walkFitTimerRef.current) window.clearTimeout(walkFitTimerRef.current);
      reverseStartAbortRef.current?.abort();
      reverseDestAbortRef.current?.abort();
    };
  }, []);

  const sun = useMemo(
    () => getSunPositionClient(getParisInstant(selectedDate, minutesOfDay), start.lat, start.lon),
    [selectedDate, minutesOfDay, start.lat, start.lon]
  );

  const activeDay = weather?.days?.[selectedDayIdx];
  const otherDay = weather?.days?.[selectedDayIdx === 0 ? 1 : 0];
  const currentWeatherSlot = useMemo(() => {
    const hour = Math.floor(minutesOfDay / 60);
    return activeDay?.hours.find((h) => h.hour === hour);
  }, [activeDay, minutesOfDay]);

  const effectiveSkyCondition: SkyCondition = !sun.isDay
    ? 'night'
    : currentWeatherSlot
      ? currentWeatherSlot.skyCondition
      : (routesData?.weather?.skyCondition ?? 'sunny');
  const effectiveHasDirectSun =
    sun.isDay && (effectiveSkyCondition === 'sunny' || effectiveSkyCondition === 'partly-cloudy');
  const effectiveSunshineFactor = !sun.isDay
    ? 0
    : currentWeatherSlot
      ? currentWeatherSlot.sunshineFactor
      : (routesData?.weather?.sunshineFactor ??
          (effectiveSkyCondition === 'sunny'
            ? 1
            : effectiveSkyCondition === 'partly-cloudy'
              ? 0.55
              : 0));

  const selectDay = useCallback(
    (idx: number) => {
      setSelectedDayIdx(idx);
      setShowRainyRoutes(false);
      const day = weather?.days?.[idx];
      if (day) {
        setSelectedDate(day.date);
        setMinutesOfDay(pickDefaultMinutesForDay(day));
      }
    },
    [weather]
  );

  const isInsideBordeaux = useCallback(
    (lat: number, lon: number) => {
      if (!meta) return true;
      const b = meta.bbox;
      return lat >= b.south && lat <= b.north && lon >= b.west && lon <= b.east;
    },
    [meta]
  );

  useEffect(() => {
    const handler = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  // Sync dynamic <meta name="theme-color"> for day (#FAF6EE) vs night (#1E293B)
  const isNightTheme = !sun.isDay || effectiveSkyCondition === 'night';
  useEffect(() => {
    const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.content = isNightTheme ? '#1E293B' : '#FAF6EE';
    }
  }, [isNightTheme]);

  // Never let a Service Worker update reload the app mid-walk
  useEffect(() => {
    setWalkActiveForPwa(walkingLoop !== null);
  }, [walkingLoop]);

  const handleInstallPwa = async () => {
    if (installPrompt) {
      await installPrompt.prompt();
      const res = await installPrompt.userChoice;
      if (res.outcome === 'accepted') {
        setInstallPrompt(null);
        showToast('Lézarde installée sur ton écran !');
      }
      return;
    }
    if (isIosInstallable) {
      setIosInstallOpen(true);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      const [cfgRes, weatherRes] = await Promise.allSettled([
        fetch('/api/config', { signal: controller.signal }).then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return (await r.json()) as ConfigResponse;
        }),
        fetch(`/api/weather?lat=${DEFAULT_START.lat}&lon=${DEFAULT_START.lon}`, {
          signal: controller.signal,
        }).then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return (await r.json()) as WeatherResponse;
        }),
      ]);

      if (controller.signal.aborted) return;

      if (cfgRes.status === 'fulfilled' && cfgRes.value?.meta && cfgRes.value?.defaultStart) {
        setMeta(cfgRes.value.meta);
        setStart(cfgRes.value.defaultStart);
        setStartInput(cfgRes.value.defaultStart.label);
      }

      if (weatherRes.status === 'fulfilled' && Array.isArray(weatherRes.value?.days)) {
        setWeather(weatherRes.value);
        const today = weatherRes.value.days[0];
        if (today) {
          setSelectedDate(today.date);
          setMinutesOfDay(pickDefaultMinutesForDay(today));
        }
      }

      setBootReady(true);
    })();
    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    const focusLat = mode === 'point-to-point' && destination ? (start.lat + destination.lat) / 2 : start.lat;
    const focusLon = mode === 'point-to-point' && destination ? (start.lon + destination.lon) / 2 : start.lon;
    const prev = buildingsCenterRef.current;
    const mPerLon = 111320 * Math.cos((focusLat * Math.PI) / 180);
    if (prev && Math.hypot((focusLat - prev.lat) * 111132, (focusLon - prev.lon) * mPerLon) < 320) return;

    const controller = new AbortController();
    fetch(`/api/buildings?lat=${focusLat}&lon=${focusLon}&radius=1050&v=2`, {
      signal: controller.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as BuildingsPack;
      })
      .then((pack) => {
        if (controller.signal.aborted || !Array.isArray(pack?.buildings)) return;
        buildingsCenterRef.current = { lat: focusLat, lon: focusLon };
        setBuildingsPack(pack);
      })
      .catch(() => {});
    return () => {
      controller.abort();
    };
  }, [start.lat, start.lon, destination, mode]);

  useEffect(() => {
    if (!pickedPoint) return;
    setPickedLabel('Recherche de l’adresse…');
    let cancelled = false;
    fetch(`/api/reverse?lat=${pickedPoint.lat}&lon=${pickedPoint.lon}`)
      .then((r) => r.json())
      .then((d: { label?: string }) => {
        if (!cancelled) setPickedLabel(d.label ?? `${pickedPoint.lat.toFixed(4)}, ${pickedPoint.lon.toFixed(4)}`);
      })
      .catch(() => {
        if (!cancelled) setPickedLabel(`${pickedPoint.lat.toFixed(4)}, ${pickedPoint.lon.toFixed(4)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [pickedPoint]);

  const applyRoutesResponse = useCallback((data: RoutesResponse, shouldFit: boolean) => {
    setRoutesData(data);
    const nextLoops = data.loops ?? [];
    const currentId = selectedLoopIdRef.current;
    const nextSelectedId =
      !shouldFit && currentId && nextLoops.some((l) => l.id === currentId)
        ? currentId
        : (nextLoops[0]?.id ?? null);
    setSelectedLoopId(nextSelectedId);
    if (shouldFit && nextLoops.length > 0) {
      setFitTrigger((v) => v + 1);
    }
    if (nextLoops[0]) {
      const top = nextLoops[0];
      const sunDesc = top.hasDirectSun
        ? `${top.sunPct}% au soleil`
        : top.skyCondition === 'rain'
          ? 'parcours calme sous la pluie'
          : top.skyCondition === 'overcast'
            ? 'parcours calme par ciel couvert'
            : 'parcours de nuit';
      setAnnouncement(
        `${nextLoops.length} idées de balades trouvées. ${top.title}, ${top.durationMin} minutes, ${sunDesc}.`
      );
    }
  }, []);

  const routeDelayRef = useRef(60);
  useEffect(() => {
    if (!bootReady) return;
    if (mode === 'point-to-point' && !destination) {
      setRoutesLoading(false);
      setRoutesData(null);
      setSelectedLoopId(null);
      return;
    }

    // Track whether route-defining geometry changed (NOT time/date!) so we only fitBounds
    // when the route area/type/duration/stop actually changes — never on time scrubbing.
    const geometryKey = `${mode}|${start.lat.toFixed(5)},${start.lon.toFixed(5)}|${
      mode === 'point-to-point' && destination
        ? `${destination.lat.toFixed(5)},${destination.lon.toFixed(5)}`
        : '-'
    }|${durationMin}|${stopType}`;
    if (geometryKey !== geometryKeyRef.current) {
      geometryKeyRef.current = geometryKey;
      pendingFitRef.current = true;
    }

    const cacheKey = buildRouteCacheKey({
      mode,
      startLat: start.lat,
      startLon: start.lon,
      destLat: destination?.lat,
      destLon: destination?.lon,
      date: selectedDate,
      minutes: minutesOfDay,
      duration: durationMin,
      stop: stopType,
    });

    // 1. Client-side Route LRU Cache HIT -> instant 0 ms update, zero network round-trip!
    const cached = getCachedRoute(routeCacheRef.current, cacheKey);
    if (cached) {
      routeDelayRef.current = 60;
      const shouldFit = pendingFitRef.current;
      pendingFitRef.current = false;
      setRoutesLoading(false);
      applyRoutesResponse(cached, shouldFit);
      return;
    }

    // 2. Cache MISS -> debounced, abortable fetch with stale-while-revalidate (keepPreviousData)
    const delay = routeDelayRef.current;
    routeDelayRef.current = 60;
    const controller = new AbortController();

    const timer = window.setTimeout(async () => {
      setRoutesLoading(true);
      try {
        const hh = String(Math.floor(minutesOfDay / 60)).padStart(2, '0');
        const mm = String(minutesOfDay % 60).padStart(2, '0');
        const params = new URLSearchParams({
          mode,
          lat: String(start.lat),
          lon: String(start.lon),
          time: `${selectedDate}T${hh}:${mm}`,
          duration: String(durationMin),
          sunPriority: '0.82',
          stop: stopType,
        });
        if (mode === 'point-to-point' && destination) {
          params.set('endLat', String(destination.lat));
          params.set('endLon', String(destination.lon));
        }

        const res = await fetch(`/api/routes?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as RoutesResponse;
        if (controller.signal.aborted) return;

        if (!data.error) {
          setCachedRoute(routeCacheRef.current, cacheKey, data);
        }
        const shouldFit = pendingFitRef.current;
        pendingFitRef.current = false;
        applyRoutesResponse(data, shouldFit);
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        // Keep previous routes visible instead of blanking out on transient fetch error
        setRoutesData((prev) => prev);
      } finally {
        if (!controller.signal.aborted) {
          setRoutesLoading(false);
        }
      }
    }, delay);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    bootReady,
    mode,
    start.lat,
    start.lon,
    destination,
    selectedDate,
    minutesOfDay,
    durationMin,
    stopType,
    applyRoutesResponse,
  ]);

  const reverseAndApplyStart = useCallback(
    async (lat: number, lon: number, knownLabel?: string) => {
      if (!isInsideBordeaux(lat, lon)) {
        showToast('Ce point est hors de la zone bordelaise couverte.');
        return;
      }
      reverseStartAbortRef.current?.abort();
      setIsStartGps(false);
      if (knownLabel && knownLabel !== 'Recherche de l’adresse…') {
        setStart({ lat, lon, label: knownLabel });
        setStartInput(knownLabel);
        return;
      }
      const controller = new AbortController();
      reverseStartAbortRef.current = controller;
      setStart({ lat, lon, label: 'Recherche de l’adresse…' });
      setStartInput('Recherche de l’adresse…');
      try {
        const res = await fetch(`/api/reverse?lat=${lat}&lon=${lon}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const d = (await res.json()) as { label?: string };
        if (controller.signal.aborted) return;
        const lbl = d.label ?? `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
        setStart({ lat, lon, label: lbl });
        setStartInput(lbl);
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        const lbl = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
        setStart({ lat, lon, label: lbl });
        setStartInput(lbl);
      }
    },
    [isInsideBordeaux, showToast]
  );

  const reverseAndApplyDest = useCallback(
    async (lat: number, lon: number, knownLabel?: string) => {
      if (!isInsideBordeaux(lat, lon)) {
        showToast('Cette destination est hors de la zone bordelaise couverte.');
        return;
      }
      reverseDestAbortRef.current?.abort();
      setMode('point-to-point');
      if (knownLabel && knownLabel !== 'Recherche de l’adresse…') {
        setDestination({ lat, lon, label: knownLabel });
        setDestInput(knownLabel);
        return;
      }
      const controller = new AbortController();
      reverseDestAbortRef.current = controller;
      setDestination({ lat, lon, label: 'Recherche de l’adresse…' });
      setDestInput('Recherche de l’adresse…');
      try {
        const res = await fetch(`/api/reverse?lat=${lat}&lon=${lon}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const d = (await res.json()) as { label?: string };
        if (controller.signal.aborted) return;
        const lbl = d.label ?? `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
        setDestination({ lat, lon, label: lbl });
        setDestInput(lbl);
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        const lbl = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
        setDestination({ lat, lon, label: lbl });
        setDestInput(lbl);
      }
    },
    [isInsideBordeaux, showToast]
  );

  const handleUseCurrentLocation = useCallback(() => {
    if (!('geolocation' in navigator)) {
      showToast('Géolocalisation non disponible sur ce navigateur.');
      return;
    }
    if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      showToast('Sur smartphone, le GPS (et la PWA) exigent HTTPS — ok sur localhost ou après déploiement.', 5000);
      return;
    }
    showToast('On te repère au soleil…', 1800);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        setUserGpsPos({ lat: latitude, lon: longitude });
        if (!isInsideBordeaux(latitude, longitude)) {
          showToast('Position GPS hors de Bordeaux — point de départ conservé.', 4000);
          return;
        }
        setIsStartGps(true);
        setStart({ lat: latitude, lon: longitude, label: 'Votre position' });
        setStartInput('Votre position');
        mapRef.current?.flyToPoint(latitude, longitude, 16);
        showToast('Départ calé sur ta position', 2200);
      },
      (err) => {
        showToast(err.code === 1 ? 'Autorisation de position refusée.' : 'Impossible de récupérer le GPS.');
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  }, [isInsideBordeaux, showToast]);

  const handleSwapEndpoints = () => {
    if (!destination) return;
    const prevStart = start;
    const prevDest = destination;
    setIsStartGps(false);
    setStart(prevDest);
    setStartInput(prevDest.label);
    setDestination(prevStart);
    setDestInput(prevStart.label);
  };

  const stopWalkMode = useCallback((refit = true) => {
    walkSessionIdRef.current++;
    walkProgressIdxRef.current = 0;
    setWalkingLoop(null);
    if (gpsWatchRef.current !== null) {
      navigator.geolocation.clearWatch(gpsWatchRef.current);
      gpsWatchRef.current = null;
    }
    if (wakeLockRef.current) {
      void wakeLockRef.current.release().catch(() => {});
      wakeLockRef.current = null;
    }
    if (walkFitTimerRef.current) {
      window.clearTimeout(walkFitTimerRef.current);
      walkFitTimerRef.current = null;
    }
    if (refit) {
      walkFitTimerRef.current = window.setTimeout(() => mapRef.current?.fitActiveRoute(), 120);
    }
  }, []);

  const acquireWakeLock = useCallback(async (sessionId: number) => {
    if (!('wakeLock' in navigator)) return;
    if (wakeLockRef.current && !wakeLockRef.current.released) return;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (walkSessionIdRef.current !== sessionId) {
        void sentinel.release().catch(() => {});
        return;
      }
      sentinel.addEventListener('release', () => {
        if (wakeLockRef.current === sentinel) {
          wakeLockRef.current = null;
        }
      });
      wakeLockRef.current = sentinel;
    } catch {
      // ignore (battery saver or unsupported state)
    }
  }, []);

  const startGpsWatch = useCallback(
    (loop: RouteLoop, sessionId: number) => {
      if (!('geolocation' in navigator)) {
        setWalkGpsStatus('En balade (GPS indisponible)');
        return;
      }
      if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        setWalkGpsStatus('GPS mobile requiert HTTPS');
        showToast('En HTTP sur mobile, le GPS est bloqué — ouvre Maps ou passe en HTTPS.', 4500);
        return;
      }

      setWalkGpsStatus('Recherche GPS…');
      if (gpsWatchRef.current !== null) navigator.geolocation.clearWatch(gpsWatchRef.current);

      gpsWatchRef.current = navigator.geolocation.watchPosition(
        (pos) => {
          if (walkSessionIdRef.current !== sessionId) return;
          const { latitude, longitude, accuracy } = pos.coords;
          setUserGpsPos({ lat: latitude, lon: longitude });
          const prog = computeLoopProgress(
            loop.fullCoords,
            latitude,
            longitude,
            walkProgressIdxRef.current
          );
          walkProgressIdxRef.current = prog.matchedIdx;
          const remKm = (prog.remainingMeters / 1000).toFixed(2).replace('.', ',');
          const remMin = Math.max(1, Math.round(prog.remainingMeters / 75));
          setWalkGpsStatus(
            prog.offTrackMeters > 60
              ? `À ${Math.round(prog.offTrackMeters)} m du tracé · ±${Math.round(accuracy)} m`
              : `En train de lézarder · ±${Math.round(accuracy)} m`
          );
          const sunTag = loop.hasDirectSun
            ? `${loop.sunPct}% au soleil`
            : loop.skyCondition === 'rain'
              ? 'Pluie'
              : loop.skyCondition === 'overcast'
                ? 'Couvert'
                : 'Nuit';
          setWalkMetrics(`Reste ~${remMin} min (${remKm} km) · ${sunTag}`);
        },
        (err) => {
          setWalkGpsStatus(err.code === 1 ? 'GPS refusé · Suivi carte' : 'Signal GPS faible');
        },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
      );
    },
    [showToast]
  );

  const startWalkMode = useCallback(
    async (loop: RouteLoop) => {
      const sessionId = ++walkSessionIdRef.current;
      walkProgressIdxRef.current = 0;
      setPickedPoint(null);
      setMobileLocationOpen(false);
      setDesktopLocationOpen(false);
      setSelectedLoopId(loop.id);
      setWalkingLoop(loop);
      setFollowGps(true);

      const km = (loop.distanceMeters / 1000).toFixed(1).replace('.', ',');
      const walkPrefix = loop.hasDirectSun
        ? `${loop.sunPct}% au soleil`
        : 'Parcours calme';
      setWalkMetrics(`${walkPrefix} · ${loop.durationMin} min (${km} km)`);

      await acquireWakeLock(sessionId);
      if (walkSessionIdRef.current !== sessionId) return;

      startGpsWatch(loop, sessionId);
    },
    [acquireWakeLock, startGpsWatch]
  );

  // Re-acquire screen WakeLock and refresh GPS watch when returning from background during a walk
  useEffect(() => {
    if (!walkingLoop) return;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const sessionId = walkSessionIdRef.current;
      void acquireWakeLock(sessionId);
      startGpsWatch(walkingLoop, sessionId);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [walkingLoop, acquireWakeLock, startGpsWatch]);

  useEffect(() => () => stopWalkMode(false), [stopWalkMode]);

  const loops = routesData?.loops ?? [];
  const isDay = routesData?.sun?.isDay ?? sun.isDay;

  const handleSelectMinutes = useCallback((mins: number, immediate?: boolean) => {
    routeDelayRef.current = immediate ? 40 : 180;
    setMinutesOfDay(mins);
  }, []);

  const handleToggle3D = useCallback((pressed: boolean) => {
    setIs3D(pressed);
    mapRef.current?.set3DView(pressed);
  }, []);

  const handleRecenter = useCallback(() => {
    mapRef.current?.fitActiveRoute();
  }, []);

  const handleModeChange = useCallback((nextMode: RouteMode) => {
    setMode(nextMode);
    setPickedPoint(null);
  }, []);

  const handleUserSelectLoop = useCallback((id: string) => {
    setSelectedLoopId(id);
    setFitTrigger((v) => v + 1);
  }, []);

  const desktopSunnySummary = useMemo(() => {
    if (!activeDay || !activeDay.verdict.canWalkInSun || !activeDay.bestWindow) return null;
    const bw = activeDay.bestWindow;
    const pw = activeDay.possibleWindow;
    const skyCondition: SkyCondition = bw.cloudCover <= 30 ? 'sunny' : 'partly-cloudy';
    const text = pw
      ? `Meilleur moment : ${bw.startHour}h–${bw.endHour}h · Possible ${pw.startHour}h–${pw.endHour}h`
      : `Meilleur moment : ${bw.startHour}h–${bw.endHour}h · ${Math.round(bw.temp)}°`;
    return { text, skyCondition, weatherLabel: bw.weatherLabel };
  }, [activeDay]);

  const dayTabs = (
    <Tabs.Root value={String(selectedDayIdx)} onValueChange={(v) => selectDay(Number(v))}>
      <Tabs.List className="inline-flex rounded-full bg-[#EAE0CF]/85 p-0.5" aria-label="Jour">
        <Tabs.Tab
          value="0"
          className="min-h-6.5 cursor-pointer rounded-full px-2 text-[11px] font-semibold text-[#5C544B] transition hover:text-[#1F1B16] data-[active]:bg-white data-[active]:text-[#1F1B16] data-[active]:shadow-xs md:px-2.5 md:text-xs"
        >
          Auj.
        </Tabs.Tab>
        <Tabs.Tab
          value="1"
          className="min-h-6.5 cursor-pointer rounded-full px-2 text-[11px] font-semibold text-[#5C544B] transition hover:text-[#1F1B16] data-[active]:bg-white data-[active]:text-[#1F1B16] data-[active]:shadow-xs md:px-2.5 md:text-xs"
        >
          Dem.
        </Tabs.Tab>
      </Tabs.List>
    </Tabs.Root>
  );

  const sharedFilterProps = {
    mode,
    start,
    startInput,
    isStartGps,
    destination,
    destInput,
    durationMin,
    stopType,
    onModeChange: handleModeChange,
    onStartInputChange: setStartInput,
    onSelectStart: (item: { lat: number; lon: number; label: string }) => {
      setIsStartGps(false);
      setStart({ lat: item.lat, lon: item.lon, label: item.label });
      setStartInput(item.label);
      mapRef.current?.flyToPoint(item.lat, item.lon, 15.8);
    },
    onLocate: handleUseCurrentLocation,
    onDestInputChange: setDestInput,
    onSelectDest: (item: { lat: number; lon: number; label: string }) => {
      setDestination({ lat: item.lat, lon: item.lon, label: item.label });
      setDestInput(item.label);
    },
    onClearDest: () => {
      setDestination(null);
      setDestInput('');
    },
    onSwapEndpoints: handleSwapEndpoints,
    onDurationChange: setDurationMin,
    onStopChange: setStopType,
  };

  const sharedDeckProps = {
    mode,
    destination,
    day: activeDay,
    otherDay,
    loops,
    selectedLoopId,
    isDay,
    hasDirectSun: effectiveHasDirectSun,
    loading: routesLoading,
    error: routesData?.error,
    showRainyRoutes,
    onShowRainyRoutes: () => setShowRainyRoutes(true),
    onSwitchDay: () => selectDay(selectedDayIdx === 0 ? 1 : 0),
    onSelectLoop: handleUserSelectLoop,
    onStartWalk: (loop: RouteLoop) => void startWalkMode(loop),
  };

  return (
    <div className="relative h-dvh w-dvw overflow-hidden bg-[#FAF6EE]">
      {/* FULL-BLEED 3D MAP */}
      <main className="absolute inset-0" aria-label="Carte 3D interactive Lézarde">
        <BordeauxMap
          ref={mapRef}
          mode={mode}
          start={start}
          destination={destination}
          pickedPoint={pickedPoint}
          meta={meta}
          buildingsPack={buildingsPack}
          sun={sun}
          hasDirectSun={effectiveHasDirectSun}
          skyCondition={effectiveSkyCondition}
          sunshineFactor={effectiveSunshineFactor}
          is3D={is3D}
          loops={loops}
          selectedLoopId={selectedLoopId}
          fitTrigger={fitTrigger}
          walkingLoop={walkingLoop}
          userGpsPos={userGpsPos}
          followGps={followGps}
          onSelectLoop={handleUserSelectLoop}
          onPickMapPoint={(pt) => setPickedPoint(pt)}
          onDragStartPin={(lat, lon) => void reverseAndApplyStart(lat, lon)}
          onDragEndPin={(lat, lon) => void reverseAndApplyDest(lat, lon)}
          onUserDragMap={() => {
            if (walkingLoop && followGps) setFollowGps(false);
          }}
        />

        {pickedPoint && !walkingLoop && (
          <MapClickMenu
            point={pickedPoint}
            addressLabel={pickedLabel}
            onSetStart={() => {
              const pt = pickedPoint;
              const lbl = pickedLabel;
              setPickedPoint(null);
              void reverseAndApplyStart(pt.lat, pt.lon, lbl);
            }}
            onSetDestination={() => {
              const pt = pickedPoint;
              const lbl = pickedLabel;
              setPickedPoint(null);
              void reverseAndApplyDest(pt.lat, pt.lon, lbl);
            }}
            onClose={() => setPickedPoint(null)}
          />
        )}

        {/* Top-Right Floating Map Controls (Desktop always + Mobile during Walk Mode) */}
        <TopHud
          is3D={is3D}
          canInstallPwa={Boolean(installPrompt) || isIosInstallable}
          onToggle3D={handleToggle3D}
          onRecenter={handleRecenter}
          onInstallPwa={() => void handleInstallPwa()}
          className={walkingLoop ? '' : 'hidden md:flex'}
        />

        {/* Subtle Desktop Map Legend tucked beneath TopHud */}
        {!walkingLoop && (
          <div
            aria-label="Légende de la carte"
            className="pointer-events-none absolute top-[calc(max(14px,env(safe-area-inset-top))+46px)] right-[max(14px,env(safe-area-inset-right))] z-10 hidden items-center gap-3 rounded-full border border-[#1F1B16]/10 bg-[#FAF6EE]/92 px-3 py-1.5 text-[11px] font-medium text-[#5C544B] shadow-sm backdrop-blur-md select-none md:inline-flex"
          >
            {effectiveHasDirectSun ? (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <i className="h-2.5 w-2.5 rounded-full bg-[#E8921A]" /> Au soleil
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <i className="h-2.5 w-2.5 rounded-full bg-[#4A5D73]" /> À l’ombre
                </span>
              </>
            ) : (
              <span className="inline-flex items-center gap-1.5">
                <i className="h-2.5 w-2.5 rounded-full bg-[#4A5D73]" />
                <WeatherIcon
                  skyCondition={effectiveSkyCondition}
                  weatherLabel={currentWeatherSlot?.weatherLabel}
                  size={14}
                />
                {effectiveSkyCondition === 'rain'
                  ? 'Pluie — trajet calme (0% soleil)'
                  : effectiveSkyCondition === 'overcast'
                    ? 'Couvert — pas de soleil direct'
                    : 'Nuit — parcours calme'}
              </span>
            )}
          </div>
        )}

        {/* Desktop Bottom-Center Floating SunDock over the 3D Map */}
        {!walkingLoop && (
          <div className="pointer-events-none absolute right-[max(16px,env(safe-area-inset-right))] bottom-[max(20px,env(safe-area-inset-bottom))] left-[calc(max(14px,env(safe-area-inset-left))+398px)] z-10 hidden justify-center select-none md:flex">
            <SunDock
              day={activeDay}
              minutesOfDay={minutesOfDay}
              sun={sun}
              weatherSlot={currentWeatherSlot}
              skyCondition={effectiveSkyCondition}
              hasDirectSun={effectiveHasDirectSun}
              onSelectMinutes={handleSelectMinutes}
              className="pointer-events-auto w-full max-w-[540px]"
            />
          </div>
        )}

        {/* Toast Notifications */}
        {toast && (
          <div
            role="status"
            aria-live="polite"
            className="absolute top-[calc(max(12px,env(safe-area-inset-top))+96px)] left-1/2 z-30 max-w-[min(92dvw,420px)] -translate-x-1/2 rounded-full bg-[#1F1B16]/94 px-4 py-2 text-center text-xs font-medium text-[#FAF6EE] shadow-xl md:top-[calc(max(14px,env(safe-area-inset-top))+56px)]"
          >
            {toast}
          </div>
        )}

        {/* Walk Mode HUD */}
        {walkingLoop && (
          <WalkHud
            loop={walkingLoop}
            gpsStatus={walkGpsStatus}
            metricsText={walkMetrics}
            followGps={followGps}
            onFollow={() => {
              setFollowGps(true);
              if (userGpsPos) mapRef.current?.flyToPoint(userGpsPos.lat, userGpsPos.lon, 17);
            }}
            onStop={stopWalkMode}
          />
        )}
      </main>

      {/* Subtle iOS Status-Bar Scrim under env(safe-area-inset-top) */}
      <div
        aria-hidden="true"
        className={`pointer-events-none fixed inset-x-0 top-0 z-30 h-[env(safe-area-inset-top)] bg-gradient-to-b ${
          isNightTheme ? 'from-[#1E293B]/80 to-transparent' : 'from-[#FAF6EE]/85 to-transparent'
        }`}
      />

      {/* ==================== MOBILE (<md) OPTION C OVERLAYS ==================== */}
      {!walkingLoop && (
        <>
          {/* Mobile Top Floating Header Cluster (Brand + Day + 3D/Recenter + FilterChipsBar) */}
          <header
            aria-label="En-tête et filtres Lézarde"
            className="pointer-events-none absolute top-[max(12px,env(safe-area-inset-top))] right-[max(12px,env(safe-area-inset-right))] left-[max(12px,env(safe-area-inset-left))] z-20 flex flex-col gap-1.5 select-none md:hidden"
          >
            {/* Row 1: Brand + Day Pill on left, Map Actions on right */}
            <div className="flex items-center justify-between gap-2">
              <div className="pointer-events-auto inline-flex min-w-0 items-center gap-1.5 rounded-full border border-[#1F1B16]/10 bg-[#FAF6EE]/94 py-1 pr-1 pl-1.5 shadow-sm backdrop-blur-xl">
                <img
                  src="/icon.svg"
                  alt=""
                  aria-hidden="true"
                  className="h-6.5 w-6.5 shrink-0 rounded-full ring-1 ring-[#1F1B16]/8"
                />
                <h1 className="font-display text-[16px] font-semibold tracking-[-0.02em] text-[#1F1B16]">
                  Lézarde
                </h1>
                {dayTabs}
              </div>

              <TopHud
                inline
                is3D={is3D}
                canInstallPwa={Boolean(installPrompt) || isIosInstallable}
                onToggle3D={handleToggle3D}
                onRecenter={handleRecenter}
                onInstallPwa={() => void handleInstallPwa()}
              />
            </div>

            {/* Row 2: Compact 1-Line Context Chips */}
            <div className="pointer-events-auto">
              <FilterChipsBar
                {...sharedFilterProps}
                variant="floating"
                locationOpen={mobileLocationOpen}
                onLocationOpenChange={setMobileLocationOpen}
              />
            </div>
          </header>

          {/* Mobile Bottom Floating Stack (SunDock + Swipeable RouteDeck) */}
          <div className="pointer-events-none absolute right-[env(safe-area-inset-right)] bottom-0 left-[env(safe-area-inset-left)] z-20 flex flex-col gap-2 pb-[max(12px,env(safe-area-inset-bottom))] select-none md:hidden">
            <div className="pointer-events-auto px-3">
              <SunDock
                day={activeDay}
                minutesOfDay={minutesOfDay}
                sun={sun}
                weatherSlot={currentWeatherSlot}
                skyCondition={effectiveSkyCondition}
                hasDirectSun={effectiveHasDirectSun}
                onSelectMinutes={handleSelectMinutes}
              />
            </div>

            <div className="pointer-events-auto">
              <RouteDeck
                {...sharedDeckProps}
                layout="mobile"
                onOpenLocationPicker={() => setMobileLocationOpen(true)}
              />
            </div>
          </div>
        </>
      )}

      {/* ==================== DESKTOP (md:) LEFT FLOATING CARD ==================== */}
      {!walkingLoop && (
        <aside
          aria-label="Préparer ta balade au soleil"
          className="absolute top-[max(14px,env(safe-area-inset-top))] left-[max(14px,env(safe-area-inset-left))] z-20 hidden max-h-[calc(100dvh-28px)] w-[382px] flex-col overflow-hidden rounded-[22px] border border-[#1F1B16]/10 bg-[#FAF6EE]/94 shadow-2xl backdrop-blur-xl md:flex"
        >
          {/* Compact Header + Verdict + FilterChipsBar */}
          <div className="flex shrink-0 flex-col gap-2.5 border-b border-[#1F1B16]/10 px-4 pt-3.5 pb-3">
            <div className="flex items-center gap-2.5">
              <img
                src="/icon.svg"
                alt=""
                aria-hidden="true"
                className="h-8.5 w-8.5 shrink-0 rounded-xl shadow-xs ring-1 ring-[#1F1B16]/8"
              />
              <div className="min-w-0 flex-1 leading-tight">
                <h1 className="font-display text-[19px] font-semibold tracking-[-0.02em] text-[#1F1B16]">
                  Lézarde
                </h1>
                <p className="text-[11px] font-medium text-[#5C544B]">Ta pause au soleil</p>
              </div>

              {dayTabs}
            </div>

            {desktopSunnySummary && (
              <p className="flex items-center gap-1.5 rounded-xl border border-[#FBBF24]/50 bg-[#FEF3C7]/75 px-2.5 py-1.5 text-[11.5px] font-semibold text-[#7C4207]">
                <WeatherIcon
                  skyCondition={desktopSunnySummary.skyCondition}
                  weatherLabel={desktopSunnySummary.weatherLabel}
                  size={15}
                />
                <span className="truncate">{desktopSunnySummary.text}</span>
              </p>
            )}

            <FilterChipsBar
              {...sharedFilterProps}
              variant="embedded"
              locationOpen={desktopLocationOpen}
              onLocationOpenChange={setDesktopLocationOpen}
            />
          </div>

          {/* Clean 3-Route Stack (or Honest Rainy Verdict) */}
          <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-3">
            <RouteDeck
              {...sharedDeckProps}
              layout="desktop"
              onOpenLocationPicker={() => setDesktopLocationOpen(true)}
            />
          </div>
        </aside>
      )}

      {/* iOS Safari Install Guide Dialog */}
      <IosInstallDialog open={iosInstallOpen} onOpenChange={setIosInstallOpen} />

      {/* Screen-reader live region */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
    </div>
  );
}
