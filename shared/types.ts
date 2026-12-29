export type StopCategory = 'none' | 'cafe' | 'restaurant' | 'bakery' | 'bar' | 'park';
export type RouteMode = 'loop' | 'point-to-point';
export type SkyCondition = 'sunny' | 'partly-cloudy' | 'overcast' | 'rain' | 'night';
export type WeatherConfidence = 'high' | 'medium' | 'low';
export type WeatherSlotTier = 'recommended' | 'possible' | 'least-bad' | 'unfavorable';
export type SunPreference = 'sun' | 'shade' | 'auto';
export type SunnySide = 'left' | 'right' | 'both' | 'none';

export interface SolarWeatherState {
  skyCondition: SkyCondition;
  hasDirectSun: boolean;
  sunshineFactor: number;
  cloudCover: number;
  rainMm: number;
  rainProb: number;
  weatherLabel: string;
  weatherIcon: string;
  temp: number;
  feelsLike: number;
  wind: number;
  windDirDeg?: number;
  summaryText: string;
}

export interface WeatherDayVerdict {
  status: 'sunny' | 'mixed' | 'overcast' | 'rain';
  headline: string;
  subline?: string;
  canWalkInSun: boolean;
}

export interface LatLon {
  lat: number;
  lon: number;
}

export interface StartPoint extends LatLon {
  label: string;
}

export interface CityBbox {
  south: number;
  north: number;
  west: number;
  east: number;
}

export interface DatasetMeta {
  city?: string;
  zone?: string;
  center: LatLon;
  bbox: CityBbox;
  metersPerDegLat: number;
  metersPerDegLon: number;
  fetchedAt: string;
}

export interface ConfigResponse {
  defaultStart: StartPoint;
  timezone?: string;
  tileZoom: number;
  detectedFromIp?: boolean;
}

export interface SunPosition {
  altitude: number;
  altitudeDeg: number;
  azimuth: number;
  azimuthDeg: number;
  sunDir: [number, number];
  isDay: boolean;
}

export interface WeatherHourSlot {
  time: string;
  date: string;
  hour: number;
  label: string;
  temp: number;
  feelsLike: number;
  cloudCover: number;
  directRadiation: number;
  sunshineMin: number;
  rainProb: number;
  rainMm: number;
  wind: number;
  windDirDeg?: number;
  weatherLabel: string;
  weatherIcon: string;
  sunAltitudeDeg: number;
  sunAzimuthDeg: number;
  isDay: boolean;
  skyCondition: SkyCondition;
  sunshineFactor: number;
  walkScore: number;
  tier: WeatherSlotTier;
  /** Cover per cloud layer, in percent. */
  cloudLow?: number;
  cloudMid?: number;
  cloudHigh?: number;
  /** Agreement between forecast models on whether the sun will be out. */
  confidence?: WeatherConfidence;
  /** True when live observations changed this hour's forecast. */
  nowcastAdjusted?: boolean;
}

export interface WeatherSource {
  id: string;
  label: string;
  kind: 'model' | 'observation';
}

export interface WeatherObservation {
  stationId: string;
  distanceKm: number;
  observedAt: string;
  summary: string;
}

export interface BestWindow {
  startHour: number;
  endHour: number;
  peakHour?: number;
  time: string;
  score: number;
  temp: number;
  weatherLabel: string;
  weatherIcon: string;
  cloudCover: number;
  skyCondition: SkyCondition;
}

export interface PossibleWindow {
  startHour: number;
  endHour: number;
}

export interface LeastBadSlot {
  hour: number;
  time: string;
  label: string;
  temp: number;
  rainMm: number;
  rainProb: number;
  weatherLabel: string;
  weatherIcon: string;
  shortLabel?: string;
  reason: string;
}

export interface WeatherDay {
  date: string;
  label: string;
  sunrise: string | null;
  sunset: string | null;
  hours: WeatherHourSlot[];
  bestWindow: BestWindow | null;
  possibleWindow: PossibleWindow | null;
  leastBadSlot: LeastBadSlot | null;
  verdict: WeatherDayVerdict;
}

export interface WeatherResponse {
  fetchedAt: string;
  timezone: string;
  timezoneAbbreviation?: string;
  utcOffsetSeconds?: number;
  days: WeatherDay[];
  sources?: WeatherSource[];
  observation?: WeatherObservation;
  /** Observation services had not answered yet: ask again with `obs=wait` for the final version. */
  observationsPending?: boolean;
}

export interface RouteSpot {
  name: string;
  type: string;
  sunPct: number;
  lon: number;
  lat: number;
}

export interface RouteStop {
  name: string;
  category: Exclude<StopCategory, 'none'>;
  icon: string;
  label: string;
  cuisine: string | null;
  lon: number;
  lat: number;
  sunPct: number;
  outdoor: boolean;
  detourMeters: number;
  hours?: string | null;
  openStatus?: 'open' | 'closed' | 'unknown';
}

export interface RouteSegment {
  inSun: boolean;
  inGreenery?: boolean;
  sunnySide?: SunnySide;
  streetName?: string | null;
  coords: [number, number][];
}

export interface RouteLoop {
  id: string;
  mode: RouteMode;
  rank: number;
  title: string;
  badge?: string;
  distanceMeters: number;
  durationMin: number;
  elevationGainM?: number;
  effectivePreference?: 'sun' | 'shade';
  sunPct: number;
  skyCondition: SkyCondition;
  hasDirectSun: boolean;
  pleasantPct: number;
  greenPct?: number;
  waterfrontPct?: number;
  sunOutsideGreenPct?: number;
  shelteredFromWind?: boolean;
  busyPct: number;
  overlapPct: number;
  spots: RouteSpot[];
  stop: RouteStop | null;
  segments: RouteSegment[];
  fullCoords: [number, number][];
  gmapsUrl: string;
  appleMapsUrl?: string;
}

export interface RoutesResponse {
  mode: RouteMode;
  time: string;
  timezone?: string;
  preference?: SunPreference;
  effectivePreference?: 'sun' | 'shade';
  sun: {
    altitudeDeg: number;
    azimuthDeg: number;
    sunDir: [number, number];
    isDay: boolean;
  };
  weather: SolarWeatherState;
  elapsedMs: number;
  start: LatLon;
  destination?: LatLon;
  targetDist: number;
  evaluatedCount: number;
  validCount: number;
  loops: RouteLoop[];
  tileCache?: 'HIT' | 'PARTIAL' | 'MISS';
  error?: string;
}

export interface BuildingsBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

/**
 * Number of metadata values before the flat [x0, y0, x1, y1, ...] local-meter ring coordinates
 * in each `CompactBuilding` entry (generic OSM Simple 3D Buildings LoD1/LoD2 format).
 */
export const BUILDING_HEADER_SIZE = 8;

/**
 * RoofShape enum (OSM S3DB):
 * 0=flat, 1=pyramidal/cone, 2=gabled, 3=hipped, 4=dome/onion, 5=skillion, 6=mansard, 7=round
 */
export type RoofShapeCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * RoofMaterial enum:
 * 0=default, 1=slate, 2=terracotta/tiles, 3=metal/zinc/copper, 4=stone
 */
export type RoofMaterialCode = 0 | 1 | 2 | 3 | 4;

/**
 * Flat building entry:
 * [heightM, minHeightM, roofShape, roofHeightM, roofDirDeg, roofMaterial, roofColorHex, wallColorHex, x0, y0, ...]
 * - roofDirDeg: -1 = auto along principal axis, -2 = auto across principal axis, 0..359 = explicit compass degrees
 */
export type CompactBuilding = number[];

export interface BuildingsOrigin {
  lat: number;
  lon: number;
  metersPerDegLat: number;
  metersPerDegLon: number;
}

export interface BuildingsPack {
  schemaVersion?: number;
  origin: BuildingsOrigin;
  bounds: BuildingsBounds;
  radius?: number;
  count: number;
  buildings: CompactBuilding[];
  tileCache?: 'HIT' | 'PARTIAL' | 'MISS';
}

export type CanopyKind = 'wood' | 'park' | 'open' | 'orchard' | 'hedge' | 'poplar';

export interface CompactCanopy {
  /** Canopy height in meters (typically 11..18 m for woods, 8..13 m for parks, 4..7 m for orchards/hedges) */
  h: number;
  /** 0 = broadleaved, 1 = needleleaved, 2 = mixed */
  lt: 0 | 1 | 2;
  /** Botanical zone typology for realistic spatial layout & silhouette choice */
  kind?: CanopyKind;
  /** Flat [x0, y0, x1, y1, ...] local-meter outer ring relative to tile origin */
  r: number[];
  /** Optional flat [x0, y0, ...] interior clearing/hole/water-mask rings relative to tile origin */
  holes?: number[][];
}

/**
 * Flat packed isolated/row trees relative to tile origin (stride 5):
 * [x0, y0, heightM0, radiusM0, species0, x1, y1, heightM1, radiusM1, species1, ...]
 * species: 0 = broadleaf, 1 = conifer, 2 = columnar (poplar/cypress/birch), 3 = ornamental
 */
export type CompactTrees = number[];

export interface TileElevationGrid {
  /** Grid dimension N (N x N elevation samples covering tile bounds) */
  size: number;
  /** Local metric extent relative to tile origin: [minX, minY, maxX, maxY] */
  bounds: [number, number, number, number];
  /** Row-major elevation in meters (north/maxY row 0 -> south/minY row size-1) */
  elevM: number[];
  /** Reference base elevation (meters ASL) for this tile */
  baseElevM: number;
  /** True when the surrounding z=14 DEM tile has meaningful relief (> 3 m range) */
  hasRelief: boolean;
}

export interface BuildingsTilePack {
  schemaVersion: 2;
  tileKey: string;
  z: number;
  x: number;
  y: number;
  origin: BuildingsOrigin;
  count: number;
  buildings: CompactBuilding[];
  /** Courtyards: [index in `buildings`, x0, y0, x1, y1, ...], one entry per inner ring */
  buildingHoles?: number[][];
  canopies?: CompactCanopy[];
  trees?: CompactTrees;
  elevation?: TileElevationGrid;
  /** Trees are provisional: the real ones are being surveyed, ask again in a few seconds */
  treesPending?: boolean;
  tileCache?: 'HIT' | 'PARTIAL' | 'MISS';
}

export type GeocodePlaceKind = 'city' | 'street' | 'address' | 'poi';

export interface GeocodeResult {
  label: string;
  title?: string;
  subtitle?: string;
  kind?: GeocodePlaceKind;
  lon: number;
  lat: number;
  city?: string;
  country?: string;
  distanceMeters?: number;
}
