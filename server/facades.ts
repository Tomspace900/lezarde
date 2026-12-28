/**
 * Wall and roof tones of French buildings, from open data only (BD TOPO era, use and material,
 * BD ORTHO roof pixels). Palettes are generic families, never tied to one city.
 */
import type { InfraredRaster } from './ignRasters.js';
import { ndviAt } from './ignRasters.js';

export interface FacadeInput {
  /** Two-character BD TOPO material code, main material first */
  wallMaterial?: string | null;
  /** ISO date of construction */
  builtOn?: string | null;
  usage?: string | null;
  eaveH: number;
  isLight: boolean;
  /** Stable value in [0, 1) */
  seed: number;
}

const FACADE_PALETTES = {
  stone: [0xe9decb, 0xe2d5be, 0xefe7d8, 0xd9c9ad, 0xe6d9c6, 0xdccfb9],
  oldRender: [0xeee3d0, 0xe8d6b8, 0xe4cdb0, 0xf1eadd, 0xe6cbb4, 0xd8cdbb, 0xead9b6],
  interwar: [0xe8dfd0, 0xdccdb5, 0xd6c3a6, 0xe9e2d6, 0xd9bfa5],
  brick: [0xc98f74, 0xbf8268, 0xd2a188, 0xc4957f],
  concrete: [0xdedbd3, 0xd1cdc4, 0xe6e1d6, 0xc6c2b9, 0xd9d2c3],
  modern: [0xf0ebe0, 0xe8dfcf, 0xeee9e2, 0xdfd3c0, 0xe3dcd1],
  recent: [0xf2f0ea, 0xe3e2de, 0xd5d3cf, 0xeae3d6, 0xc3b19c],
  activity: [0xd9dad8, 0xcacccc, 0xe3e1dc, 0xbfc4c7],
  timber: [0xcbb08e, 0xbda07d, 0xd6c0a2],
} as const;

/** BD TOPO codes list two materials ("01" = stone alone, "14" = brick and stone): 0 means undetermined */
export function mainMaterialDigit(code: string | null | undefined): string {
  const digits = String(code ?? '').trim();
  return digits[0] && digits[0] !== '0' ? digits[0] : (digits[1] ?? '0');
}

function facadeFamily(input: FacadeInput): keyof typeof FACADE_PALETTES {
  const usage = String(input.usage ?? '').toLowerCase();
  const material = mainMaterialDigit(input.wallMaterial);
  if (input.isLight || usage.includes('industriel') || usage.includes('agricole')) return 'activity';
  if (material === '4') return 'brick';
  if (material === '6') return 'timber';

  const year = Number(String(input.builtOn ?? '').slice(0, 4));
  if (year >= 1000) {
    if (year < 1915) return material === '1' || input.eaveH > 14 ? 'stone' : 'oldRender';
    if (year < 1948) return 'interwar';
    if (year < 1975) return 'concrete';
    return year < 2003 ? 'modern' : 'recent';
  }
  if (material === '1' || material === '2') return 'stone';
  if (material === '3') return 'concrete';
  if (material === '5') return 'modern';
  if (usage.includes('commercial')) return 'activity';
  return input.eaveH > 22 ? 'concrete' : 'oldRender';
}

export function facadeColor(input: FacadeInput): number {
  const palette = FACADE_PALETTES[facadeFamily(input)];
  return palette[Math.min(palette.length - 1, Math.floor(input.seed * palette.length))];
}

const MIN_ROOF_PIXELS = 6;
const MAX_ROOF_SAMPLES = 160;
const NO_IMAGERY = 510;
const GREEN_ROOF_NDVI = 0.3;
const GREEN_ROOF_COLOR = 0x9dab80;

/**
 * Median tone of the roof pixels inside a footprint. `ring` holds raster pixel coordinates.
 * Infrared imagery has no blue band: it is inferred from red and green, which is enough to tell
 * tiles, slate, zinc and gravel apart.
 */
export function sampleRoofColor(ir: InfraredRaster, ring: readonly [number, number][]): number {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of ring) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const x0 = Math.max(0, Math.ceil(minX));
  const x1 = Math.min(ir.size - 1, Math.floor(maxX));
  const y0 = Math.max(0, Math.ceil(minY));
  const y1 = Math.min(ir.size - 1, Math.floor(maxY));
  const cells = (x1 - x0 + 1) * (y1 - y0 + 1);
  if (x1 < x0 || y1 < y0) return 0;
  const step = Math.max(1, Math.floor(Math.sqrt(cells / MAX_ROOF_SAMPLES)));

  const samples: { r: number; g: number; luma: number }[] = [];
  let green = 0;
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      if (!isInside(x, y, ring)) continue;
      const i = y * ir.size + x;
      const r = ir.data[i * ir.channels + 1];
      const g = ir.data[i * ir.channels + 2];
      if (r + g === NO_IMAGERY) continue;
      if (ndviAt(ir, i) > GREEN_ROOF_NDVI) green++;
      samples.push({ r, g, luma: r + g });
    }
  }
  if (samples.length < MIN_ROOF_PIXELS) return 0;
  if (green > samples.length * 0.6) return GREEN_ROOF_COLOR;

  // Upper-middle of the brightness range: skips shaded slopes and glare from skylights
  samples.sort((a, b) => a.luma - b.luma);
  const band = samples.slice(Math.floor(samples.length * 0.5), Math.ceil(samples.length * 0.8));
  let r = 0;
  let g = 0;
  for (const s of band) {
    r += s.r;
    g += s.g;
  }
  r /= band.length;
  g /= band.length;
  return normalizeRoofTone(r, g);
}

/** Keeps the measured hue, and folds brightness into the range the map palette can show */
function normalizeRoofTone(r: number, g: number): number {
  const warmth = r - g;
  const b = g - warmth * 0.7 + (warmth < 4 ? 6 : 0);
  const luma = 0.3 * r + 0.59 * g + 0.11 * b;
  const target = 112 + (Math.min(230, Math.max(50, luma)) - 50) * 0.55;
  const gain = target / Math.max(1, luma);
  // Aerial haze washes tiles out: give warm roofs their color back
  const saturation = 0.95 + Math.min(0.45, Math.max(0, warmth) * 0.018);
  const channel = (v: number) =>
    Math.round(Math.min(235, Math.max(60, target + (v * gain - target) * saturation)));
  return (channel(r) << 16) | (channel(g) << 8) | channel(b);
}

function isInside(x: number, y: number, ring: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
