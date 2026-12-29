/**
 * Adaptive 3D quality tier system (`2D` / `3D` / `3D+`) with persisted user override
 * and smart first-visit GPU/device auto-detection:
 *  - Desktop (Mac/Windows/Linux) & Flagship Mobile (iPhone, Pixel 10/11, Snapdragon 8xx) -> '3d-plus'
 *  - Mid-range Android GPUs (Adreno 5xx/61x-64x, Mali-G5x/G6x/G76-78) -> '3d' (locked 60fps)
 *  - Software renderers / <=2 GB RAM -> '2d'
 */

export type MapQualityTier = '2d' | '3d' | '3d-plus';

export interface QualityPreset {
  tier: MapQualityTier;
  label: string;
  shortLabel: string;
  description: string;
  enable3D: boolean;
  enableTerrain3D: boolean;
  enableEdges: boolean;
  bldgReceiveShadow: boolean;
  treeReceiveShadow: boolean;
  lowPolyTrees: boolean;
  maxPixelRatio: number;
  maxPixelRatioMobile: number;
  shadowMapSizeDesktop: number;
  shadowMapSizeMobile: number;
  shadowCacheDesktop: number;
  shadowCacheMobile: number;
  /** Side of the baked sky-view map, 0 = off */
  skyMapSizeDesktop: number;
  skyMapSizeMobile: number;
  streamRadiusDesktop: number;
  streamRadiusMobile: number;
  maxTilesDesktop: number;
  maxTilesMobile: number;
  poolSizeDesktop: number;
  poolSizeMobile: number;
  maxPitch: number;
  defaultPitch: number;
}

export const QUALITY_STORAGE_KEY = 'lezarde:mapQuality:v1';

export const QUALITY_PRESETS: Record<MapQualityTier, QualityPreset> = {
  '2d': {
    tier: '2d',
    label: '2D',
    shortLabel: '2D',
    description: 'Rapide · carte plate',
    enable3D: false,
    enableTerrain3D: false,
    enableEdges: false,
    bldgReceiveShadow: false,
    treeReceiveShadow: false,
    lowPolyTrees: true,
    maxPixelRatio: 2.0,
    maxPixelRatioMobile: 2.0,
    shadowMapSizeDesktop: 1024,
    shadowMapSizeMobile: 1024,
    shadowCacheDesktop: 2,
    shadowCacheMobile: 2,
    skyMapSizeDesktop: 0,
    skyMapSizeMobile: 0,
    streamRadiusDesktop: 0,
    streamRadiusMobile: 0,
    maxTilesDesktop: 0,
    maxTilesMobile: 0,
    poolSizeDesktop: 0,
    poolSizeMobile: 0,
    maxPitch: 0,
    defaultPitch: 0,
  },
  '3d': {
    tier: '3d',
    label: '3D',
    shortLabel: '3D',
    description: 'Équilibré · fluide sur mobile',
    enable3D: true,
    enableTerrain3D: false,
    enableEdges: false,
    bldgReceiveShadow: false,
    treeReceiveShadow: false,
    lowPolyTrees: true,
    maxPixelRatio: 1.5,
    maxPixelRatioMobile: 1.5,
    shadowMapSizeDesktop: 2048,
    shadowMapSizeMobile: 1024,
    shadowCacheDesktop: 2,
    shadowCacheMobile: 2,
    skyMapSizeDesktop: 512,
    skyMapSizeMobile: 384,
    streamRadiusDesktop: 2100,
    streamRadiusMobile: 1550,
    maxTilesDesktop: 32,
    maxTilesMobile: 18,
    poolSizeDesktop: 48,
    poolSizeMobile: 28,
    maxPitch: 60,
    defaultPitch: 46,
  },
  '3d-plus': {
    tier: '3d-plus',
    label: '3D+',
    shortLabel: '3D+',
    description: 'Détail max · relief & ombres HD',
    enable3D: true,
    enableTerrain3D: true,
    enableEdges: true,
    bldgReceiveShadow: true,
    treeReceiveShadow: true,
    lowPolyTrees: false,
    maxPixelRatio: 2.0,
    maxPixelRatioMobile: 1.5,
    shadowMapSizeDesktop: 2048,
    shadowMapSizeMobile: 2048,
    shadowCacheDesktop: 3,
    shadowCacheMobile: 2,
    skyMapSizeDesktop: 1024,
    skyMapSizeMobile: 640,
    streamRadiusDesktop: 2800,
    streamRadiusMobile: 2150,
    maxTilesDesktop: 56,
    maxTilesMobile: 34,
    poolSizeDesktop: 84,
    poolSizeMobile: 48,
    maxPitch: 60,
    defaultPitch: 46,
  },
};

export function isValidQualityTier(v: unknown): v is MapQualityTier {
  return v === '2d' || v === '3d' || v === '3d-plus';
}

function probeGpuRendererString(): string {
  if (typeof document === 'undefined') return '';
  try {
    const canvas = document.createElement('canvas');
    const gl =
      (canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) as WebGLRenderingContext | null) ||
      (canvas.getContext('webgl') as WebGLRenderingContext | null);
    if (!gl) return '';
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '') : String(gl.getParameter(gl.RENDERER) ?? '');
    const lose = gl.getExtension('WEBGL_lose_context');
    lose?.loseContext();
    return renderer;
  } catch {
    return '';
  }
}

export function detectRecommendedQualityTier(): MapQualityTier {
  if (typeof window === 'undefined') return '3d-plus';

  const isCoarse = window.matchMedia('(pointer: coarse)').matches;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 0;
  const cores = navigator.hardwareConcurrency || 4;
  const renderer = probeGpuRendererString();

  // Software / ultra-low-end GPUs -> fast 2D mode
  if (
    /SwiftShader|llvmpipe|Software Rasterizer|Mali-400|Adreno.* [34]\d\d/i.test(renderer) ||
    (mem > 0 && mem <= 2)
  ) {
    return '2d';
  }

  // Desktop (Mac / Windows / Linux) always gets full 3D+ fidelity
  if (!isCoarse) {
    return '3d-plus';
  }

  // Flagship mobile GPUs -> full 3D+
  if (
    /Apple GPU/i.test(renderer) ||
    /Adreno.*(?:[89]\d\d|7[3-9]\d|6[5-9]\d)/i.test(renderer) ||
    /Immortalis|Mali-G7[12]\d|PowerVR (?:C-Series|DXT)|Xclipse 9[4-9]\d/i.test(renderer)
  ) {
    return '3d-plus';
  }

  // Mid-range mobile GPUs (Redmi Note / Adreno 619 / Adreno 710-725 / Mali-G5x-G6x-G78) -> balanced 3D
  if (
    /Adreno.*(?:5\d\d|6[0-4]\d|7[0-2]\d)/i.test(renderer) ||
    /Mali-G[56]\d|Mali-G7[0-8]\b|PowerVR G[EM]/i.test(renderer)
  ) {
    return '3d';
  }

  // Masked-renderer fallback (Firefox Android / privacy browsers)
  if (mem >= 8 && cores >= 8) return '3d-plus';
  return '3d';
}

export function loadInitialQualityTier(): MapQualityTier {
  if (typeof window === 'undefined') return '3d-plus';
  try {
    const stored = window.localStorage.getItem(QUALITY_STORAGE_KEY);
    if (isValidQualityTier(stored)) return stored;
  } catch {
    // ignore storage errors
  }
  return detectRecommendedQualityTier();
}

export function saveQualityTier(tier: MapQualityTier): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(QUALITY_STORAGE_KEY, tier);
  } catch {
    // ignore storage errors
  }
}
