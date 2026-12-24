export const BUILDING_TILE_ZOOM = 15;
/** Zoom at which 3D buildings begin fading in AND z=15 tile streaming activates (no dead zone). */
export const ZOOM_3D_MIN = 13.0;
/** Zoom at which 3D buildings reach full opacity (and 2D basemap buildings reach 0). */
export const ZOOM_3D_FULL = 13.8;
const METERS_PER_DEG_LAT = 111132.92;

export interface ClientTileCoord {
  key: string;
  z: number;
  x: number;
  y: number;
  distMeters: number;
}

function clampLat(lat: number): number {
  return Math.max(-85.05112878, Math.min(85.05112878, lat));
}

function metersPerDegLonAt(lat: number): number {
  return 111319.49 * Math.max(0.05, Math.cos((lat * Math.PI) / 180));
}

function lonLatToTile(lon: number, lat: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const latRad = (clampLat(lat) * Math.PI) / 180;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((lon + 180) / 360) * n)));
  const y = Math.max(
    0,
    Math.min(
      n - 1,
      Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)
    )
  );
  return { x, y };
}

function tileBbox(x: number, y: number, z: number) {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
  return { south, north, west, east };
}

/**
 * Returns the z=15 building tiles intersecting a circle of `radiusMeters` around `(lat, lon)`,
 * sorted closest-first so inner neighborhood tiles stream onto the GPU before outer edge tiles.
 */
export function getCircularBuildingTiles(
  lat: number,
  lon: number,
  radiusMeters: number,
  z = BUILDING_TILE_ZOOM
): ClientTileCoord[] {
  const mPerLon = metersPerDegLonAt(lat);
  const dLat = radiusMeters / METERS_PER_DEG_LAT;
  const dLon = radiusMeters / mPerLon;

  const nw = lonLatToTile(Math.max(-180, lon - dLon), clampLat(lat + dLat), z);
  const se = lonLatToTile(Math.min(180, lon + dLon), clampLat(lat - dLat), z);

  const minX = Math.min(nw.x, se.x);
  const maxX = Math.max(nw.x, se.x);
  const minY = Math.min(nw.y, se.y);
  const maxY = Math.max(nw.y, se.y);

  const tiles: ClientTileCoord[] = [];
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      const b = tileBbox(x, y, z);
      // Closest point on tile rect to circle center
      const clampedLon = Math.max(b.west, Math.min(lon, b.east));
      const clampedLat = Math.max(b.south, Math.min(lat, b.north));
      const edgeDist = Math.hypot(
        (clampedLon - lon) * mPerLon,
        (clampedLat - lat) * METERS_PER_DEG_LAT
      );
      if (edgeDist > radiusMeters + 45) continue;

      const cLat = (b.south + b.north) * 0.5;
      const cLon = (b.west + b.east) * 0.5;
      const centerDist = Math.hypot((cLon - lon) * mPerLon, (cLat - lat) * METERS_PER_DEG_LAT);

      tiles.push({
        key: `${z}_${x}_${y}`,
        z,
        x,
        y,
        distMeters: centerDist,
      });
    }
  }

  tiles.sort((a, b) => a.distMeters - b.distMeters);
  return tiles;
}

/**
 * Returns up to `maxTiles` z=15 tiles intersecting a circle of `radiusMeters` around
 * `(lookAheadLat, lookAheadLon)`, sorted center-outward from `(centerLat, centerLon)`
 * while clustering sibling z=15 tiles by their z=14 parent so server-side Overpass/DEM
 * parent caches coalesce instead of bursting 4x separate upstream queries.
 */
export function getViewportBuildingTiles(
  centerLat: number,
  centerLon: number,
  lookAheadLat: number,
  lookAheadLon: number,
  radiusMeters: number,
  maxTiles: number,
  z = BUILDING_TILE_ZOOM
): ClientTileCoord[] {
  const mPerLon = metersPerDegLonAt(lookAheadLat);
  const dLat = radiusMeters / METERS_PER_DEG_LAT;
  const dLon = radiusMeters / mPerLon;

  const nw = lonLatToTile(Math.max(-180, lookAheadLon - dLon), clampLat(lookAheadLat + dLat), z);
  const se = lonLatToTile(Math.min(180, lookAheadLon + dLon), clampLat(lookAheadLat - dLat), z);

  const minX = Math.min(nw.x, se.x);
  const maxX = Math.max(nw.x, se.x);
  const minY = Math.min(nw.y, se.y);
  const maxY = Math.max(nw.y, se.y);

  const cMPerLon = metersPerDegLonAt(centerLat);
  const candidates: ClientTileCoord[] = [];

  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      const b = tileBbox(x, y, z);
      const clampedLon = Math.max(b.west, Math.min(lookAheadLon, b.east));
      const clampedLat = Math.max(b.south, Math.min(lookAheadLat, b.north));
      const edgeDist = Math.hypot(
        (clampedLon - lookAheadLon) * mPerLon,
        (clampedLat - lookAheadLat) * METERS_PER_DEG_LAT
      );
      if (edgeDist > radiusMeters + 45) continue;

      const cLat = (b.south + b.north) * 0.5;
      const cLon = (b.west + b.east) * 0.5;
      const centerDist = Math.hypot(
        (cLon - centerLon) * cMPerLon,
        (cLat - centerLat) * METERS_PER_DEG_LAT
      );

      candidates.push({
        key: `${z}_${x}_${y}`,
        z,
        x,
        y,
        distMeters: centerDist,
      });
    }
  }

  candidates.sort((a, b) => a.distMeters - b.distMeters);
  const capped = candidates.length > maxTiles ? candidates.slice(0, maxTiles) : candidates;

  // Group siblings by z=14 parent ordered by each parent's closest tile so waves coalesce
  const parentBestDist = new Map<string, number>();
  for (const t of capped) {
    const pKey = `${t.x >> 1}_${t.y >> 1}`;
    const prev = parentBestDist.get(pKey);
    if (prev === undefined || t.distMeters < prev) {
      parentBestDist.set(pKey, t.distMeters);
    }
  }

  capped.sort((a, b) => {
    const pKeyA = `${a.x >> 1}_${a.y >> 1}`;
    const pKeyB = `${b.x >> 1}_${b.y >> 1}`;
    if (pKeyA !== pKeyB) {
      const pA = parentBestDist.get(pKeyA) ?? a.distMeters;
      const pB = parentBestDist.get(pKeyB) ?? b.distMeters;
      if (pA !== pB) return pA - pB;
      return pKeyA < pKeyB ? -1 : 1;
    }
    return a.distMeters - b.distMeters;
  });

  return capped;
}
