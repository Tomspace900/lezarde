/**
 * IGN Géoplateforme rasters for one z=14 tile in France (WMS-R, zero key):
 *  - LiDAR HD height above ground (MNH): real position, height and crown of every tree
 *  - BD ORTHO infrared: tells vegetation from built objects, and gives the real tone of each roof
 */
import { decodePngRgb } from './elevationTiles.js';
import type { TileCoord } from './tiles.js';

/** ~1.6 m per pixel at mid-latitudes: a street tree crown spans 3 to 6 pixels */
export const RASTER_SIZE = 1024;
/** Usual answer: 1 to 3 s, with rare stalls that a second try avoids */
const RASTER_TIMEOUT_MS = 4_000;
const RASTER_ATTEMPTS = 2;
const MEMO_TTL_MS = 60_000;
const MAX_CONCURRENT_RASTERS = 6;
const WEB_MERCATOR_HALF_M = 20037508.342789244;

const HEIGHT_LAYER = 'IGNF_LIDAR-HD_MNH_ELEVATION.ELEVATIONGRIDCOVERAGE.WGS84G';
const INFRARED_LAYER = 'ORTHOIMAGERY.ORTHOPHOTOS.IRC';

export interface InfraredRaster {
  size: number;
  channels: number;
  /** Row 0 = North. Channels: near infrared, red, green */
  data: Uint8Array;
}

export interface HeightRaster {
  size: number;
  /** Meters above ground, row 0 = North */
  heightM: Float32Array;
}

function rasterUrl(tile: TileCoord, layer: string, format: string): string {
  const span = (2 * WEB_MERCATOR_HALF_M) / 2 ** tile.z;
  const west = -WEB_MERCATOR_HALF_M + tile.x * span;
  const north = WEB_MERCATOR_HALF_M - tile.y * span;
  const bbox = [west, north - span, west + span, north].map((v) => v.toFixed(3)).join(',');
  return (
    `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${layer}` +
    `&STYLES=normal&CRS=EPSG:3857&BBOX=${bbox}&WIDTH=${RASTER_SIZE}&HEIGHT=${RASTER_SIZE}` +
    `&FORMAT=${encodeURIComponent(format)}`
  );
}

async function fetchRaster(url: string, contentType: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchRasterOnce(url, contentType);
    } catch (err) {
      if (attempt >= RASTER_ATTEMPTS) throw err;
    }
  }
}

async function fetchRasterOnce(url: string, contentType: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(RASTER_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`IGN WMS HTTP ${res.status}`);
  // The WMS reports errors as XML with HTTP 200
  if (!(res.headers.get('content-type') ?? '').startsWith(contentType)) {
    throw new Error(`IGN WMS unexpected content type ${res.headers.get('content-type')}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/** `null` = upstream failure, `'uncovered'` = LiDAR HD not published here */
async function fetchHeight(tile: TileCoord): Promise<HeightRaster | 'uncovered' | null> {
  try {
    const buf = await fetchRaster(rasterUrl(tile, HEIGHT_LAYER, 'image/x-bil;bits=32'), 'image/x-bil');
    const count = RASTER_SIZE * RASTER_SIZE;
    if (buf.byteLength !== count * 4) throw new Error(`IGN MNH size ${buf.byteLength}`);
    const heightM = new Float32Array(count);
    let nonZero = 0;
    for (let i = 0; i < count; i++) {
      const v = buf.readFloatLE(i * 4);
      if (!Number.isFinite(v) || v < 0 || v > 400) continue;
      heightM[i] = v;
      if (v !== 0) nonZero++;
    }
    return nonZero < count * 0.002 ? 'uncovered' : { size: RASTER_SIZE, heightM };
  } catch (err) {
    console.warn(`[IGN MNH ${tile.key}]`, err instanceof Error ? err.message : err);
    return null;
  }
}

async function fetchInfrared(tile: TileCoord): Promise<InfraredRaster | null> {
  try {
    const png = decodePngRgb(await fetchRaster(rasterUrl(tile, INFRARED_LAYER, 'image/png'), 'image/png'));
    if (png.width !== RASTER_SIZE || png.height !== RASTER_SIZE || png.channels < 3) {
      throw new Error(`IGN IRC ${png.width}x${png.height}x${png.channels}`);
    }
    return { size: RASTER_SIZE, channels: png.channels, data: png.data };
  } catch (err) {
    console.warn(`[IGN IRC ${tile.key}]`, err instanceof Error ? err.message : err);
    return null;
  }
}

let activeRasters = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeRasters >= MAX_CONCURRENT_RASTERS) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    activeRasters++;
  }
  try {
    return await task();
  } finally {
    // Hand the slot over directly, or free it
    const next = waiting.shift();
    if (next) next();
    else activeRasters--;
  }
}

/** Requests for a same z=14 tile share one download. The returned loader never rejects. */
function memoizedLoader<T>(load: (tile: TileCoord) => Promise<T>): (tile: TileCoord) => Promise<T> {
  const memo = new Map<string, Promise<T>>();
  return (tile) => {
    const existing = memo.get(tile.key);
    if (existing) return existing;
    const task = withSlot(() => load(tile));
    memo.set(tile.key, task);
    void task.then(() => {
      // Decoded rasters weigh 3 to 4 MB: only keep them while sibling requests are being built
      setTimeout(() => memo.delete(tile.key), MEMO_TTL_MS).unref?.();
    });
    return task;
  };
}

export const loadHeightRaster = memoizedLoader(fetchHeight);
export const loadInfraredRaster = memoizedLoader(fetchInfrared);

/** Vegetation index in [-1, 1] */
export function ndviAt(ir: InfraredRaster, index: number): number {
  const nir = ir.data[index * ir.channels];
  const red = ir.data[index * ir.channels + 1];
  return nir + red > 0 ? (nir - red) / (nir + red) : 0;
}
