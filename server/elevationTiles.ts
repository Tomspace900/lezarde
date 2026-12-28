import { inflateSync } from 'node:zlib';
import type { CityBbox, DatasetMeta, TileElevationGrid } from '../shared/types.js';
import { loadOrBuildCachedTile } from './tileCache.js';
import {
  clampLat,
  getTilesForBbox,
  makeTileCoord,
  METERS_PER_DEG_LAT,
  metersPerDegLonAt,
  TILE_ZOOM,
  type TileCoord,
} from './tiles.js';

const DEM_TILE_VERSION = 'dem-v1';
const GRID_SIZE = 128;
const TTL_DEM_SECONDS = 30 * 24 * 3600;
const TTL_FALLBACK_SECONDS = 60;

interface CachedElevationTile {
  gridSize: number;
  /** Int16 decimeters stored as base64 (little-endian) */
  b64: string;
  minM: number;
  maxM: number;
  /** Upstream DEM failed: flat 0 m placeholder, never to be shown as real ground */
  degraded?: boolean;
}

interface DecodedDemTile {
  gridSize: number;
  /** Elevation in meters, row-major (y * gridSize + x) */
  elevM: Float32Array;
  minM: number;
  maxM: number;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-TypeScript 8-bit non-interlaced PNG decoder for AWS Mapzen Terrarium RGB tiles.
 */
export function decodePngRgb(buf: Buffer): { width: number; height: number; channels: number; data: Uint8Array } {
  const sig = buf.subarray(0, 8);
  if (
    sig.length < 8 ||
    sig[0] !== 0x89 ||
    sig[1] !== 0x50 ||
    sig[2] !== 0x4e ||
    sig[3] !== 0x47 ||
    sig[4] !== 0x0d ||
    sig[5] !== 0x0a ||
    sig[6] !== 0x1a ||
    sig[7] !== 0x0a
  ) {
    throw new Error('Invalid PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;

    if (type === 'IHDR' && len >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported PNG IHDR (${width}x${height} depth=${bitDepth} interlace=${interlace})`);
  }

  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 0 ? 1 : 0;
  if (channels === 0) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }

  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const expected = height * (stride + 1);
  if (raw.length < expected) {
    throw new Error(`Truncated PNG scanlines (${raw.length} < ${expected})`);
  }

  const out = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    const rowIn = y * (stride + 1);
    const filter = raw[rowIn];
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;

    for (let i = 0; i < stride; i++) {
      const xByte = raw[rowIn + 1 + i];
      const a = i >= channels ? out[rowOut + i - channels] : 0;
      const b = y > 0 ? out[prevOut + i] : 0;
      const c = y > 0 && i >= channels ? out[prevOut + i - channels] : 0;

      let recon: number;
      switch (filter) {
        case 0:
          recon = xByte;
          break;
        case 1:
          recon = (xByte + a) & 0xff;
          break;
        case 2:
          recon = (xByte + b) & 0xff;
          break;
        case 3:
          recon = (xByte + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          recon = (xByte + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG filter=${filter}`);
      }
      out[rowOut + i] = recon;
    }
  }

  return { width, height, channels, data: out };
}

function encodeFlatDemTile(): CachedElevationTile {
  const buf = Buffer.alloc(GRID_SIZE * GRID_SIZE * 2);
  return {
    gridSize: GRID_SIZE,
    b64: buf.toString('base64'),
    minM: 0,
    maxM: 0,
  };
}

async function fetchTerrariumTile(tile: TileCoord): Promise<{ data: CachedElevationTile; ttlSeconds: number }> {
  const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${tile.z}/${tile.x}/${tile.y}.png`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (res.status === 404 || res.status === 204) {
      return { data: encodeFlatDemTile(), ttlSeconds: TTL_DEM_SECONDS };
    }
    if (!res.ok) {
      throw new Error(`Terrarium HTTP ${res.status}`);
    }
    const pngBuf = Buffer.from(await res.arrayBuffer());
    const { width, height, channels, data } = decodePngRgb(pngBuf);
    if (width < GRID_SIZE || height < GRID_SIZE || channels < 3) {
      throw new Error(`Unexpected DEM dimensions ${width}x${height}x${channels}`);
    }

    const boxW = Math.max(1, Math.floor(width / GRID_SIZE));
    const boxH = Math.max(1, Math.floor(height / GRID_SIZE));
    const dm = new Int16Array(GRID_SIZE * GRID_SIZE);
    let minM = Infinity;
    let maxM = -Infinity;

    for (let gy = 0; gy < GRID_SIZE; gy++) {
      const sy0 = Math.min(height - 1, gy * boxH);
      for (let gx = 0; gx < GRID_SIZE; gx++) {
        const sx0 = Math.min(width - 1, gx * boxW);
        let sum = 0;
        let cnt = 0;
        for (let dy = 0; dy < boxH && sy0 + dy < height; dy++) {
          for (let dx = 0; dx < boxW && sx0 + dx < width; dx++) {
            const p = ((sy0 + dy) * width + (sx0 + dx)) * channels;
            const r = data[p];
            const g = data[p + 1];
            const b = data[p + 2];
            sum += r * 256 + g + b / 256 - 32768;
            cnt++;
          }
        }
        const elev = cnt > 0 ? sum / cnt : 0;
        const clampedDm = Math.max(-32768, Math.min(32767, Math.round(elev * 10)));
        const elevM = clampedDm / 10;
        dm[gy * GRID_SIZE + gx] = clampedDm;
        if (elevM < minM) minM = elevM;
        if (elevM > maxM) maxM = elevM;
      }
    }

    const leBuf = Buffer.allocUnsafe(dm.length * 2);
    for (let i = 0; i < dm.length; i++) {
      leBuf.writeInt16LE(dm[i], i * 2);
    }

    return {
      data: {
        gridSize: GRID_SIZE,
        b64: leBuf.toString('base64'),
        minM: Number.isFinite(minM) ? Math.round(minM * 10) / 10 : 0,
        maxM: Number.isFinite(maxM) ? Math.round(maxM * 10) / 10 : 0,
      },
      ttlSeconds: TTL_DEM_SECONDS,
    };
  } catch (err) {
    console.warn(`[ElevationTile] ${tile.key} fallback to 0m:`, err instanceof Error ? err.message : err);
    return {
      data: { ...encodeFlatDemTile(), degraded: true },
      ttlSeconds: TTL_FALLBACK_SECONDS,
    };
  }
}

const decodedDemCache = new Map<string, DecodedDemTile>();
const DECODED_DEM_CACHE_MAX = 64;

function decodeCachedDem(cached: CachedElevationTile, cacheKey?: string): DecodedDemTile {
  if (cacheKey) {
    const hit = decodedDemCache.get(cacheKey);
    if (hit) {
      decodedDemCache.delete(cacheKey);
      decodedDemCache.set(cacheKey, hit);
      return hit;
    }
  }
  const gs = cached.gridSize || GRID_SIZE;
  const raw = Buffer.from(cached.b64, 'base64');
  const count = gs * gs;
  const elevM = new Float32Array(count);
  for (let i = 0; i < count && i * 2 + 1 < raw.length; i++) {
    elevM[i] = raw.readInt16LE(i * 2) / 10;
  }
  const decoded: DecodedDemTile = {
    gridSize: gs,
    elevM,
    minM: cached.minM,
    maxM: cached.maxM,
  };
  if (cacheKey) {
    if (decodedDemCache.size >= DECODED_DEM_CACHE_MAX) {
      const oldest = decodedDemCache.keys().next().value;
      if (oldest !== undefined) decodedDemCache.delete(oldest);
    }
    decodedDemCache.set(cacheKey, decoded);
  }
  return decoded;
}

export class ElevationGrid {
  private readonly tiles = new Map<string, DecodedDemTile>();
  private readonly meta: DatasetMeta;
  private readonly z: number;
  private readonly reliefRangeM: number;

  constructor(tiles: Map<string, DecodedDemTile>, meta: DatasetMeta, z = TILE_ZOOM) {
    this.tiles = tiles;
    this.meta = meta;
    this.z = z;
    let minM = Infinity;
    let maxM = -Infinity;
    for (const t of tiles.values()) {
      if (t.minM < minM) minM = t.minM;
      if (t.maxM > maxM) maxM = t.maxM;
    }
    this.reliefRangeM = Number.isFinite(minM) && Number.isFinite(maxM) ? Math.max(0, maxM - minM) : 0;
  }

  hasRelief(): boolean {
    return this.reliefRangeM > 3.0;
  }

  sampleXY(x: number, y: number): number {
    const lon = this.meta.center.lon + x / this.meta.metersPerDegLon;
    const lat = this.meta.center.lat + y / this.meta.metersPerDegLat;
    return this.sampleLatLon(lat, lon);
  }

  sampleLatLon(lat: number, lon: number): number {
    const n = 2 ** this.z;
    const clampedLat = clampLat(lat);
    const latRad = (clampedLat * Math.PI) / 180;
    const fx = Math.max(0, Math.min(n - 1e-6, ((lon + 180) / 360) * n));
    const fy = Math.max(
      0,
      Math.min(n - 1e-6, ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)
    );

    const tx = Math.floor(fx);
    const ty = Math.floor(fy);
    const tile = this.tiles.get(`${this.z}_${tx}_${ty}`);
    if (!tile) return 0;

    const gs = tile.gridSize;
    const gx = Math.max(0, Math.min(gs - 1, (fx - tx) * gs - 0.5));
    const gy = Math.max(0, Math.min(gs - 1, (fy - ty) * gs - 0.5));

    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const x1 = Math.min(gs - 1, x0 + 1);
    const y1 = Math.min(gs - 1, y0 + 1);
    const wx = gx - x0;
    const wy = gy - y0;

    const d = tile.elevM;
    const e00 = d[y0 * gs + x0];
    const e10 = d[y0 * gs + x1];
    const e01 = d[y1 * gs + x0];
    const e11 = d[y1 * gs + x1];

    const top = e00 + (e10 - e00) * wx;
    const bot = e01 + (e11 - e01) * wx;
    return top + (bot - top) * wy;
  }
}

export async function loadElevationForBbox(
  originLat: number,
  originLon: number,
  bbox: CityBbox,
  maxTiles = 4,
  meta?: DatasetMeta,
  explicitTiles?: TileCoord[]
): Promise<{ grid: ElevationGrid; cacheStatus: 'HIT' | 'PARTIAL' | 'MISS' }> {
  const tiles = explicitTiles ?? getTilesForBbox(bbox, originLat, originLon, maxTiles, TILE_ZOOM);
  const loaded = await Promise.all(
    tiles.map((t) => {
      const key = `${DEM_TILE_VERSION}/${t.key}`;
      return loadOrBuildCachedTile(key, () => fetchTerrariumTile(t)).then((res) => ({
        tileKey: t.key,
        decoded: decodeCachedDem(res.value),
        hit: res.hit,
        degraded: res.value.degraded === true,
      }));
    })
  );

  // Mixing real elevations with a 0 m placeholder would fake a cliff: fall back to a flat area
  const anyDegraded = loaded.some((item) => item.degraded);
  const map = new Map<string, DecodedDemTile>();
  let hits = 0;
  for (const item of loaded) {
    if (!anyDegraded) map.set(item.tileKey, item.decoded);
    if (item.hit) hits++;
  }
  const cacheStatus: 'HIT' | 'PARTIAL' | 'MISS' =
    hits === loaded.length ? 'HIT' : hits === 0 ? 'MISS' : 'PARTIAL';

  const gridMeta: DatasetMeta = meta ?? {
    center: { lat: originLat, lon: originLon },
    bbox,
    metersPerDegLat: 111132.92,
    metersPerDegLon: 111319.49 * Math.max(0.05, Math.cos((originLat * Math.PI) / 180)),
    fetchedAt: new Date().toISOString(),
  };

  return {
    grid: new ElevationGrid(map, gridMeta, TILE_ZOOM),
    cacheStatus,
  };
}

/**
 * Samples a compact N×N elevation grid for a single z=15 tile by reading its cached
 * parent z=14 Terrarium DEM tile (zero duplicate DEM fetches across the 4 child tiles).
 */
export async function loadTileElevationGrid(
  tile: TileCoord,
  gridSize = 33
): Promise<TileElevationGrid | undefined> {
  const z14x = tile.z === 15 ? tile.x >> 1 : tile.x;
  const z14y = tile.z === 15 ? tile.y >> 1 : tile.y;
  const parentTile = makeTileCoord(z14x, z14y, TILE_ZOOM);
  const key = `${DEM_TILE_VERSION}/${parentTile.key}`;

  try {
    const res = await loadOrBuildCachedTile(key, () => fetchTerrariumTile(parentTile));
    // No grid (rather than a fake 0 m one) lets the tile be flagged partial and retried
    if (res.value.degraded) return undefined;
    const dem = decodeCachedDem(res.value, key);
    const parentHasRelief = dem.maxM - dem.minM > 3.0;

    const mPerLon = metersPerDegLonAt(tile.centerLat);
    const minX = Math.round(((tile.bbox.west - tile.centerLon) * mPerLon) * 10) / 10;
    const maxX = Math.round(((tile.bbox.east - tile.centerLon) * mPerLon) * 10) / 10;
    const minY = Math.round(((tile.bbox.south - tile.centerLat) * METERS_PER_DEG_LAT) * 10) / 10;
    const maxY = Math.round(((tile.bbox.north - tile.centerLat) * METERS_PER_DEG_LAT) * 10) / 10;

    // Quadrant offset inside the parent z=14 tile (each z=15 tile is half of a z=14 tile)
    const subX = tile.z === 15 ? (tile.x & 1) * 0.5 : 0;
    const subY = tile.z === 15 ? (tile.y & 1) * 0.5 : 0;
    const subSpan = tile.z === 15 ? 0.5 : 1.0;

    const gs = dem.gridSize;
    const d = dem.elevM;
    const elevM: number[] = new Array(gridSize * gridSize);
    let sumElev = 0;

    for (let ry = 0; ry < gridSize; ry++) {
      const fy = subY + (ry / (gridSize - 1)) * subSpan;
      const gy = Math.max(0, Math.min(gs - 1, fy * gs - 0.5));
      const y0 = Math.floor(gy);
      const y1 = Math.min(gs - 1, y0 + 1);
      const wy = gy - y0;

      for (let rx = 0; rx < gridSize; rx++) {
        const fx = subX + (rx / (gridSize - 1)) * subSpan;
        const gx = Math.max(0, Math.min(gs - 1, fx * gs - 0.5));
        const x0 = Math.floor(gx);
        const x1 = Math.min(gs - 1, x0 + 1);
        const wx = gx - x0;

        const e00 = d[y0 * gs + x0];
        const e10 = d[y0 * gs + x1];
        const e01 = d[y1 * gs + x0];
        const e11 = d[y1 * gs + x1];
        const top = e00 + (e10 - e00) * wx;
        const bot = e01 + (e11 - e01) * wx;
        const val = Math.round((top + (bot - top) * wy) * 10) / 10;
        elevM[ry * gridSize + rx] = val;
        sumElev += val;
      }
    }

    const baseElevM = Math.round((sumElev / elevM.length) * 10) / 10;
    return {
      size: gridSize,
      bounds: [minX, minY, maxX, maxY],
      elevM,
      baseElevM,
      hasRelief: parentHasRelief,
    };
  } catch (err) {
    console.warn(`[ElevationTile] z=15 grid failed for ${tile.key}:`, err instanceof Error ? err.message : err);
    return undefined;
  }
}
