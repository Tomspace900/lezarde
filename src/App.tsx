import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tabs } from '@base-ui/react/tabs';
import { Crosshair, DownloadSimple, Star, Stop, Sun, Tree } from '@phosphor-icons/react';
import {
  pickBestWindowStartMinutes,
  pickDefaultMinutesForDay,
  pickLeastBadStartMinutes,
} from './lib/bestTime';
import { formatMinutes } from './lib/sun';
import type {
  ConfigResponse,
  LatLon,
  RouteLoop,
  RouteMode,
  RoutesResponse,
  SkyCondition,
  StartPoint,
  StopCategory,
  SunPosition,
  SunPreference,
  WeatherResponse,
} from '../shared/types';
import {
  getBrowserTimeZone,
  getInstantInTimeZone,
  getNowInTimeZone,
  getSunPositionClient,
  getTodayDateInTimeZone,
} from './lib/sun';
import { getViewportBuildingTiles, ZOOM_3D_MIN, type ClientTileCoord } from './lib/tileMath';
import {
  loadInitialQualityTier,
  QUALITY_PRESETS,
  saveQualityTier,
  type MapQualityTier,
} from './lib/mapQuality';
import {
  DEFAULT_PERF_DEBUG_OVERRIDES,
  isPerfDebugEnabled,
  loadPerfDebugOverrides,
  savePerfDebugOverrides,
  type PerfDebugOverrides,
} from './lib/perfDebug';
import { computeWalkGuidance } from './lib/gpx';
import type { WalkFollowMode } from './lib/walkCameraController';
import { setWalkActiveForPwa } from './lib/pwaUpdate';
import {
  WalkMap,
  type MapCameraState,
  type MapPickedLocation,
  type MapViewportState,
  type WalkMapHandle,
} from './components/WalkMap';
import { CompassButton, TopHud } from './components/TopHud';
import { QualitySelector } from './components/QualitySelector';
import { SunDock } from './components/SunDock';
import { FilterChipsBar } from './components/FilterChipsBar';
import { RouteDeck } from './components/RouteDeck';
import { WalkHud } from './components/WalkHud';
import { MapClickMenu } from './components/MapClickMenu';
import { formatDuration } from './lib/duration';
import { DEFAULT_LOOP_DURATION_MIN, LOOP_DURATION_STEPS } from '../shared/loopDuration';
import { MapAttribution } from './components/MapAttribution';
import { IosInstallDialog } from './components/IosInstallDialog';
import { PerfDebugOverlay } from './components/PerfDebugOverlay';
import { SunLoader, WeatherIcon } from './components/Icons';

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

const LAST_START_STORAGE_KEY = 'lezarde:lastStart:v1';
const SESSION_PREFS_STORAGE_KEY = 'lezarde:prefs:v1';
const SESSION_PREFS_TTL_MS = 6 * 3600 * 1000;
const VALID_DURATIONS = new Set<number>(LOOP_DURATION_STEPS);
const VALID_STOPS = new Set<StopCategory>(['none', 'cafe', 'restaurant', 'bakery', 'bar', 'park']);
const VALID_PREFS = new Set<SunPreference>(['auto', 'sun', 'shade']);

interface ToastAction {
  label: string;
  onClick: () => void;
}

interface SavedSessionPrefs {
  durationMin: number;
  stopType: StopCategory;
  sunPreference: SunPreference;
  wasGps: boolean;
  savedAt: number;
}

function readSavedSessionPrefs(): SavedSessionPrefs | null {
  try {
    const raw = window.localStorage.getItem(SESSION_PREFS_STORAGE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<SavedSessionPrefs> | null;
    if (!p || typeof p !== 'object' || typeof p.savedAt !== 'number') return null;
    if (Date.now() - p.savedAt > SESSION_PREFS_TTL_MS) return null;
    return {
      durationMin:
        typeof p.durationMin === 'number' && VALID_DURATIONS.has(p.durationMin)
          ? p.durationMin
          : DEFAULT_LOOP_DURATION_MIN,
      stopType: p.stopType && VALID_STOPS.has(p.stopType) ? p.stopType : 'none',
      sunPreference:
        p.sunPreference && VALID_PREFS.has(p.sunPreference) ? p.sunPreference : 'auto',
      wasGps: Boolean(p.wasGps),
      savedAt: p.savedAt,
    };
  } catch {
    return null;
  }
}

function saveSessionPrefsToStorage(prefs: Omit<SavedSessionPrefs, 'savedAt'>): void {
  try {
    window.localStorage.setItem(
      SESSION_PREFS_STORAGE_KEY,
      JSON.stringify({ ...prefs, savedAt: Date.now() })
    );
  } catch {
    // Ignore storage errors
  }
}

const FALLBACK_INITIAL_START: StartPoint = {
  label: 'Bordeaux, France',
  lat: 44.8378,
  lon: -0.5792,
};

function readSavedStart(): StartPoint | null {
  try {
    const raw = window.localStorage.getItem(LAST_START_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StartPoint> | null;
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof parsed.lat === 'number' &&
      typeof parsed.lon === 'number' &&
      Number.isFinite(parsed.lat) &&
      Number.isFinite(parsed.lon) &&
      parsed.lat >= -85 &&
      parsed.lat <= 85 &&
      parsed.lon >= -180 &&
      parsed.lon <= 180 &&
      typeof parsed.label === 'string' &&
      parsed.label.trim().length > 0
    ) {
      return { lat: parsed.lat, lon: parsed.lon, label: parsed.label.trim() };
    }
  } catch {
    // Ignore storage errors (private mode / quota)
  }
  return null;
}

function saveStartToStorage(pt: StartPoint): void {
  if (
    !pt.label ||
    pt.label === 'Recherche de l’adresse…' ||
    pt.label === 'Ma position' ||
    pt.label === 'Votre position' ||
    pt.label === 'Ma position actuelle'
  ) {
    return;
  }
  try {
    window.localStorage.setItem(LAST_START_STORAGE_KEY, JSON.stringify(pt));
  } catch {
    // Ignore storage errors
  }
}

const WALK_START_MAX_DIST_METERS = 1500;

function approxDistMeters(a: LatLon, b: LatLon): number {
  const midLat = (a.lat + b.lat) * 0.5;
  const mPerLon = 111320 * Math.max(0.05, Math.cos((midLat * Math.PI) / 180));
  return Math.hypot((a.lat - b.lat) * 111132, (a.lon - b.lon) * mPerLon);
}

const CLIENT_ROUTE_CACHE_MAX = 96;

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
  pref: SunPreference;
  tz: string;
}): string {
  const destPart =
    args.mode === 'point-to-point' && args.destLat !== undefined && args.destLon !== undefined
      ? `${args.destLat.toFixed(5)},${args.destLon.toFixed(5)}`
      : '-';
  return `${args.mode}|${args.startLat.toFixed(5)},${args.startLon.toFixed(5)}|${destPart}|${args.date}|${args.minutes}|${args.duration}|${args.stop}|${args.pref}|${args.tz}`;
}

function getCachedRoute(
  cache: Map<string, RoutesResponse>,
  key: string
): RoutesResponse | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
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

const WEATHER_REFRESH_MS = 10 * 60_000;

function hasSkyChanged(prev: WeatherResponse | null, next: WeatherResponse): boolean {
  const before = new Map(prev?.days.flatMap((d) => d.hours.map((h) => [h.time, h] as const)));
  return next.days.some((d) =>
    d.hours.some((h) => {
      const old = before.get(h.time);
      return (
        !old ||
        old.skyCondition !== h.skyCondition ||
        Math.abs(old.sunshineFactor - h.sunshineFactor) >= 0.05
      );
    })
  );
}

export function App() {
  const mapRef = useRef<WalkMapHandle | null>(null);
  const browserTimeZone = useMemo(() => getBrowserTimeZone(), []);

  const initialSavedStart = useMemo(() => readSavedStart(), []);
  const initialSavedPrefs = useMemo(() => readSavedSessionPrefs(), []);
  const initialStart = initialSavedStart ?? FALLBACK_INITIAL_START;
  const [mode, setMode] = useState<RouteMode>('loop');

  const [start, setStart] = useState<StartPoint>(initialStart);
  const [startInput, setStartInput] = useState(initialStart.label);
  const [isStartGps, setIsStartGps] = useState(false);

  const [destination, setDestination] = useState<StartPoint | null>(null);
  const [destInput, setDestInput] = useState('');

  const [pickedPoint, setPickedPoint] = useState<MapPickedLocation | null>(null);
  const [pickedLabel, setPickedLabel] = useState('Point sur la carte');

  const [weather, setWeather] = useState<WeatherResponse | null>(null);
  const [configTimeZone, setConfigTimeZone] = useState<string>(browserTimeZone);
  const [bootReady, setBootReady] = useState(false);
  const [selectedDayIdx, setSelectedDayIdx] = useState(0);
  const [selectedDate, setSelectedDate] = useState(() => getTodayDateInTimeZone(browserTimeZone));
  const [minutesOfDay, setMinutesOfDay] = useState(780);
  const [mobileDeckCollapsed, setMobileDeckCollapsed] = useState(false);

  const [durationMin, setDurationMin] = useState<number>(() => initialSavedPrefs?.durationMin ?? DEFAULT_LOOP_DURATION_MIN);
  const [stopType, setStopType] = useState<StopCategory>(() => initialSavedPrefs?.stopType ?? 'none');
  const [sunPreference, setSunPreference] = useState<SunPreference>(() => initialSavedPrefs?.sunPreference ?? 'auto');
  const mapBearingRef = useRef(0);
  const bearingListenersRef = useRef<Set<(deg: number) => void>>(new Set());

  const handleBearingChange = useCallback((deg: number) => {
    mapBearingRef.current = deg;
    for (const listener of bearingListenersRef.current) {
      listener(deg);
    }
  }, []);

  const subscribeBearing = useCallback((listener: (deg: number) => void) => {
    bearingListenersRef.current.add(listener);
    listener(mapBearingRef.current);
    return () => {
      bearingListenersRef.current.delete(listener);
    };
  }, []);

  const [mobileLocationOpen, setMobileLocationOpen] = useState(false);
  const [desktopLocationOpen, setDesktopLocationOpen] = useState(false);

  const [showTileLoadingPill, setShowTileLoadingPill] = useState(false);
  const [glRestoreTick, setGlRestoreTick] = useState(0);
  const restoredCameraRef = useRef<MapCameraState | null>(null);
  const weatherCenterRef = useRef<LatLon | null>(null);
  /** False while the weather of the last requested city is missing (in flight, aborted or failed) */
  const weatherReadyRef = useRef(false);
  const weatherLoadedAtRef = useRef(0);
  const lastRouteAreaRef = useRef<LatLon | null>(null);

  const [routesData, setRoutesData] = useState<RoutesResponse | null>(null);
  const [routesError, setRoutesError] = useState<string | null>(null);
  const [routesRetryTick, setRoutesRetryTick] = useState(0);
  const [routesLoading, setRoutesLoading] = useState(true);
  const [weatherSyncPending, setWeatherSyncPending] = useState(false);
  const [isColdTileRouteLoad, setIsColdTileRouteLoad] = useState(false);
  const [selectedLoopId, setSelectedLoopId] = useState<string | null>(null);
  const [fitTrigger, setFitTrigger] = useState(0);

  const routeCacheRef = useRef<Map<string, RoutesResponse>>(new Map());
  const geometryKeyRef = useRef<string>('');
  const pendingFitRef = useRef(true);
  const selectedLoopIdRef = useRef<string | null>(null);
  selectedLoopIdRef.current = selectedLoopId;
  const startRef = useRef(start);
  startRef.current = start;
  const userChoseStartRef = useRef(false);
  const hasAutoSnappedBootGpsRef = useRef(false);
  const pendingWalkLoopRef = useRef<RouteLoop | null>(null);
  const gpsLocateReqRef = useRef(0);

  // Live Walk Mode & GPS
  const [walkingLoop, setWalkingLoop] = useState<RouteLoop | null>(null);
  const [previewingLoopId, setPreviewingLoopId] = useState<string | null>(null);
  const [previewMinutes, setPreviewMinutes] = useState<number | null>(null);
  const [previewSpeed, setPreviewSpeed] = useState<1 | 2 | 3>(1);
  const prevQualityBeforePreviewRef = useRef<MapQualityTier | null>(null);
  const [userGpsPos, setUserGpsPos] = useState<LatLon | null>(null);
  const [userHeadingDeg, setUserHeadingDeg] = useState<number | null>(null);
  const [followGps, setFollowGps] = useState(true);
  const [walkFollowMode, setWalkFollowMode] = useState<WalkFollowMode>('chase');
  const [liveWalkNow, setLiveWalkNow] = useState<Date | null>(null);
  const [walkGpsStatus, setWalkGpsStatus] = useState('Recherche GPS…');
  const [walkMetrics, setWalkMetrics] = useState('');
  const [walkNextCue, setWalkNextCue] = useState<string | null>(null);
  const [walkSunnySideLabel, setWalkSunnySideLabel] = useState<string | null>(null);
  const gpsWatchRef = useRef<number | null>(null);
  const prevGpsFixRef = useRef<LatLon | null>(null);
  const lastCompassAtRef = useRef(0);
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

  const [toast, setToast] = useState<{ msg: string; action?: ToastAction } | null>(null);
  const [benchSunOverride, setBenchSunOverride] = useState<SunPosition | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const toastTimerRef = useRef<number | null>(null);

  const activeTimeZone = weather?.timezone || configTimeZone || browserTimeZone;
  const timezoneLabel = useMemo(() => {
    if (!weather?.timezone || weather.timezone === browserTimeZone) return undefined;
    return weather.timezoneAbbreviation || 'heure locale';
  }, [weather?.timezone, weather?.timezoneAbbreviation, browserTimeZone]);

  const showToast = useCallback((msg: string, ms = 3600, action?: ToastAction) => {
    setToast({ msg, action });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), ms);
  }, []);

  useEffect(() => {
    return () => {
      gpsLocateReqRef.current++;
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (walkFitTimerRef.current) window.clearTimeout(walkFitTimerRef.current);
      reverseStartAbortRef.current?.abort();
      reverseDestAbortRef.current?.abort();
    };
  }, []);

  // Persist user's chosen start point & filter preferences for next visit
  useEffect(() => {
    if (bootReady) {
      saveStartToStorage(start);
    }
  }, [bootReady, start]);

  useEffect(() => {
    if (bootReady) {
      saveSessionPrefsToStorage({
        durationMin,
        stopType,
        sunPreference,
        wasGps: isStartGps,
      });
    }
  }, [bootReady, durationMin, stopType, sunPreference, isStartGps]);

  const sun = useMemo(
    () =>
      getSunPositionClient(
        liveWalkNow ?? getInstantInTimeZone(selectedDate, minutesOfDay, activeTimeZone),
        start.lat,
        start.lon
      ),
    [liveWalkNow, selectedDate, minutesOfDay, activeTimeZone, start.lat, start.lon]
  );

  const activeDay = useMemo(
    () => weather?.days?.find((d) => d.date === selectedDate),
    [weather, selectedDate]
  );
  const otherDay = weather?.days?.[selectedDayIdx === 0 ? 1 : 0];
  const sunFallback = useMemo(
    () => ({ dateStr: selectedDate, lat: start.lat, lon: start.lon, timeZone: activeTimeZone }),
    [selectedDate, start.lat, start.lon, activeTimeZone]
  );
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
  const autoShadeSuggested = Boolean(
    currentWeatherSlot && currentWeatherSlot.feelsLike >= 28 && effectiveHasDirectSun
  );
  const effectivePreference: 'sun' | 'shade' =
    sunPreference === 'shade'
      ? 'shade'
      : sunPreference === 'sun'
        ? 'sun'
        : (routesData?.effectivePreference ?? (autoShadeSuggested ? 'shade' : 'sun'));

  const isNowActive = useMemo(() => {
    const now = getNowInTimeZone(activeTimeZone);
    return selectedDate === now.dateStr && Math.abs(minutesOfDay - now.minutes) <= 15;
  }, [activeTimeZone, selectedDate, minutesOfDay]);

  useEffect(() => {
    if (!walkingLoop || !isNowActive) {
      setLiveWalkNow(null);
      return;
    }
    setLiveWalkNow(new Date());
    const id = window.setInterval(() => setLiveWalkNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, [walkingLoop, isNowActive]);

  const selectDay = useCallback(
    (idx: number) => {
      setPreviewingLoopId(null);
      setPreviewMinutes(null);
      setSelectedDayIdx(idx);
      const day = weather?.days?.[idx];
      if (day) {
        setSelectedDate(day.date);
        setMinutesOfDay(
          pickDefaultMinutesForDay(day, durationMin, idx === 0 ? activeTimeZone : undefined)
        );
      }
    },
    [weather, activeTimeZone, durationMin]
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

  // Silently obtain user GPS position on load ONLY if permission is already granted
  // (never prompts unasked; enables "Partir lézarder" automatically when user is near the start)
  useEffect(() => {
    if (!('geolocation' in navigator) || !('permissions' in navigator)) return;
    let cancelled = false;
    let permStatus: PermissionStatus | null = null;

    const fetchPassiveGps = () => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (cancelled) return;
          const fix = { lat: pos.coords.latitude, lon: pos.coords.longitude };
          setUserGpsPos(fix);
          if (!hasAutoSnappedBootGpsRef.current && !userChoseStartRef.current) {
            hasAutoSnappedBootGpsRef.current = true;
            if (initialSavedPrefs?.wasGps || !initialSavedStart) {
              setIsStartGps(true);
              setStart({ lat: fix.lat, lon: fix.lon, label: 'Ma position' });
              setStartInput('');
              mapRef.current?.flyToPoint(fix.lat, fix.lon, 15.8);
            }
          }
        },
        () => {
          // Ignore passive GPS errors quietly
        },
        { enableHighAccuracy: false, timeout: 8000, maximumAge: 60_000 }
      );
    };

    const onPermChange = () => {
      if (!permStatus) return;
      if (permStatus.state === 'granted') {
        fetchPassiveGps();
      } else if (permStatus.state === 'denied') {
        setUserGpsPos(null);
      }
    };

    void navigator.permissions
      .query({ name: 'geolocation' })
      .then((status) => {
        if (cancelled) return;
        permStatus = status;
        if (status.state === 'granted') {
          fetchPassiveGps();
        }
        status.addEventListener('change', onPermChange);
      })
      .catch(() => {
        // Permissions API unsupported (e.g. older Safari)
      });

    return () => {
      cancelled = true;
      permStatus?.removeEventListener('change', onPermChange);
    };
  }, [initialSavedPrefs, initialSavedStart]);

  // Live walk mode is allowed only when the user's real GPS position is known AND within the loaded start zone
  const distanceUserToStart = useMemo(() => {
    if (!userGpsPos) return null;
    return approxDistMeters(userGpsPos, start);
  }, [userGpsPos, start]);

  const canStartWalk = distanceUserToStart !== null && distanceUserToStart <= WALK_START_MAX_DIST_METERS;
  const walkDisabledReason = useMemo(() => {
    if (userGpsPos === null) {
      return 'Localisation requise pour lancer la navigation en direct';
    }
    if (distanceUserToStart !== null && distanceUserToStart > WALK_START_MAX_DIST_METERS) {
      return 'Rapproche-toi du point de départ pour lancer la navigation en direct';
    }
    return undefined;
  }, [userGpsPos, distanceUserToStart]);

  // 1. Initial boot: resolve starting city (saved localStorage > Vercel IP geo /api/config > fallback)
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/config', { signal: controller.signal });
        if (res.ok) {
          const cfg = (await res.json()) as ConfigResponse;
          if (!controller.signal.aborted) {
            if (cfg.timezone) setConfigTimeZone(cfg.timezone);
            if (!initialSavedStart && cfg.defaultStart) {
              setStart(cfg.defaultStart);
              setStartInput(cfg.defaultStart.label);
              mapRef.current?.flyToPoint(cfg.defaultStart.lat, cfg.defaultStart.lon, 15.6);
            }
          }
        }
      } catch {
        // Fallback start already set
      } finally {
        if (!controller.signal.aborted) {
          setBootReady(true);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [initialSavedStart]);

  // 2. Dynamic weather & local timezone fetch whenever start moves > 5 km
  useEffect(() => {
    if (!bootReady) return;
    const prev = weatherCenterRef.current;
    if (prev && weatherReadyRef.current && approxDistMeters(prev, start) < 5000) return;

    // A missing weather after an aborted jump also needs the timezone sync, even back near `prev`
    const isMajorCityJump =
      prev !== null && (!weatherReadyRef.current || approxDistMeters(prev, start) >= 15000);
    if (isMajorCityJump) {
      weatherReadyRef.current = false;
      // Clear stale weather & hold route fetch briefly so routes use the new city's real timezone
      setWeather(null);
      setWeatherSyncPending(true);
    }

    const controller = new AbortController();
    fetch(`/api/weather?lat=${start.lat.toFixed(4)}&lon=${start.lon.toFixed(4)}`, {
      signal: controller.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as WeatherResponse;
      })
      .then((data) => {
        if (controller.signal.aborted || !Array.isArray(data?.days)) return;
        const isFirstWeather = weatherCenterRef.current === null;
        weatherCenterRef.current = { lat: start.lat, lon: start.lon };
        weatherReadyRef.current = true;
        weatherLoadedAtRef.current = Date.now();
        setWeather(data);
        const today = data.days[0];
        if (today && (isFirstWeather || isMajorCityJump)) {
          setSelectedDayIdx(0);
          setSelectedDate(today.date);
          setMinutesOfDay(
            pickDefaultMinutesForDay(today, durationMin, data.timezone || browserTimeZone)
          );
        }
      })
      .catch(() => {
        // Weather unavailable: allow routes to proceed with geometric sun fallback
      })
      .finally(() => {
        if (!controller.signal.aborted && isMajorCityJump) {
          setWeatherSyncPending(false);
        }
      });

    return () => {
      controller.abort();
      // The aborted fetch no longer reaches its own reset: release the route hold here
      setWeatherSyncPending(false);
    };
  }, [bootReady, start.lat, start.lon]);

  const selectedDateRef = useRef(selectedDate);
  selectedDateRef.current = selectedDate;
  const weatherRef = useRef(weather);
  weatherRef.current = weather;

  /** Loads the final weather (observations included) for the current city and swaps it in place. */
  const updateWeatherInPlace = useCallback((signal: AbortSignal) => {
    const center = weatherCenterRef.current;
    if (!center) return;
    const url = `/api/weather?lat=${center.lat.toFixed(4)}&lon=${center.lon.toFixed(4)}&obs=wait`;
    fetch(url, { signal })
      .then(async (r) => (r.ok ? ((await r.json()) as WeatherResponse) : null))
      .then((data) => {
        // The start may have moved to another city meanwhile
        if (signal.aborted || weatherCenterRef.current !== center || !weatherReadyRef.current) return;
        if (!data || !Array.isArray(data.days) || data.days.length === 0) return;
        // Routes are scored with the weather: drop them only when the sky really changed
        if (hasSkyChanged(weatherRef.current, data)) {
          routeCacheRef.current.clear();
          setRoutesRetryTick((t) => t + 1);
        }
        setWeather(data);
        // Past midnight the forecast moves on by one day: keep the selection inside it
        const idx = Math.max(0, data.days.findIndex((d) => d.date === selectedDateRef.current));
        setSelectedDayIdx(idx);
        setSelectedDate(data.days[idx].date);
      })
      .catch(() => {
        // Keep the last known forecast
      });
  }, []);

  // The forecast shows first; live observations then complete it as soon as they arrive
  useEffect(() => {
    if (!weather?.observationsPending) return;
    const controller = new AbortController();
    updateWeatherInPlace(controller.signal);
    return () => controller.abort();
  }, [weather, updateWeatherInPlace]);

  // Observations age within minutes: refresh the weather while the app stays open
  useEffect(() => {
    let controller: AbortController | null = null;
    const refresh = () => {
      if (document.hidden || !weatherReadyRef.current) return;
      if (Date.now() - weatherLoadedAtRef.current < WEATHER_REFRESH_MS) return;
      weatherLoadedAtRef.current = Date.now();
      controller?.abort();
      controller = new AbortController();
      updateWeatherInPlace(controller.signal);
    };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      controller?.abort();
    };
  }, [updateWeatherInPlace]);

  // 3. Adaptive 2D/3D/3D+ quality tier + persistent sliding-window z=15 Worker tile streamer
  const [qualityTier, setQualityTier] = useState<MapQualityTier>(() => loadInitialQualityTier());
  const [perfDebugOverrides, setPerfDebugOverrides] = useState<PerfDebugOverrides>(() =>
    isPerfDebugEnabled() ? loadPerfDebugOverrides() : DEFAULT_PERF_DEBUG_OVERRIDES
  );
  const qualityPreset = QUALITY_PRESETS[qualityTier];

  const handlePerfDebugChange = useCallback((next: PerfDebugOverrides) => {
    setPerfDebugOverrides(next);
    savePerfDebugOverrides(next);
  }, []);

  const handleQualityChange = useCallback(
    (next: MapQualityTier) => {
      prevQualityBeforePreviewRef.current = null;
      setQualityTier(next);
      saveQualityTier(next);
      const p = QUALITY_PRESETS[next];
      showToast(`Carte ${p.label} · ${p.description}`, 2000);
    },
    [showToast]
  );

  const [viewportFocus, setViewportFocus] = useState<MapViewportState | null>(null);
  const viewportFocusRef = useRef<MapViewportState | null>(null);
  viewportFocusRef.current = viewportFocus;
  const focusOriginKeyRef = useRef<string | null>(null);
  const tileInFlightRef = useRef<Map<string, AbortController>>(new Map());
  const tileQueueRef = useRef<ClientTileCoord[]>([]);
  const tileNeededMapRef = useRef<Map<string, ClientTileCoord>>(new Map());
  const tileRetryCountRef = useRef<Map<string, number>>(new Map());
  const tileRetryTimersRef = useRef<Map<string, number>>(new Map());
  const tilePumpRef = useRef<(() => void) | null>(null);
  const tileCoreKeysRef = useRef<Set<string>>(new Set());
  const tilePillTimerRef = useRef<number | null>(null);
  const lastGlRestoreTickRef = useRef<number>(0);

  const desiredBuildingsRadius = useMemo(() => {
    if (!qualityPreset.enable3D) return 0;
    const isCoarse =
      typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
    const baseRadius = isCoarse
      ? qualityPreset.streamRadiusMobile
      : qualityPreset.streamRadiusDesktop;
    if (mode === 'point-to-point' && destination) {
      const dist = approxDistMeters(start, destination);
      const cap = isCoarse
        ? Math.round(baseRadius * 1.12)
        : Math.round(baseRadius * 1.08);
      return Math.min(cap, Math.max(baseRadius, Math.round(dist * 0.65 + 750)));
    }
    if (durationMin >= 45 && qualityTier === '3d-plus') {
      return isCoarse ? 2250 : 2950;
    }
    return baseRadius;
  }, [mode, start, destination, durationMin, qualityPreset, qualityTier]);

  // Reset viewport streaming focus onto the new walk origin whenever start/destination changes.
  // A radius-only change (quality tier, duration) keeps streaming around the live camera instead.
  useEffect(() => {
    if (!bootReady) return;
    const focusLat = mode === 'point-to-point' && destination ? (start.lat + destination.lat) / 2 : start.lat;
    const focusLon = mode === 'point-to-point' && destination ? (start.lon + destination.lon) / 2 : start.lon;
    const originKey = `${mode}|${focusLat}|${focusLon}`;
    const liveFocus = viewportFocusRef.current;
    if (focusOriginKeyRef.current === originKey && liveFocus) {
      if (desiredBuildingsRadius > 0) {
        mapRef.current?.setBuildingFocus(liveFocus.lookAhead, desiredBuildingsRadius);
      }
      setViewportFocus({ ...liveFocus, radiusMeters: desiredBuildingsRadius });
      return;
    }
    focusOriginKeyRef.current = originKey;
    const center = { lat: focusLat, lon: focusLon };
    if (desiredBuildingsRadius > 0) {
      mapRef.current?.setBuildingFocus(center, desiredBuildingsRadius);
    }
    setViewportFocus({
      center,
      lookAhead: center,
      zoom: 15.6,
      radiusMeters: desiredBuildingsRadius,
    });
  }, [bootReady, start.lat, start.lon, destination, mode, desiredBuildingsRadius]);

  const handleViewportSettled = useCallback((vp: MapViewportState) => {
    setViewportFocus((prev) => {
      const crossedStreamThreshold =
        prev !== null && (prev.zoom < ZOOM_3D_MIN) !== (vp.zoom < ZOOM_3D_MIN);
      if (
        prev &&
        !crossedStreamThreshold &&
        Math.abs(prev.center.lat - vp.center.lat) < 0.00025 &&
        Math.abs(prev.center.lon - vp.center.lon) < 0.00035 &&
        Math.abs(prev.zoom - vp.zoom) < 0.25 &&
        Math.abs(prev.radiusMeters - vp.radiusMeters) < 50
      ) {
        return prev;
      }
      return vp;
    });
  }, []);

  // Cleanup all in-flight tile requests and retry timers only on unmount
  useEffect(() => {
    return () => {
      if (tilePillTimerRef.current !== null) {
        window.clearTimeout(tilePillTimerRef.current);
        tilePillTimerRef.current = null;
      }
      for (const timerId of tileRetryTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      tileRetryTimersRef.current.clear();
      tileRetryCountRef.current.clear();
      tileNeededMapRef.current.clear();
      tilePumpRef.current = null;
      for (const ctrl of tileInFlightRef.current.values()) ctrl.abort();
      tileInFlightRef.current.clear();
      tileQueueRef.current = [];
    };
  }, []);

  useEffect(() => {
    const clearPill = () => {
      if (tilePillTimerRef.current !== null) {
        window.clearTimeout(tilePillTimerRef.current);
        tilePillTimerRef.current = null;
      }
      setShowTileLoadingPill(false);
    };

    const clearAllRetries = () => {
      for (const timerId of tileRetryTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      tileRetryTimersRef.current.clear();
      tileRetryCountRef.current.clear();
    };

    if (!bootReady || !viewportFocus || !qualityPreset.enable3D) {
      for (const ctrl of tileInFlightRef.current.values()) ctrl.abort();
      tileInFlightRef.current.clear();
      tileQueueRef.current = [];
      tileNeededMapRef.current.clear();
      tileCoreKeysRef.current.clear();
      tilePumpRef.current = null;
      clearAllRetries();
      clearPill();
      return;
    }

    const isCoarse =
      typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
    const minStreamZoom = ZOOM_3D_MIN;

    // Pause 3D z=15 streaming cleanly ONLY when 3D buildings are fully faded out (< ZOOM_3D_MIN)
    if (viewportFocus.zoom < minStreamZoom) {
      for (const ctrl of tileInFlightRef.current.values()) ctrl.abort();
      tileInFlightRef.current.clear();
      tileQueueRef.current = [];
      tileNeededMapRef.current.clear();
      tileCoreKeysRef.current.clear();
      tilePumpRef.current = null;
      clearAllRetries();
      clearPill();
      return;
    }

    const baseRadius = Math.max(desiredBuildingsRadius, viewportFocus.radiusMeters);
    const radius =
      perfDebugOverrides.renderRadiusM === 'auto'
        ? baseRadius
        : perfDebugOverrides.renderRadiusM;
    const baseMaxTiles = isCoarse ? qualityPreset.maxTilesMobile : qualityPreset.maxTilesDesktop;

    // Adapt streaming tile count smoothly when zoomed out (z13.0..14.8) so panning at wide zoom
    // loads the central neighborhood cleanly without flooding cold upstream tiles.
    let maxTiles: number;
    if (perfDebugOverrides.maxTilePool !== 'auto') {
      maxTiles = perfDebugOverrides.maxTilePool;
    } else if (viewportFocus.zoom < 14.8) {
      const zoomFrac = Math.max(
        0,
        Math.min(1, (viewportFocus.zoom - minStreamZoom) / (14.8 - minStreamZoom))
      );
      const minBudget = Math.min(baseMaxTiles, isCoarse ? 10 : 14);
      const lowBudget = Math.max(minBudget, Math.round(baseMaxTiles * 0.4));
      maxTiles = Math.round(lowBudget + (baseMaxTiles - lowBudget) * zoomFrac);
    } else {
      maxTiles = baseMaxTiles;
    }

    const neededTiles = getViewportBuildingTiles(
      viewportFocus.center.lat,
      viewportFocus.center.lon,
      viewportFocus.lookAhead.lat,
      viewportFocus.lookAhead.lon,
      radius,
      maxTiles
    );
    const neededMap = new Map<string, ClientTileCoord>();
    for (const t of neededTiles) neededMap.set(t.key, t);
    tileNeededMapRef.current = neededMap;

    const forceResetInFlight = glRestoreTick !== lastGlRestoreTickRef.current;
    lastGlRestoreTickRef.current = glRestoreTick;

    // Only abort tiles that are NO LONGER needed (or all in-flight after WebGL context restore)
    for (const [k, ctrl] of tileInFlightRef.current.entries()) {
      if (forceResetInFlight || !neededMap.has(k)) {
        ctrl.abort();
        tileInFlightRef.current.delete(k);
      }
    }

    // Cancel stale retry timers for tiles outside the active viewport (or on GL context restore)
    for (const [k, timerId] of tileRetryTimersRef.current.entries()) {
      if (forceResetInFlight || !neededMap.has(k)) {
        window.clearTimeout(timerId);
        tileRetryTimersRef.current.delete(k);
      }
    }
    for (const k of Array.from(tileRetryCountRef.current.keys())) {
      if (forceResetInFlight || !neededMap.has(k)) {
        tileRetryCountRef.current.delete(k);
      }
    }

    // Core = closest 6-8 tiles right around the camera; dismiss loading pill as soon as Core settles
    const coreCount = Math.min(isCoarse ? 6 : 8, neededTiles.length);
    const coreKeys = new Set<string>();
    for (let i = 0; i < coreCount; i++) coreKeys.add(neededTiles[i].key);
    tileCoreKeysRef.current = coreKeys;

    tileQueueRef.current = neededTiles.filter(
      (t) =>
        !mapRef.current?.hasBuildingTile(t.key) &&
        !tileInFlightRef.current.has(t.key) &&
        !tileRetryTimersRef.current.has(t.key)
    );

    const hasPendingCore = (): boolean => {
      for (const k of tileCoreKeysRef.current) {
        if (!mapRef.current?.hasBuildingTile(k)) {
          if (tileInFlightRef.current.has(k) || tileQueueRef.current.some((t) => t.key === k)) {
            return true;
          }
        }
      }
      return false;
    };

    if (!hasPendingCore()) {
      clearPill();
    } else if (tilePillTimerRef.current === null) {
      tilePillTimerRef.current = window.setTimeout(() => {
        tilePillTimerRef.current = null;
        if (hasPendingCore()) setShowTileLoadingPill(true);
      }, 350);
    }

    const concurrency =
      viewportFocus.zoom < 14.4 ? (isCoarse ? 2 : 3) : isCoarse ? 3 : 4;
    const pumpQueue = () => {
      while (tileInFlightRef.current.size < concurrency && tileQueueRef.current.length > 0) {
        const nextTile = tileQueueRef.current.shift();
        if (!nextTile) break;
        if (mapRef.current?.hasBuildingTile(nextTile.key) || tileInFlightRef.current.has(nextTile.key)) {
          continue;
        }
        const ctrl = new AbortController();
        tileInFlightRef.current.set(nextTile.key, ctrl);
        const url = `/api/buildings?z=${nextTile.z}&x=${nextTile.x}&y=${nextTile.y}&v=10`;
        const handle = mapRef.current;
        if (!handle) {
          tileInFlightRef.current.delete(nextTile.key);
          continue;
        }
        void handle
          .fetchAndUpsertBuildingTile(nextTile.key, url, ctrl.signal)
          .then((ok) => {
            if (ok) {
              tileRetryCountRef.current.delete(nextTile.key);
              const pendingTimer = tileRetryTimersRef.current.get(nextTile.key);
              if (pendingTimer !== undefined) {
                window.clearTimeout(pendingTimer);
                tileRetryTimersRef.current.delete(nextTile.key);
              }
              return;
            }
            // Schedule bounded automatic backoff retry for transient network/502/timeout failures
            if (!ctrl.signal.aborted && tileNeededMapRef.current.has(nextTile.key)) {
              const prevAttempts = tileRetryCountRef.current.get(nextTile.key) ?? 0;
              if (prevAttempts < 2 && !tileRetryTimersRef.current.has(nextTile.key)) {
                const nextAttempts = prevAttempts + 1;
                tileRetryCountRef.current.set(nextTile.key, nextAttempts);
                const delayMs = nextAttempts === 1 ? 1800 : 4200;
                const timerId = window.setTimeout(() => {
                  tileRetryTimersRef.current.delete(nextTile.key);
                  const target = tileNeededMapRef.current.get(nextTile.key);
                  if (
                    !target ||
                    mapRef.current?.hasBuildingTile(nextTile.key) ||
                    tileInFlightRef.current.has(nextTile.key) ||
                    tileQueueRef.current.some((t) => t.key === nextTile.key)
                  ) {
                    return;
                  }
                  tileQueueRef.current.push(target);
                  tilePumpRef.current?.();
                }, delayMs);
                tileRetryTimersRef.current.set(nextTile.key, timerId);
              }
            }
          })
          .finally(() => {
            if (tileInFlightRef.current.get(nextTile.key) === ctrl) {
              tileInFlightRef.current.delete(nextTile.key);
            }
            if (!hasPendingCore()) {
              clearPill();
            }
            tilePumpRef.current?.();
          });
      }
    };

    tilePumpRef.current = pumpQueue;
    pumpQueue();
  }, [
    bootReady,
    viewportFocus,
    desiredBuildingsRadius,
    qualityPreset,
    glRestoreTick,
    perfDebugOverrides.renderRadiusM,
    perfDebugOverrides.maxTilePool,
  ]);

  useEffect(() => {
    if (!pickedPoint) return;
    setPickedLabel('Recherche de l’adresse…');
    const controller = new AbortController();
    fetch(`/api/reverse?lat=${pickedPoint.lat}&lon=${pickedPoint.lon}`, {
      signal: controller.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as { label?: string };
      })
      .then((d) => {
        if (!controller.signal.aborted) {
          setPickedLabel(d.label ?? `${pickedPoint.lat.toFixed(4)}, ${pickedPoint.lon.toFixed(4)}`);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setPickedLabel(`${pickedPoint.lat.toFixed(4)}, ${pickedPoint.lon.toFixed(4)}`);
      });
    return () => {
      controller.abort();
    };
  }, [pickedPoint]);

  const applyRoutesResponse = useCallback((data: RoutesResponse, shouldFit: boolean) => {
    setRoutesError(null);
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
          ? 'parcours sous la pluie'
          : top.skyCondition === 'overcast'
            ? 'parcours par ciel couvert'
            : 'parcours de nuit';
      setAnnouncement(
        `${nextLoops.length} idées de balades trouvées. ${top.title}, ${formatDuration(top.durationMin)}, ${sunDesc}.`
      );
    }
  }, []);

  const routeDelayRef = useRef(60);
  useEffect(() => {
    if (!bootReady) return;
    if (mode === 'point-to-point' && !destination) {
      setRoutesLoading(false);
      setRoutesError(null);
      setIsColdTileRouteLoad(false);
      setRoutesData(null);
      setSelectedLoopId(null);
      return;
    }

    const geometryKey = `${mode}|${start.lat.toFixed(5)},${start.lon.toFixed(5)}|${
      mode === 'point-to-point' && destination
        ? `${destination.lat.toFixed(5)},${destination.lon.toFixed(5)}`
        : '-'
    }|${durationMin}|${stopType}|${sunPreference}`;
    const geometryChanged = geometryKey !== geometryKeyRef.current;
    if (geometryChanged) {
      geometryKeyRef.current = geometryKey;
      pendingFitRef.current = true;
      setMobileDeckCollapsed(false);
    }

    const prevArea = lastRouteAreaRef.current;
    const jumpedArea = prevArea !== null && approxDistMeters(prevArea, start) > 2000;

    if (weatherSyncPending) {
      setRoutesData(null);
      setRoutesError(null);
      setSelectedLoopId(null);
      setRoutesLoading(true);
      setIsColdTileRouteLoad(true);
      return;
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
      pref: sunPreference,
      tz: activeTimeZone,
    });

    const cached = getCachedRoute(routeCacheRef.current, cacheKey);
    if (cached) {
      routeDelayRef.current = 60;
      const shouldFit = pendingFitRef.current;
      pendingFitRef.current = false;
      lastRouteAreaRef.current = { lat: start.lat, lon: start.lon };
      setRoutesLoading(false);
      setIsColdTileRouteLoad(false);
      applyRoutesResponse(cached, shouldFit);
      return;
    }

    // Whenever start point, destination, duration, stop, preference, or mode changes on a cache miss,
    // immediately hide the stale route on the map and show the rotating SunLoader in RouteDeck.
    // (When only scrubbing time/date, keep existing routes visible for smooth live updates.)
    if (geometryChanged) {
      setRoutesData(null);
      setRoutesError(null);
      setSelectedLoopId(null);
      setRoutesLoading(true);
      setIsColdTileRouteLoad(jumpedArea);
    }

    const delay = routeDelayRef.current;
    routeDelayRef.current = 60;
    const controller = new AbortController();

    const timer = window.setTimeout(async () => {
      let loadingTimer: number | null = null;
      if (geometryChanged) {
        setRoutesLoading(true);
      } else {
        // Avoid flickering loading state during fast warm-cache time scrubbing
        loadingTimer = window.setTimeout(() => {
          if (!controller.signal.aborted) setRoutesLoading(true);
        }, 420);
      }
      const slowTimer = window.setTimeout(() => {
        if (!controller.signal.aborted) setIsColdTileRouteLoad(true);
      }, 650);
      try {
        const hh = String(Math.floor(minutesOfDay / 60)).padStart(2, '0');
        const mm = String(minutesOfDay % 60).padStart(2, '0');
        const params = new URLSearchParams({
          mode,
          lat: String(start.lat),
          lon: String(start.lon),
          time: `${selectedDate}T${hh}:${mm}`,
          tz: activeTimeZone,
          duration: String(durationMin),
          sunPriority: '0.82',
          stop: stopType,
          preference: sunPreference,
        });
        if (mode === 'point-to-point' && destination) {
          params.set('endLat', String(destination.lat));
          params.set('endLon', String(destination.lon));
        }

        const res = await fetch(`/api/routes?${params.toString()}`, {
          signal: controller.signal,
        });
        const data = (await res.json().catch(() => null)) as RoutesResponse | { error?: string } | null;
        if (!res.ok) {
          const msg =
            (data && typeof data.error === 'string' && data.error) ||
            'Impossible de charger les balades de ce quartier pour le moment.';
          throw new Error(msg);
        }
        if (controller.signal.aborted || !data || !('loops' in data)) return;

        lastRouteAreaRef.current = { lat: start.lat, lon: start.lon };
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
        const msg =
          err instanceof Error && err.message
            ? err.message
            : 'Impossible de charger les balades pour le moment.';
        setRoutesError(msg);
        setRoutesData(null);
        setSelectedLoopId(null);
      } finally {
        if (loadingTimer !== null) window.clearTimeout(loadingTimer);
        window.clearTimeout(slowTimer);
        if (!controller.signal.aborted) {
          setRoutesLoading(false);
          setIsColdTileRouteLoad(false);
        }
      }
    }, delay);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    bootReady,
    weatherSyncPending,
    routesRetryTick,
    mode,
    start.lat,
    start.lon,
    destination,
    selectedDate,
    minutesOfDay,
    activeTimeZone,
    durationMin,
    stopType,
    sunPreference,
    applyRoutesResponse,
  ]);

  // Background prefetcher: once the initial walk loads (warming the server WalkRouter),
  // silently pre-cache hourly slots across the active day so scrubbing the timeline is instant (0 ms).
  const hasLoadedInitialRoutes = routesData !== null && !routesLoading && !routesError;
  const minutesOfDayRef = useRef(minutesOfDay);
  minutesOfDayRef.current = minutesOfDay;
  useEffect(() => {
    if (!bootReady || !hasLoadedInitialRoutes || weatherSyncPending) return;
    if (mode === 'point-to-point' && !destination) return;

    const hoursList =
      activeDay && activeDay.hours.length > 0
        ? activeDay.hours.map((h) => h.hour)
        : [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

    const curMin = minutesOfDayRef.current;
    const curHour = Math.floor(curMin / 60);
    const preferredMinutes = new Set<number>();
    if (activeDay) {
      const smartBest = pickBestWindowStartMinutes(activeDay, durationMin);
      const smartLeastBad = pickLeastBadStartMinutes(activeDay, durationMin);
      if (smartBest !== null) preferredMinutes.add(smartBest);
      else if (smartLeastBad !== null) preferredMinutes.add(smartLeastBad);
    }
    for (const h of hoursList) {
      if (Math.abs(h - curHour) === 1) preferredMinutes.add(h * 60);
    }
    const candidateMinutes = Array.from(preferredMinutes)
      .filter((m) => hoursList.includes(Math.floor(m / 60)))
      .sort((a, b) => Math.abs(a - curMin) - Math.abs(b - curMin))
      .slice(0, 3);

    const missing = candidateMinutes.filter((min) => {
      const key = buildRouteCacheKey({
        mode,
        startLat: start.lat,
        startLon: start.lon,
        destLat: destination?.lat,
        destLon: destination?.lon,
        date: selectedDate,
        minutes: min,
        duration: durationMin,
        stop: stopType,
        pref: sunPreference,
        tz: activeTimeZone,
      });
      return !routeCacheRef.current.has(key);
    });
    if (missing.length === 0) return;

    const controller = new AbortController();
    const startTimer = window.setTimeout(async () => {
      // Gentle sequential prefetch (max 3 neighboring/best slots, 350ms spacing) to avoid CPU bursts
      for (let i = 0; i < missing.length; i++) {
        if (controller.signal.aborted) return;
        const min = missing[i];
        const key = buildRouteCacheKey({
          mode,
          startLat: start.lat,
          startLon: start.lon,
          destLat: destination?.lat,
          destLon: destination?.lon,
          date: selectedDate,
          minutes: min,
          duration: durationMin,
          stop: stopType,
          pref: sunPreference,
          tz: activeTimeZone,
        });
        if (routeCacheRef.current.has(key)) continue;
        const hh = String(Math.floor(min / 60)).padStart(2, '0');
        const mm = String(min % 60).padStart(2, '0');
        const params = new URLSearchParams({
          mode,
          lat: String(start.lat),
          lon: String(start.lon),
          time: `${selectedDate}T${hh}:${mm}`,
          tz: activeTimeZone,
          duration: String(durationMin),
          sunPriority: '0.82',
          stop: stopType,
          preference: sunPreference,
        });
        if (mode === 'point-to-point' && destination) {
          params.set('endLat', String(destination.lat));
          params.set('endLon', String(destination.lon));
        }
        try {
          const res = await fetch(`/api/routes?${params.toString()}`, {
            signal: controller.signal,
          });
          if (!res.ok || controller.signal.aborted) continue;
          const data = (await res.json().catch(() => null)) as RoutesResponse | null;
          if (data && 'loops' in data && !data.error) {
            setCachedRoute(routeCacheRef.current, key, data);
          }
        } catch {
          // Ignore aborted or transient background prefetches
        }
        if (i + 1 < missing.length && !controller.signal.aborted) {
          await new Promise((r) => window.setTimeout(r, 350));
        }
      }
    }, 450);

    return () => {
      window.clearTimeout(startTimer);
      controller.abort();
    };
  }, [
    bootReady,
    hasLoadedInitialRoutes,
    weatherSyncPending,
    mode,
    start.lat,
    start.lon,
    destination,
    selectedDate,
    activeDay,
    activeTimeZone,
    durationMin,
    stopType,
    sunPreference,
  ]);

  const reverseAndApplyStart = useCallback(async (lat: number, lon: number, knownLabel?: string) => {
    userChoseStartRef.current = true;
    pendingWalkLoopRef.current = null;
    gpsLocateReqRef.current++;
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
  }, []);

  const reverseAndApplyDest = useCallback(async (lat: number, lon: number, knownLabel?: string) => {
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
  }, []);

  /** Touch: the held point becomes the start at once. The toast turns it into the destination instead. */
  const handleMapLongPress = ({ lat, lon }: LatLon) => {
    const prevStart = start;
    const wasGps = isStartGps;
    void reverseAndApplyStart(lat, lon);
    showToast('Départ placé ici', 6000, {
      label: 'Plutôt y aller',
      onClick: () => {
        reverseStartAbortRef.current?.abort();
        setIsStartGps(wasGps);
        setStart(prevStart);
        setStartInput(wasGps ? '' : prevStart.label);
        void reverseAndApplyDest(lat, lon);
      },
    });
  };

  const handleSwapEndpoints = () => {
    if (!destination) return;
    userChoseStartRef.current = true;
    pendingWalkLoopRef.current = null;
    gpsLocateReqRef.current++;
    reverseStartAbortRef.current?.abort();
    reverseDestAbortRef.current?.abort();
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
    prevGpsFixRef.current = null;
    lastCompassAtRef.current = 0;
    setWalkingLoop(null);
    setUserHeadingDeg(null);
    setWalkNextCue(null);
    setWalkSunnySideLabel(null);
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
      // ignore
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
          const { latitude, longitude, accuracy, heading } = pos.coords;
          const prevFix = prevGpsFixRef.current;
          setUserGpsPos({ lat: latitude, lon: longitude });

          // Keep the anchor until the walker moved enough to derive a stable bearing (1 Hz fixes are ~1.3 m apart)
          const movedEnough =
            !prevFix || approxDistMeters(prevFix, { lat: latitude, lon: longitude }) >= 4;
          if (movedEnough) prevGpsFixRef.current = { lat: latitude, lon: longitude };

          if (heading !== null && Number.isFinite(heading)) {
            setUserHeadingDeg(heading);
          } else if (prevFix && movedEnough && Date.now() - lastCompassAtRef.current > 3000) {
            const mPerLon = 111320 * Math.cos((latitude * Math.PI) / 180);
            const dx = (longitude - prevFix.lon) * mPerLon;
            const dy = (latitude - prevFix.lat) * 111132;
            const brg = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
            setUserHeadingDeg(brg);
          }

          const prog = computeWalkGuidance(loop, latitude, longitude, walkProgressIdxRef.current);
          walkProgressIdxRef.current = prog.matchedIdx;
          setWalkNextCue(prog.nextCueText);
          setWalkSunnySideLabel(prog.sunnySideLabel);

          const remKm = (prog.remainingMeters / 1000).toFixed(2).replace('.', ',');
          const remMin = Math.max(1, Math.round(prog.remainingMeters / 75));
          const activeLabel = !loop.hasDirectSun
            ? 'Balade en cours'
            : loop.effectivePreference === 'shade'
              ? 'Balade au frais'
              : 'En train de lézarder';
          setWalkGpsStatus(
            prog.offTrackMeters > 60
              ? `À ${Math.round(prog.offTrackMeters)} m du tracé · ±${Math.round(accuracy)} m`
              : `${activeLabel} · ±${Math.round(accuracy)} m`
          );
          const sunTag = loop.hasDirectSun
            ? loop.effectivePreference === 'shade'
              ? `${Math.max(0, 100 - loop.sunPct)}% à l’ombre`
              : `${loop.sunPct}% au soleil`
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
    async (loop: RouteLoop, gpsOverride?: LatLon) => {
      const effectiveGps = gpsOverride ?? userGpsPos;
      const distToStart = effectiveGps ? approxDistMeters(effectiveGps, startRef.current) : null;
      if (distToStart === null || distToStart > WALK_START_MAX_DIST_METERS) return;
      const sessionId = ++walkSessionIdRef.current;
      walkProgressIdxRef.current = 0;
      setPreviewingLoopId(null);
      setPreviewMinutes(null);
      setPickedPoint(null);
      setMobileLocationOpen(false);
      setDesktopLocationOpen(false);
      setSelectedLoopId(loop.id);
      setWalkingLoop(loop);
      setFollowGps(true);
      setWalkFollowMode(qualityTier === '2d' ? 'north-up' : 'chase');

      // Request iOS Safari compass permission inside the user gesture when available
      const DeviceOri = window.DeviceOrientationEvent as
        | (typeof DeviceOrientationEvent & { requestPermission?: () => Promise<string> })
        | undefined;
      if (DeviceOri && typeof DeviceOri.requestPermission === 'function') {
        void DeviceOri.requestPermission().catch(() => {});
      }

      const initPos = effectiveGps ?? startRef.current;
      const initGuidance = computeWalkGuidance(loop, initPos.lat, initPos.lon, 0);
      setWalkNextCue(initGuidance.nextCueText);
      setWalkSunnySideLabel(initGuidance.sunnySideLabel);

      const km = (loop.distanceMeters / 1000).toFixed(1).replace('.', ',');
      const walkPrefix = loop.hasDirectSun
        ? loop.effectivePreference === 'shade'
          ? `${Math.max(0, 100 - loop.sunPct)}% à l’ombre`
          : `${loop.sunPct}% au soleil`
        : 'En balade';
      setWalkMetrics(`${walkPrefix} · ${formatDuration(loop.durationMin)} (${km} km)`);

      await acquireWakeLock(sessionId);
      if (walkSessionIdRef.current !== sessionId) return;

      startGpsWatch(loop, sessionId);
    },
    [userGpsPos, qualityTier, acquireWakeLock, startGpsWatch]
  );

  const handleUseCurrentLocation = useCallback(
    (loopToStart?: RouteLoop) => {
      if (!('geolocation' in navigator)) {
        showToast('Géolocalisation non disponible sur ce navigateur.');
        return;
      }
      if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
        showToast('Sur smartphone, le GPS (et la PWA) exigent HTTPS — ok sur localhost ou après déploiement.', 5000);
        return;
      }
      userChoseStartRef.current = true;
      pendingWalkLoopRef.current = loopToStart ?? null;
      const reqId = ++gpsLocateReqRef.current;
      reverseStartAbortRef.current?.abort();
      showToast('On te repère au soleil…', 1800);
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (gpsLocateReqRef.current !== reqId) return;
          const fix = { lat: pos.coords.latitude, lon: pos.coords.longitude };
          setUserGpsPos(fix);
          const pendingLoop = pendingWalkLoopRef.current;
          pendingWalkLoopRef.current = null;

          if (pendingLoop && approxDistMeters(fix, startRef.current) <= 250) {
            void startWalkMode(pendingLoop, fix);
            return;
          }

          setIsStartGps(true);
          setStart({ lat: fix.lat, lon: fix.lon, label: 'Ma position' });
          setStartInput('');
          mapRef.current?.flyToPoint(fix.lat, fix.lon, 16);
          showToast(
            pendingLoop
              ? 'Position trouvée — tes parcours se mettent à jour'
              : 'Départ calé sur ta position',
            2200
          );
        },
        (err) => {
          if (gpsLocateReqRef.current !== reqId) return;
          pendingWalkLoopRef.current = null;
          showToast(err.code === 1 ? 'Autorisation de position refusée.' : 'Impossible de récupérer le GPS.');
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
      );
    },
    [showToast, startWalkMode]
  );

  // Device compass listener while walking
  useEffect(() => {
    if (!walkingLoop) return;
    const applyCompass = (deg: number) => {
      lastCompassAtRef.current = Date.now();
      // Sensors fire at up to 60 Hz: ignore sub-2 deg jitter to avoid re-rendering the whole app
      setUserHeadingDeg((cur) =>
        cur !== null && Math.abs(((deg - cur + 540) % 360) - 180) < 2 ? cur : deg
      );
    };
    const onOrient = (e: Event) => {
      const ev = e as DeviceOrientationEvent & { webkitCompassHeading?: number };
      if (typeof ev.webkitCompassHeading === 'number' && Number.isFinite(ev.webkitCompassHeading)) {
        applyCompass(ev.webkitCompassHeading);
      } else if (ev.absolute && typeof ev.alpha === 'number' && Number.isFinite(ev.alpha)) {
        applyCompass((360 - ev.alpha) % 360);
      }
    };
    window.addEventListener('deviceorientationabsolute', onOrient);
    window.addEventListener('deviceorientation', onOrient);
    return () => {
      window.removeEventListener('deviceorientationabsolute', onOrient);
      window.removeEventListener('deviceorientation', onOrient);
    };
  }, [walkingLoop]);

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
  const previewLoop = useMemo(
    () => (previewingLoopId ? loops.find((l) => l.id === previewingLoopId) ?? null : null),
    [loops, previewingLoopId]
  );

  const stopPreview = useCallback(() => {
    setPreviewingLoopId(null);
    setPreviewMinutes(null);
    const prevTier = prevQualityBeforePreviewRef.current;
    if (prevTier) {
      prevQualityBeforePreviewRef.current = null;
      setQualityTier(prevTier);
    }
  }, []);

  useEffect(() => {
    if (previewingLoopId && !previewLoop) {
      stopPreview();
    }
  }, [previewingLoopId, previewLoop, stopPreview]);

  const handleTogglePreview = useCallback(
    (loop: RouteLoop) => {
      if (previewingLoopId === loop.id) {
        stopPreview();
        return;
      }
      setPickedPoint(null);
      setSelectedLoopId(loop.id);
      setPreviewMinutes(minutesOfDay);
      setPreviewingLoopId(loop.id);
      if (qualityTier === '2d') {
        prevQualityBeforePreviewRef.current = '2d';
        setQualityTier('3d');
      }
      if (window.matchMedia('(max-width: 767px)').matches) {
        setMobileDeckCollapsed(true);
      }
    },
    [previewingLoopId, stopPreview, minutesOfDay, qualityTier]
  );

  const handleSelectMinutes = useCallback(
    (mins: number, immediate?: boolean) => {
      stopPreview();
      routeDelayRef.current = immediate ? 40 : 180;
      setMinutesOfDay(mins);
    },
    [stopPreview]
  );

  const handleJumpNow = useCallback(() => {
    stopPreview();
    const now = getNowInTimeZone(activeTimeZone);
    setSelectedDayIdx(0);
    setSelectedDate(now.dateStr);
    const snapped = Math.round(now.minutes / 5) * 5;
    routeDelayRef.current = 40;
    setMinutesOfDay(snapped);
  }, [activeTimeZone, stopPreview]);

  const handleResetNorth = useCallback(() => {
    mapRef.current?.resetNorth();
  }, []);

  const handleRecenter = useCallback(() => {
    if (previewingLoopId) {
      stopPreview();
      setFitTrigger((v) => v + 1);
      return;
    }
    mapRef.current?.fitActiveRoute();
  }, [previewingLoopId, stopPreview]);

  const handleExitPointToPoint = useCallback(() => {
    reverseDestAbortRef.current?.abort();
    setDestination(null);
    setDestInput('');
    setMode('loop');
    setPickedPoint(null);
    showToast('Arrivée retirée', 6000, {
      label: 'Annuler',
      onClick: () => {
        if (!destination) return;
        setMode('point-to-point');
        setDestination(destination);
        setDestInput(destination.label);
      },
    });
  }, [destination, showToast]);

  const handleModeChange = useCallback(
    (nextMode: RouteMode) => {
      stopPreview();
      setMode(nextMode);
      setPickedPoint(null);
      if (nextMode === 'loop') {
        reverseDestAbortRef.current?.abort();
        setDestination(null);
        setDestInput('');
      }
    },
    [stopPreview]
  );

  const handleUserSelectLoop = useCallback(
    (id: string) => {
      if (previewingLoopId && previewingLoopId !== id) {
        stopPreview();
      }
      setSelectedLoopId(id);
      setMobileDeckCollapsed(false);
      setFitTrigger((v) => v + 1);
    },
    [previewingLoopId, stopPreview]
  );

  const desktopSunnySummary = useMemo(() => {
    if (!activeDay) return null;
    if (activeDay.verdict.canWalkInSun && activeDay.bestWindow) {
      const bw = activeDay.bestWindow;
      const pw = activeDay.possibleWindow;
      return {
        tone: 'sun' as const,
        text: `Meilleur créneau · ${bw.startHour}h–${bw.endHour}h · ${Math.round(bw.temp)}°`,
        title: pw
          ? `Balade au soleil possible de ${pw.startHour}h à ${pw.endHour}h`
          : bw.weatherLabel,
        startMinutes: pickBestWindowStartMinutes(activeDay, durationMin) ?? bw.startHour * 60,
      };
    }
    if (activeDay.leastBadSlot) {
      const lb = activeDay.leastBadSlot;
      const label = (lb.shortLabel ?? 'Moins pire').toLowerCase();
      return {
        tone: 'muted' as const,
        text: `Pas de soleil · ${label} à ${lb.hour}h`,
        title: lb.reason,
        startMinutes: pickLeastBadStartMinutes(activeDay, durationMin) ?? lb.hour * 60,
      };
    }
    return null;
  }, [activeDay, durationMin]);

  const modeTabs = (
    <Tabs.Root
      value={effectivePreference}
      onValueChange={(v) => setSunPreference(v === 'shade' ? 'shade' : 'sun')}
    >
      <Tabs.List className="inline-flex rounded-full bg-[#EAE0CF]/85 p-0.5" aria-label="Ambiance">
        <Tabs.Tab
          value="sun"
          className="inline-flex min-h-7.5 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold text-[#5C544B] transition hover:text-[#1F1B16] data-[active]:bg-white data-[active]:text-[#1F1B16] data-[active]:shadow-xs md:text-xs"
        >
          <Sun weight="duotone" size={13} className="shrink-0 text-[#E8921A]" aria-hidden="true" />
          <span>Soleil</span>
        </Tabs.Tab>
        <Tabs.Tab
          value="shade"
          className="inline-flex min-h-7.5 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-semibold text-[#5C544B] transition hover:text-[#1F1B16] data-[active]:bg-white data-[active]:text-[#1F1B16] data-[active]:shadow-xs md:text-xs"
        >
          <Tree weight="duotone" size={13} className="shrink-0 text-[#4D7C5F]" aria-hidden="true" />
          <span>Frais</span>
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
      userChoseStartRef.current = true;
      pendingWalkLoopRef.current = null;
      gpsLocateReqRef.current++;
      reverseStartAbortRef.current?.abort();
      setIsStartGps(false);
      setStart({ lat: item.lat, lon: item.lon, label: item.label });
      setStartInput(item.label);
      // Clear stale destination if user jumped to another city (> 5.5 km away)
      if (destination && approxDistMeters(destination, item) > 5500) {
        reverseDestAbortRef.current?.abort();
        setDestination(null);
        setDestInput('');
        setMode('loop');
      }
      mapRef.current?.flyToPoint(item.lat, item.lon, 15.8);
    },
    onLocate: () => handleUseCurrentLocation(),
    onDestInputChange: setDestInput,
    onSelectDest: (item: { lat: number; lon: number; label: string }) => {
      reverseDestAbortRef.current?.abort();
      setDestination({ lat: item.lat, lon: item.lon, label: item.label });
      setDestInput(item.label);
      setMode('point-to-point');
    },
    onExitPointToPoint: handleExitPointToPoint,
    onSwapEndpoints: handleSwapEndpoints,
    onDurationChange: setDurationMin,
    onStopChange: setStopType,
  };

  const sharedDeckProps = {
    mode,
    loops,
    selectedLoopId,
    isDay,
    hasDirectSun: effectiveHasDirectSun,
    effectivePreference,
    canStartWalk,
    needsGps: userGpsPos === null,
    walkDisabledReason,
    previewingLoopId,
    loading: routesLoading,
    coldLoading: isColdTileRouteLoad,
    error: routesError ?? routesData?.error,
    onSelectLoop: handleUserSelectLoop,
    onStartWalk: (loop: RouteLoop) => void startWalkMode(loop),
    onTogglePreview: handleTogglePreview,
    onRequestGps: (loop?: RouteLoop) => handleUseCurrentLocation(loop),
    onWalkBlocked: (reason: string) => showToast(reason, 3200),
    onRetry: () => {
      setRoutesError(null);
      setRoutesLoading(true);
      setRoutesRetryTick((v) => v + 1);
    },
  };

  return (
    <div className="relative h-dvh w-dvw overflow-hidden bg-[#FAF6EE]">
      {/* FULL-BLEED 3D MAP */}
      <main className="absolute inset-0" aria-label="Carte 3D interactive Lézarde">
        <WalkMap
          key={glRestoreTick}
          ref={mapRef}
          initialCamera={restoredCameraRef.current}
          mode={mode}
          qualityTier={qualityTier}
          perfDebugOverrides={perfDebugOverrides}
          start={start}
          isStartGps={isStartGps}
          destination={destination}
          pickedPoint={pickedPoint}
          sun={benchSunOverride ?? sun}
          hasDirectSun={benchSunOverride ? true : effectiveHasDirectSun}
          skyCondition={benchSunOverride ? 'sunny' : effectiveSkyCondition}
          sunshineFactor={benchSunOverride ? 1 : effectiveSunshineFactor}
          month={Number(selectedDate.slice(5, 7))}
          loops={loops}
          selectedLoopId={selectedLoopId}
          fitTrigger={fitTrigger}
          mobileDeckCollapsed={mobileDeckCollapsed}
          walkingLoop={walkingLoop}
          previewLoop={previewLoop}
          previewStartDate={selectedDate}
          previewStartMinutes={minutesOfDay}
          previewTimeZone={activeTimeZone}
          previewWeatherDay={activeDay}
          previewSpeed={previewSpeed}
          userGpsPos={userGpsPos}
          userHeadingDeg={userHeadingDeg}
          followGps={followGps}
          walkFollowMode={walkFollowMode}
          onSelectLoop={handleUserSelectLoop}
          onPickMapPoint={(pt) => setPickedPoint(pt)}
          onLongPress={handleMapLongPress}
          onClickEndPin={handleExitPointToPoint}
          onUserDragMap={() => {
            if (walkingLoop && followGps) setFollowGps(false);
            if (!walkingLoop) setMobileDeckCollapsed(true);
          }}
          onBearingChange={handleBearingChange}
          onViewportSettled={handleViewportSettled}
          onPreviewMinuteChange={setPreviewMinutes}
          onPreviewEnd={stopPreview}
          onGlRestore={(camera) => {
            restoredCameraRef.current = camera;
            setGlRestoreTick((v) => v + 1);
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

        {/* Top-Right Floating Map Controls during Walk Mode (Desktop & Mobile) */}
        {walkingLoop && (
          <TopHud
            subscribeBearing={subscribeBearing}
            canInstallPwa={Boolean(installPrompt) || isIosInstallable}
            qualityTier={qualityTier}
            onQualityChange={handleQualityChange}
            onResetNorth={handleResetNorth}
            onRecenter={handleRecenter}
            onInstallPwa={() => void handleInstallPwa()}
          />
        )}

        {/* Walk Mode Collapsed Attribution tucked below TopHud */}
        {walkingLoop && (
          <div className="pointer-events-none absolute top-[calc(max(12px,env(safe-area-inset-top))+50px)] right-[max(12px,env(safe-area-inset-right))] z-20 md:top-[calc(max(14px,env(safe-area-inset-top))+46px)] md:right-[max(14px,env(safe-area-inset-right))]">
            <MapAttribution side="bottom" align="end" className="pointer-events-auto" />
          </div>
        )}

        {/* Desktop Top-Right Stack: [Installer (if any)] [Legend] [(i)] + conditional Compass below */}
        {!walkingLoop && (
          <div className="pointer-events-none absolute top-[max(14px,env(safe-area-inset-top))] right-[max(14px,env(safe-area-inset-right))] z-10 hidden flex-col items-end gap-1.5 select-none md:flex">
            <div className="flex items-center gap-1.5">
              {(Boolean(installPrompt) || isIosInstallable) && (
                <button
                  type="button"
                  onClick={() => void handleInstallPwa()}
                  aria-label="Installer Lézarde sur ton écran"
                  title="Installer Lézarde"
                  className="pointer-events-auto inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#1F1B16]/12 bg-[#FAF6EE]/92 px-2.5 text-[11px] font-semibold text-[#1F1B16] shadow-sm backdrop-blur-md transition hover:bg-white"
                >
                  <DownloadSimple weight="bold" size={13} className="shrink-0" aria-hidden="true" />
                  <span>Installer</span>
                </button>
              )}

              <div
                aria-label="Légende de la carte"
                className="inline-flex h-7 items-center gap-3 rounded-full border border-[#1F1B16]/10 bg-[#FAF6EE]/92 px-3 text-[11px] font-medium text-[#5C544B] shadow-sm backdrop-blur-md"
              >
                {effectiveHasDirectSun ? (
                  <>
                    <span className="inline-flex items-center gap-1.5">
                      <i className="h-2.5 w-2.5 rounded-full bg-[#E8921A]" /> Au soleil
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <i className="h-2.5 w-2.5 rounded-full border-2 border-[#6B9A7C] bg-white" /> Parcs &amp; bois
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <i className="h-2.5 w-2.5 rounded-full bg-[#4A5D73]" /> À l’ombre
                    </span>
                  </>
                ) : (
                  <>
                    <span className="inline-flex items-center gap-1.5">
                      <i className={`h-2.5 w-2.5 rounded-full ${effectiveSkyCondition === 'night' ? 'bg-[#9DB2CC]' : 'bg-[#4A5D73]'}`} />
                      <WeatherIcon
                        skyCondition={effectiveSkyCondition}
                        weatherLabel={currentWeatherSlot?.weatherLabel}
                        size={14}
                      />
                      {effectiveSkyCondition === 'rain'
                        ? 'Pluie'
                        : effectiveSkyCondition === 'overcast'
                          ? 'Couvert'
                          : 'Nuit'}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <i className="h-2.5 w-2.5 rounded-full border-2 border-[#6B9A7C] bg-white" /> Parcs &amp; bois
                    </span>
                  </>
                )}
              </div>

              <MapAttribution side="bottom" align="end" className="pointer-events-auto" />
            </div>

            <CompassButton
              subscribeBearing={subscribeBearing}
              onResetNorth={handleResetNorth}
              className="pointer-events-auto"
            />
          </div>
        )}

        {/* Mobile Top-Right Compass (only appears when rotated away from North) */}
        {!walkingLoop && (
          <div className="pointer-events-none absolute top-[calc(max(12px,env(safe-area-inset-top))+98px)] right-[max(12px,env(safe-area-inset-right))] z-10 flex flex-col items-end select-none md:hidden">
            <CompassButton
              subscribeBearing={subscribeBearing}
              onResetNorth={handleResetNorth}
              className="pointer-events-auto"
            />
          </div>
        )}

        {/* Floating Walk Flythrough Status Pill */}
        {previewLoop && !walkingLoop && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto absolute top-[calc(max(12px,env(safe-area-inset-top))+98px)] left-1/2 z-20 inline-flex max-w-[min(88dvw,400px)] -translate-x-1/2 items-center gap-2 rounded-full border border-[#E8921A]/50 bg-[#1F1B16]/92 py-1 pr-1.5 pl-3 text-[11.5px] font-semibold text-[#FAF6EE] shadow-xl backdrop-blur-md md:top-[calc(max(14px,env(safe-area-inset-top))+38px)] md:left-[calc(50%+190px)]"
          >
            <span className="max-w-[200px] truncate sm:max-w-[260px]">{previewLoop.title}</span>
            <span aria-hidden="true" className="opacity-50">·</span>
            <span className="shrink-0 tabular-nums">
              {formatMinutes(previewMinutes ?? minutesOfDay)}
            </span>
            <button
              type="button"
              onClick={() => setPreviewSpeed((s) => (s === 1 ? 2 : s === 2 ? 3 : 1))}
              aria-label={`Changer la vitesse de lecture (actuellement ×${previewSpeed})`}
              title="Vitesse de lecture"
              className="inline-flex h-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white/15 px-2 text-[11px] font-bold tabular-nums text-[#FAF6EE] transition hover:bg-white/25"
            >
              ×{previewSpeed}
            </button>
            <button
              type="button"
              onClick={stopPreview}
              aria-label="Arrêter le survol de la balade"
              className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#FAF6EE] text-[#1F1B16] transition hover:bg-[#FEF3C7]"
            >
              <Stop weight="fill" size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Non-blocking Cold-Tile 3D Loading Pill (appears only when fetching an uncached tile > 350ms) */}
        {showTileLoadingPill && !walkingLoop && !previewLoop && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute top-[calc(max(12px,env(safe-area-inset-top))+98px)] left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[#FBBF24]/45 bg-[#FAF6EE]/95 px-3 py-1.5 text-[11px] font-semibold text-[#1F1B16] shadow-md backdrop-blur-md md:top-[max(14px,env(safe-area-inset-top))] md:left-[calc(50%+190px)]"
          >
            <SunLoader variant="inline" label="Chargement du quartier en 3D…" />
          </div>
        )}

        {/* Desktop Right-Edge Controls: Quality Tier (2D/3D/3D+) + Recenter */}
        {!walkingLoop && (
          <div className="pointer-events-none absolute right-[max(14px,env(safe-area-inset-right))] bottom-[max(156px,calc(env(safe-area-inset-bottom)+156px))] z-10 hidden flex-col items-end gap-1.5 select-none md:flex">
            <QualitySelector
              value={qualityTier}
              onChange={handleQualityChange}
              side="left"
              align="end"
              className="pointer-events-auto"
            />
            <button
              type="button"
              onClick={handleRecenter}
              aria-label="Recentrer sur le trajet"
              title="Recentrer"
              className="pointer-events-auto inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-[#1F1B16]/10 bg-[#FAF6EE]/92 text-[#1F1B16] shadow-sm backdrop-blur-md transition hover:bg-white"
            >
              <Crosshair weight="bold" size={17} aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Desktop Bottom-Center Floating SunDock over the 3D Map */}
        {!walkingLoop && (
          <div className="pointer-events-none absolute right-[max(16px,env(safe-area-inset-right))] bottom-[max(20px,env(safe-area-inset-bottom))] left-[calc(max(14px,env(safe-area-inset-left))+398px)] z-10 hidden justify-center select-none md:flex">
            <SunDock
              day={activeDay}
              otherDay={otherDay}
              selectedDayIdx={selectedDayIdx}
              onSelectDay={selectDay}
              sunFallback={sunFallback}
              minutesOfDay={previewMinutes ?? minutesOfDay}
              sun={sun}
              weatherSlot={currentWeatherSlot}
              observation={weather?.observation}
              observationsPending={weather?.observationsPending}
              skyCondition={effectiveSkyCondition}
              hasDirectSun={effectiveHasDirectSun}
              effectivePreference={effectivePreference}
              durationMin={durationMin}
              timezoneLabel={timezoneLabel}
              isNowActive={isNowActive && previewMinutes === null}
              onSelectMinutes={handleSelectMinutes}
              onJumpNow={handleJumpNow}
              className="pointer-events-auto w-full max-w-[620px]"
            />
          </div>
        )}

        {/* Toast Notifications */}
        {toast && (
          <div
            role="status"
            aria-live="polite"
            className="absolute top-[calc(max(12px,env(safe-area-inset-top))+96px)] left-1/2 z-30 w-max max-w-[min(92dvw,420px)] -translate-x-1/2 rounded-full bg-[#1F1B16]/94 px-4 py-2 text-center text-xs font-medium text-[#FAF6EE] shadow-xl md:top-[calc(max(14px,env(safe-area-inset-top))+56px)]"
          >
            {toast.msg}
            {toast.action && (
              <button
                type="button"
                onClick={() => {
                  toast.action?.onClick();
                  setToast(null);
                }}
                className="-my-2 ml-1 min-h-10 cursor-pointer px-2 font-bold underline underline-offset-2"
              >
                {toast.action.label}
              </button>
            )}
          </div>
        )}

        {/* Walk Mode HUD */}
        {walkingLoop && (
          <WalkHud
            loop={walkingLoop}
            gpsStatus={walkGpsStatus}
            metricsText={walkMetrics}
            nextCueText={walkNextCue}
            sunnySideLabel={walkSunnySideLabel}
            followGps={followGps}
            followMode={walkFollowMode}
            onFollow={() => {
              if (!followGps) {
                setFollowGps(true);
              } else {
                setWalkFollowMode((m) => (m === 'chase' ? 'north-up' : 'chase'));
              }
            }}
            onStop={() => stopWalkMode(true)}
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

      {/* ==================== MOBILE (<md) OVERLAYS ==================== */}
      {!walkingLoop && (
        <>
          <header
            aria-label="En-tête et filtres Lézarde"
            className="pointer-events-none absolute top-[max(12px,env(safe-area-inset-top))] right-[max(12px,env(safe-area-inset-right))] left-[max(12px,env(safe-area-inset-left))] z-20 flex flex-col gap-1.5 select-none md:hidden"
          >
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
                {modeTabs}
              </div>

              {(Boolean(installPrompt) || isIosInstallable) && (
                <button
                  type="button"
                  onClick={() => void handleInstallPwa()}
                  aria-label="Installer Lézarde sur ton écran"
                  title="Installer Lézarde"
                  className="pointer-events-auto inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-[#1F1B16]/12 bg-[#FAF6EE]/92 text-[#1F1B16] shadow-sm backdrop-blur-md transition hover:bg-white"
                >
                  <DownloadSimple weight="bold" size={16} aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="pointer-events-auto">
              <FilterChipsBar
                {...sharedFilterProps}
                variant="floating"
                locationOpen={mobileLocationOpen}
                onLocationOpenChange={setMobileLocationOpen}
              />
            </div>
          </header>

          <div className="pointer-events-none absolute right-[env(safe-area-inset-right)] bottom-0 left-[env(safe-area-inset-left)] z-20 flex flex-col gap-1.5 pb-[max(12px,env(safe-area-inset-bottom))] select-none md:hidden">
            <div className="flex items-end justify-between gap-2 px-3">
              <div className="flex items-center gap-1.5">
                {loops.length > 0 && (
                  <div
                    aria-label="Légende de la carte"
                    className="inline-flex h-7 items-center gap-2 rounded-full border border-[#1F1B16]/10 bg-[#FAF6EE]/90 px-2.5 text-[10px] font-medium text-[#5C544B] shadow-xs backdrop-blur-md"
                  >
                    {effectiveHasDirectSun ? (
                      <>
                        <span className="inline-flex items-center gap-1">
                          <i className="h-2 w-2 rounded-full bg-[#E8921A]" /> Soleil
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <i className="h-2 w-2 rounded-full border-2 border-[#6B9A7C] bg-white" /> Parcs
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <i className="h-2 w-2 rounded-full bg-[#4A5D73]" /> Ombre
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="inline-flex items-center gap-1">
                          <i className={`h-2 w-2 rounded-full ${effectiveSkyCondition === 'night' ? 'bg-[#9DB2CC]' : 'bg-[#4A5D73]'}`} /> Trajet
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <i className="h-2 w-2 rounded-full border-2 border-[#6B9A7C] bg-white" /> Parcs
                        </span>
                      </>
                    )}
                  </div>
                )}

                <MapAttribution side="top" align="start" className="pointer-events-auto" />
              </div>

              <div className="flex flex-col items-end gap-1.5">
                <QualitySelector
                  value={qualityTier}
                  onChange={handleQualityChange}
                  side="top"
                  align="end"
                  className="pointer-events-auto"
                />
                <button
                  type="button"
                  onClick={handleRecenter}
                  aria-label="Recentrer sur le trajet"
                  title="Recentrer"
                  className="pointer-events-auto inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-[#1F1B16]/10 bg-[#FAF6EE]/92 text-[#1F1B16] shadow-sm backdrop-blur-md transition hover:bg-white"
                >
                  <Crosshair weight="bold" size={17} aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="pointer-events-auto px-3">
              <SunDock
                day={activeDay}
                otherDay={otherDay}
                selectedDayIdx={selectedDayIdx}
                onSelectDay={selectDay}
                sunFallback={sunFallback}
                minutesOfDay={previewMinutes ?? minutesOfDay}
                sun={sun}
                weatherSlot={currentWeatherSlot}
                observation={weather?.observation}
                observationsPending={weather?.observationsPending}
                skyCondition={effectiveSkyCondition}
                hasDirectSun={effectiveHasDirectSun}
                effectivePreference={effectivePreference}
                durationMin={durationMin}
                timezoneLabel={timezoneLabel}
                isNowActive={isNowActive && previewMinutes === null}
                onSelectMinutes={handleSelectMinutes}
                onJumpNow={handleJumpNow}
              />
            </div>

            <div className="pointer-events-auto">
              <RouteDeck
                {...sharedDeckProps}
                layout="mobile"
                collapsed={mobileDeckCollapsed}
                onToggleCollapsed={() => setMobileDeckCollapsed((c) => !c)}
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

              {modeTabs}
            </div>

            {desktopSunnySummary && (
              <button
                type="button"
                title={desktopSunnySummary.title}
                onClick={() => handleSelectMinutes(desktopSunnySummary.startMinutes, true)}
                className={`flex w-full cursor-pointer items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-left text-[11.5px] font-semibold transition ${
                  desktopSunnySummary.tone === 'sun'
                    ? 'border-[#FBBF24]/50 bg-[#FEF3C7]/75 text-[#7C4207] hover:bg-[#FEF3C7]'
                    : 'border-[#4A5D73]/25 bg-[#94A8BD]/18 text-[#1E293B] hover:bg-[#94A8BD]/28'
                }`}
              >
                <Star
                  weight="fill"
                  size={14}
                  aria-hidden="true"
                  className={`shrink-0 ${
                    desktopSunnySummary.tone === 'sun' ? 'text-[#E8921A]' : 'text-[#4A5D73]'
                  }`}
                />
                <span className="truncate">{desktopSunnySummary.text}</span>
              </button>
            )}

            <FilterChipsBar
              {...sharedFilterProps}
              variant="embedded"
              locationOpen={desktopLocationOpen}
              onLocationOpenChange={setDesktopLocationOpen}
            />
          </div>

          <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-3">
            <RouteDeck {...sharedDeckProps} layout="desktop" />
          </div>
        </aside>
      )}

      {/* Local/LAN/opt-in (?debug=1) Performance Auto-Test Overlay — hidden in public prod */}
      {isPerfDebugEnabled() && (
        <PerfDebugOverlay
          overrides={perfDebugOverrides}
          onChangeOverrides={handlePerfDebugChange}
          qualityTier={qualityTier}
          onChangeQualityTier={handleQualityChange}
          getMapInstance={() => mapRef.current?.getMapInstance() ?? null}
          onSetBenchSunOverride={setBenchSunOverride}
          walkingMode={walkingLoop !== null}
        />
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
