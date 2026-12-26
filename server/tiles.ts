import type { CityBbox, DatasetMeta } from '../shared/types.js';

export const TILE_ZOOM = 14;
export const METERS_PER_DEG_LAT = 111132.92;

export interface TileCoord {
  z: number;
  x: number;
  y: number;
  key: string;
  bbox: CityBbox;
  centerLat: number;
  centerLon: number;
}

export function metersPerDegLonAt(lat: number): number {
  return 111319.49 * Math.max(0.05, Math.cos((lat * Math.PI) / 180));
}

export function createLocalMeta(centerLat: number, centerLon: number, bbox: CityBbox): DatasetMeta {
  return {
    center: { lat: centerLat, lon: centerLon },
    bbox,
    metersPerDegLat: METERS_PER_DEG_LAT,
    metersPerDegLon: metersPerDegLonAt(centerLat),
    fetchedAt: new Date().toISOString(),
  };
}

export function clampLat(lat: number): number {
  return Math.max(-85.05112878, Math.min(85.05112878, lat));
}

export function lonLatToTile(lon: number, lat: number, z = TILE_ZOOM): { z: number; x: number; y: number } {
  const n = 2 ** z;
  const clampedLat = clampLat(lat);
  const latRad = (clampedLat * Math.PI) / 180;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((lon + 180) / 360) * n)));
  const y = Math.max(
    0,
    Math.min(
      n - 1,
      Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)
    )
  );
  return { z, x, y };
}

export function tileToBbox(x: number, y: number, z = TILE_ZOOM): CityBbox {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
  return { south, north, west, east };
}

export function makeTileCoord(x: number, y: number, z = TILE_ZOOM): TileCoord {
  const bbox = tileToBbox(x, y, z);
  return {
    z,
    x,
    y,
    key: `${z}_${x}_${y}`,
    bbox,
    centerLat: (bbox.south + bbox.north) * 0.5,
    centerLon: (bbox.west + bbox.east) * 0.5,
  };
}

export function bboxAroundPoint(lat: number, lon: number, radiusMeters: number): CityBbox {
  const dLat = radiusMeters / METERS_PER_DEG_LAT;
  const dLon = radiusMeters / metersPerDegLonAt(lat);
  return {
    south: clampLat(lat - dLat),
    north: clampLat(lat + dLat),
    west: Math.max(-180, lon - dLon),
    east: Math.min(180, lon + dLon),
  };
}

export function bboxAroundTwoPoints(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  padMeters: number
): CityBbox {
  const midLat = (lat1 + lat2) * 0.5;
  const dLat = padMeters / METERS_PER_DEG_LAT;
  const dLon = padMeters / metersPerDegLonAt(midLat);
  return {
    south: clampLat(Math.min(lat1, lat2) - dLat),
    north: clampLat(Math.max(lat1, lat2) + dLat),
    west: Math.max(-180, Math.min(lon1, lon2) - dLon),
    east: Math.min(180, Math.max(lon1, lon2) + dLon),
  };
}

export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const midLat = (lat1 + lat2) * 0.5;
  const dx = (lon2 - lon1) * metersPerDegLonAt(midLat);
  const dy = (lat2 - lat1) * METERS_PER_DEG_LAT;
  return Math.hypot(dx, dy);
}

/**
 * Returns the unique slippy tiles intersecting `bbox`, sorted closest to `centerLat, centerLon`
 * and bounded to `maxTiles` to protect memory and upstream latency.
 */
export function getTilesForBbox(
  bbox: CityBbox,
  centerLat: number,
  centerLon: number,
  maxTiles = 4,
  z = TILE_ZOOM
): TileCoord[] {
  const nwLon = bbox.east > bbox.west ? Math.min(bbox.east, bbox.west + 1e-9) : bbox.west;
  const nwLat = bbox.north > bbox.south ? Math.max(bbox.south, bbox.north - 1e-9) : bbox.north;
  const nw = lonLatToTile(nwLon, nwLat, z);
  const seLon = bbox.east > bbox.west ? Math.max(bbox.west, bbox.east - 1e-9) : bbox.east;
  const seLat = bbox.north > bbox.south ? Math.min(bbox.north, bbox.south + 1e-9) : bbox.south;
  const se = lonLatToTile(seLon, seLat, z);

  const minX = Math.min(nw.x, se.x);
  const maxX = Math.max(nw.x, se.x);
  const minY = Math.min(nw.y, se.y);
  const maxY = Math.max(nw.y, se.y);

  const tiles: TileCoord[] = [];
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      tiles.push(makeTileCoord(x, y, z));
    }
  }

  if (tiles.length <= maxTiles) {
    return tiles;
  }

  tiles.sort(
    (a, b) =>
      distanceMeters(centerLat, centerLon, a.centerLat, a.centerLon) -
      distanceMeters(centerLat, centerLon, b.centerLat, b.centerLon)
  );
  return tiles.slice(0, maxTiles);
}

/**
 * Checks whether a point falls within IGN BD TOPO WFS coverage
 * (Metropolitan France + Corsica + French overseas departments).
 * Border tiles outside actual French territory gracefully return 0 IGN features
 * and fall back to OpenFreeMap automatically.
 */
export function isInFranceCoverage(lat: number, lon: number): boolean {
  // Metropolitan France + Corsica
  if (lat >= 41.3 && lat <= 51.15 && lon >= -5.2 && lon <= 9.65) return true;
  // Guadeloupe & Martinique
  if (lat >= 14.3 && lat <= 16.6 && lon >= -61.9 && lon <= -60.7) return true;
  // La Réunion
  if (lat >= -21.45 && lat <= -20.8 && lon >= 55.15 && lon <= 55.9) return true;
  // Guyane
  if (lat >= 2.0 && lat <= 5.85 && lon >= -54.7 && lon <= -51.5) return true;
  // Mayotte
  if (lat >= -13.05 && lat <= -12.6 && lon >= 45.0 && lon <= 45.35) return true;
  return false;
}
