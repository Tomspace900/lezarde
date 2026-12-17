import maplibregl from 'maplibre-gl';
import * as THREE from 'three';
import {
  BUILDING_HEADER_SIZE,
  type BuildingsPack,
  type BuildingsTilePack,
  type LatLon,
  type SkyCondition,
  type SunPosition,
} from '../../shared/types';

export interface SunEnvironmentParams {
  sun: SunPosition;
  skyCondition: SkyCondition;
  sunshineFactor: number;
}

export interface WebGLSunLayer extends maplibregl.CustomLayerInterface {
  id: 'lezarde-webgl-sun';
  type: 'custom';
  renderingMode: '3d';
  setBuildings: (pack: BuildingsPack | null) => void;
  setFocusArea: (center: LatLon, radiusMeters: number) => void;
  upsertTile: (pack: BuildingsTilePack) => void;
  hasTile: (tileKey: string) => boolean;
  setEnvironment: (params: SunEnvironmentParams) => void;
}

type MapLibreRenderArg =
  | ArrayLike<number>
  | { defaultProjectionData?: { mainMatrix?: ArrayLike<number> } };

// Warm "Pierre Blonde" architectural palette (city-agnostic, harmonized with OSM colors)
const STONE_LOW = new THREE.Color(0xf4ede1);
const STONE_MID = new THREE.Color(0xeadfce);
const STONE_HIGH = new THREE.Color(0xddcfba);

// Standard architectural roof material anchors (OSM S3DB roof:material)
const ROOF_DEFAULT_TINT = new THREE.Color(0xe5d8c4); // subtle warm stone/tile neutral for flat LoD1 roofs
const ROOF_SLATE = new THREE.Color(0x637180); // refined European slate (cathedrals, Haussmann, historic roofs)
const ROOF_TERRACOTTA = new THREE.Color(0xc2815d); // muted warm terracotta / roof_tiles
const ROOF_METAL = new THREE.Color(0x8d9aa6); // zinc / lead / metal
const ROOF_STONE = new THREE.Color(0xdfd0b8); // sculpted limestone spires & stone roofs

// Physical sun / sky / atmosphere color anchors
const MIDDAY_SUN_COLOR = new THREE.Color(0xfff5dc);
const GOLDEN_SUN_COLOR = new THREE.Color(0xffac4d);

const DAY_SKY_COLOR = new THREE.Color(0xe9f3ff);
const DAY_GROUND_COLOR = new THREE.Color(0xd5c4ab);
const GOLDEN_SKY_COLOR = new THREE.Color(0xfde4bf);
const GOLDEN_GROUND_COLOR = new THREE.Color(0xb3987c);
const CLOUDY_SKY_COLOR = new THREE.Color(0xd6e4f0);
const CLOUDY_GROUND_COLOR = new THREE.Color(0xc0b4a4);
const OVERCAST_SKY_COLOR = new THREE.Color(0xcbd5e1);
const OVERCAST_GROUND_COLOR = new THREE.Color(0x94a3b8);
const RAIN_SKY_COLOR = new THREE.Color(0x94a3b8);
const RAIN_GROUND_COLOR = new THREE.Color(0x64748b);
const NIGHT_SKY_COLOR = new THREE.Color(0x64748b);
const NIGHT_GROUND_COLOR = new THREE.Color(0x1e293b);

const VEIL_NIGHT_COLOR = new THREE.Color(0x0f172a);
const VEIL_OVERCAST_COLOR = new THREE.Color(0x334155);
const VEIL_RAIN_COLOR = new THREE.Color(0x1e293b);

const SUN_DISTANCE_METERS = 1800;
const SHADOW_MAP_SIZE_DESKTOP = 2048;
const SHADOW_MAP_SIZE_MOBILE = 1024;
const SHADOW_CACHE_MAX_DESKTOP = 12;
const SHADOW_CACHE_MAX_MOBILE = 6;
const SHADOW_THROTTLE_MS = 95;
const MIN_SHADOW_ALT_DEG = 3.5;

interface ShadowCacheEntry {
  target: THREE.RenderTarget;
  matrix: THREE.Matrix4;
}

interface MergedBuildingsResult {
  meshGeometry: THREE.BufferGeometry;
  edgeGeometry: THREE.BufferGeometry;
}

function computeSunCacheKey(sun: SunPosition): string {
  const azBucket = Math.round(sun.azimuthDeg * 2);
  const altBucket = Math.round(Math.max(MIN_SHADOW_ALT_DEG, sun.altitudeDeg) * 4);
  return `${azBucket}_${altBucket}`;
}

function disposeRenderTarget(rt: THREE.RenderTarget | null | undefined): void {
  if (!rt) return;
  rt.depthTexture?.dispose();
  rt.depthTexture = null;
  rt.dispose();
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function deterministicHash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

function sampleWallColor(
  height: number,
  wallColorHex: number,
  cx: number,
  cz: number,
  out: THREE.Color
): THREE.Color {
  if (height <= 5) {
    out.copy(STONE_LOW);
  } else if (height <= 14) {
    out.lerpColors(STONE_LOW, STONE_MID, (height - 5) / 9);
  } else if (height <= 28) {
    out.lerpColors(STONE_MID, STONE_HIGH, (height - 14) / 14);
  } else {
    out.copy(STONE_HIGH);
  }

  if (wallColorHex > 0) {
    // Harmonize explicit OSM building:colour softly with the architectural stone base
    const osmCol = _tmpOsmColor.setHex(wallColorHex);
    out.lerp(osmCol, 0.52);
  } else {
    // Subtle deterministic per-building warmth variation (±4%) so neighboring buildings separate visually
    const h = deterministicHash(Math.round(cx * 0.5), Math.round(cz * 0.5));
    const factor = 0.96 + h * 0.08;
    out.multiplyScalar(factor);
  }
  return out;
}

const _tmpOsmColor = new THREE.Color();

function sampleRoofColor(
  roofShape: number,
  roofMat: number,
  roofColorHex: number,
  wallColor: THREE.Color,
  cx: number,
  cz: number,
  out: THREE.Color
): THREE.Color {
  if (roofColorHex > 0) {
    out.setHex(roofColorHex);
    // Keep explicit roof:colour natural & harmonious (e.g. blond stone spires #d9bc9a)
    out.lerp(ROOF_STONE, 0.22);
    return out;
  }

  if (roofMat === 1) {
    out.copy(ROOF_SLATE);
  } else if (roofMat === 2) {
    out.copy(ROOF_TERRACOTTA);
  } else if (roofMat === 3) {
    out.copy(ROOF_METAL);
  } else if (roofMat === 4) {
    out.copy(ROOF_STONE);
  } else if (roofShape > 0) {
    // Pitched roof without explicit material: warm architectural roof tint slightly darker than walls
    out.copy(wallColor).lerp(ROOF_TERRACOTTA, 0.28).multiplyScalar(0.95);
  } else {
    // Flat LoD1 roof: distinct calm warm-stone roof cap so rooftops separate clearly from façades
    const h = deterministicHash(Math.round(cx * 0.5) + 17, Math.round(cz * 0.5) + 31);
    out.copy(wallColor).lerp(ROOF_DEFAULT_TINT, 0.45).multiplyScalar(0.94 + h * 0.05);
  }
  return out;
}

/**
 * Push a single triangle with computed outward unit normal (guaranteed non-degenerate).
 */
function pushTri(
  positions: number[],
  normals: number[],
  colors: number[],
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  r: number,
  g: number,
  b: number,
  forceUpward = false
): void {
  const e1x = bx - ax;
  const e1y = by - ay;
  const e1z = bz - az;
  const e2x = cx - ax;
  const e2y = cy - ay;
  const e2z = cz - az;

  let nx = e1y * e2z - e1z * e2y;
  let ny = e1z * e2x - e1x * e2z;
  let nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-6) return;

  if (forceUpward && ny < 0) {
    // Flip winding so normal points upward (+Y)
    const tx = bx;
    const ty = by;
    const tz = bz;
    bx = cx;
    by = cy;
    bz = cz;
    cx = tx;
    cy = ty;
    cz = tz;
    nx = -nx;
    ny = -ny;
    nz = -nz;
  }

  nx /= len;
  ny /= len;
  nz /= len;

  positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
  normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  colors.push(r, g, b, r, g, b, r, g, b);
}

function pushWallQuad(
  positions: number[],
  normals: number[],
  colors: number[],
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  yBot0: number,
  yBot1: number,
  yTop0: number,
  yTop1: number,
  nx: number,
  nz: number,
  botR: number,
  botG: number,
  botB: number,
  topR: number,
  topG: number,
  topB: number
): void {
  const h0 = yTop0 - yBot0;
  const h1 = yTop1 - yBot1;
  if (h0 < 0.01 && h1 < 0.01) return;

  if (h1 >= 0.01) {
    positions.push(x0, yBot0, z0, x1, yBot1, z1, x1, yTop1, z1);
    normals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz);
    colors.push(botR, botG, botB, botR, botG, botB, topR, topG, topB);
  }
  if (h0 >= 0.01) {
    positions.push(x0, yBot0, z0, x1, yTop1, z1, x0, yTop0, z0);
    normals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz);
    colors.push(botR, botG, botB, topR, topG, topB, topR, topG, topB);
  }
}

/**
 * Compute principal ridge orientation unit vector (ux, uz) in (X, Z) space:
 * - Explicit roofDirDeg (0..359 compass azimuth) points down-slope, so ridge is perpendicular.
 * - Otherwise uses longest edge weighted by orientation (exact for rectangular/nave footprints);
 *   roofDirDeg === -2 ('across') rotates 90 degrees.
 */
function computeRidgeAxis(
  ptsX: number[],
  ptsZ: number[],
  roofDirDeg: number
): { ux: number; uz: number; vx: number; vz: number } {
  let ux = 1;
  let uz = 0;

  if (roofDirDeg >= 0) {
    // Compass azimuth in Three.js (X=East, Z=South): down-slope = (sin(az), -cos(az))
    const rad = (roofDirDeg * Math.PI) / 180;
    const slopeX = Math.sin(rad);
    const slopeZ = -Math.cos(rad);
    // Ridge is perpendicular to down-slope
    ux = -slopeZ;
    uz = slopeX;
  } else {
    // Pick longest polygon edge as principal axis
    let bestLenSq = 0;
    const n = ptsX.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const dx = ptsX[j] - ptsX[i];
      const dz = ptsZ[j] - ptsZ[i];
      const lenSq = dx * dx + dz * dz;
      if (lenSq > bestLenSq) {
        bestLenSq = lenSq;
        const len = Math.sqrt(lenSq);
        ux = dx / len;
        uz = dz / len;
      }
    }
    if (roofDirDeg === -2) {
      // roof:orientation=across -> rotate 90 degrees
      const tmp = ux;
      ux = -uz;
      uz = tmp;
    }
  }

  // Perpendicular cross-axis v
  const vx = -uz;
  const vz = ux;
  return { ux, uz, vx, vz };
}

/**
 * Sutherland-Hodgman clip of 2D polygon (ptsX, ptsZ) against half-plane:
 *   keepSide > 0  =>  (x * vx + z * vz) >= threshold
 *   keepSide < 0  =>  (x * vx + z * vz) <= threshold
 */
function clipPolygonHalfPlane(
  ptsX: number[],
  ptsZ: number[],
  vx: number,
  vz: number,
  threshold: number,
  keepSide: 1 | -1
): { x: number[]; z: number[] } {
  const outX: number[] = [];
  const outZ: number[] = [];
  const n = ptsX.length;
  if (n < 3) return { x: outX, z: outZ };

  const evalDist = (x: number, z: number) => (x * vx + z * vz - threshold) * keepSide;

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = ptsX[i];
    const az = ptsZ[i];
    const bx = ptsX[j];
    const bz = ptsZ[j];
    const da = evalDist(ax, az);
    const db = evalDist(bx, bz);
    const aIn = da >= -1e-5;
    const bIn = db >= -1e-5;

    if (aIn && bIn) {
      outX.push(bx);
      outZ.push(bz);
    } else if (aIn && !bIn) {
      const t = da / (da - db);
      outX.push(ax + (bx - ax) * t);
      outZ.push(az + (bz - az) * t);
    } else if (!aIn && bIn) {
      const t = da / (da - db);
      outX.push(ax + (bx - ax) * t);
      outZ.push(az + (bz - az) * t);
      outX.push(bx);
      outZ.push(bz);
    }
  }
  return { x: outX, z: outZ };
}

function triangulateAndPushSlopedCap(
  polyX: number[],
  polyZ: number[],
  heightAt: (x: number, z: number) => number,
  positions: number[],
  normals: number[],
  colors: number[],
  r: number,
  g: number,
  b: number,
  forceDownward = false
): void {
  const n = polyX.length;
  if (n < 3) return;
  const contour: THREE.Vector2[] = [];
  for (let i = 0; i < n; i++) {
    contour.push(new THREE.Vector2(polyX[i], -polyZ[i]));
  }
  const faces = THREE.ShapeUtils.triangulateShape(contour, []);
  for (let f = 0; f < faces.length; f++) {
    const ia = faces[f][0];
    const ib = faces[f][1];
    const ic = faces[f][2];
    const ax = polyX[ia];
    const az = polyZ[ia];
    const ay = heightAt(ax, az);
    const bx = polyX[ib];
    const bz = polyZ[ib];
    const by = heightAt(bx, bz);
    const cx = polyX[ic];
    const cz = polyZ[ic];
    const cy = heightAt(cx, cz);

    if (forceDownward) {
      pushTri(positions, normals, colors, ax, ay, az, cx, cy, cz, bx, by, bz, r, g, b, false);
    } else {
      pushTri(positions, normals, colors, ax, ay, az, bx, by, bz, cx, cy, cz, r, g, b, true);
    }
  }
}

/**
 * Builds ONE single merged BufferGeometry for all LoD1 + OSM LoD2 buildings (with true
 * pyramidal spires, gabled roofs + gable end walls, hipped roofs, mansards, domes, skillions,
 * barrel vaults, and raised `min_height` parts) PLUS ONE merged architectural `LineSegments`
 * geometry for crisp rooflines, spire ridges, and sharp corners.
 *
 * Local metric world space:
 *   X = +x_local (East meters)
 *   Y = +height  (Up meters, 0 ground -> +h roof)
 *   Z = -y_local (South meters)
 */
function buildMergedBuildingsGeometry(pack: {
  schemaVersion?: number;
  buildings: number[][];
}): MergedBuildingsResult | null {
  const { buildings } = pack;
  if (!buildings || buildings.length === 0) return null;

  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const edgePositions: number[] = [];

  const wallCol = new THREE.Color();
  const roofCol = new THREE.Color();
  const ptsX: number[] = [];
  const ptsZ: number[] = [];

  const isV2 = pack.schemaVersion === 2;
  const headerSize = isV2 ? BUILDING_HEADER_SIZE : 1;

  for (let bIdx = 0; bIdx < buildings.length; bIdx++) {
    const b = buildings[bIdx];
    if (b.length < headerSize + 6) continue;

    const h = b[0];
    const minH = isV2 ? Math.max(0, b[1] || 0) : 0;
    const roofShape = isV2 ? b[2] || 0 : 0;
    let roofH = isV2 ? Math.max(0, b[3] || 0) : 0;
    const roofDirDeg = isV2 ? (b[4] ?? -1) : -1;
    const roofMat = isV2 ? b[5] || 0 : 0;
    const roofColorHex = isV2 ? b[6] || 0 : 0;
    const wallColorHex = isV2 ? b[7] || 0 : 0;

    if (!Number.isFinite(h) || h - minH < 0.5) continue;
    if (roofShape === 0) roofH = 0;
    else if (roofH > h - minH) roofH = h - minH;
    const eaveH = Math.max(minH, h - roofH);

    ptsX.length = 0;
    ptsZ.length = 0;

    for (let k = headerSize; k + 1 < b.length; k += 2) {
      const x = b[k];
      const z = -b[k + 1];
      const len = ptsX.length;
      if (len > 0 && Math.abs(x - ptsX[len - 1]) < 1e-4 && Math.abs(z - ptsZ[len - 1]) < 1e-4) {
        continue;
      }
      ptsX.push(x);
      ptsZ.push(z);
    }

    while (
      ptsX.length > 2 &&
      Math.abs(ptsX[ptsX.length - 1] - ptsX[0]) < 1e-4 &&
      Math.abs(ptsZ[ptsZ.length - 1] - ptsZ[0]) < 1e-4
    ) {
      ptsX.pop();
      ptsZ.pop();
    }

    const n = ptsX.length;
    if (n < 3) continue;

    // Signed 2D area in (X, Z) + area-weighted centroid
    let area2 = 0;
    let cxSum = 0;
    let czSum = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const cross = ptsX[i] * ptsZ[j] - ptsX[j] * ptsZ[i];
      area2 += cross;
      cxSum += (ptsX[i] + ptsX[j]) * cross;
      czSum += (ptsZ[i] + ptsZ[j]) * cross;
    }
    if (Math.abs(area2) < 0.5) continue;

    const centroidX = cxSum / (3 * area2);
    const centroidZ = czSum / (3 * area2);

    // Normalize winding to CCW-from-above (area2 < 0 because +Z points South)
    if (area2 > 0) {
      ptsX.reverse();
      ptsZ.reverse();
    }

    sampleWallColor(h, wallColorHex, centroidX, centroidZ, wallCol);
    sampleRoofColor(roofShape, roofMat, roofColorHex, wallCol, centroidX, centroidZ, roofCol);

    const wallTopR = wallCol.r * 0.99;
    const wallTopG = wallCol.g * 0.99;
    const wallTopB = wallCol.b * 0.99;

    // Subtle vertical ambient occlusion toward the street plane
    const wallBotR = wallCol.r * 0.83;
    const wallBotG = wallCol.g * 0.83;
    const wallBotB = wallCol.b * 0.83;

    const roofR = Math.min(1, roofCol.r * 1.02);
    const roofG = Math.min(1, roofCol.g * 1.02);
    const roofB = Math.min(1, roofCol.b * 1.02);

    // 1. Outward-facing vertical walls (minH -> eaveH) + architectural roofline & sharp corners
    const edgeNormalsX: number[] = new Array(n);
    const edgeNormalsZ: number[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const dx = ptsX[j] - ptsX[i];
      const dz = ptsZ[j] - ptsZ[i];
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 1e-4) {
        edgeNormalsX[i] = 0;
        edgeNormalsZ[i] = 0;
        continue;
      }
      // CCW-from-above: outward normal = (edge x +Y) = (-dz, 0, +dx)
      const nx = -dz / edgeLen;
      const nz = dx / edgeLen;
      edgeNormalsX[i] = nx;
      edgeNormalsZ[i] = nz;

      if (eaveH - minH >= 0.05) {
        pushWallQuad(
          positions,
          normals,
          colors,
          ptsX[i],
          ptsZ[i],
          ptsX[j],
          ptsZ[j],
          minH,
          minH,
          eaveH,
          eaveH,
          nx,
          nz,
          wallBotR,
          wallBotG,
          wallBotB,
          wallTopR,
          wallTopG,
          wallTopB
        );
      }

      // Subtle architectural eave/roofline edge (slightly lifted 0.03m to avoid z-fighting)
      edgePositions.push(ptsX[i], eaveH + 0.03, ptsZ[i], ptsX[j], eaveH + 0.03, ptsZ[j]);
    }

    // Crisp vertical corner lines only on genuine architectural corners (> 42 deg turn)
    if (eaveH - minH >= 2.5) {
      for (let i = 0; i < n; i++) {
        const prev = (i + n - 1) % n;
        const dot = edgeNormalsX[prev] * edgeNormalsX[i] + edgeNormalsZ[prev] * edgeNormalsZ[i];
        if (dot < 0.74) {
          edgePositions.push(ptsX[i], minH, ptsZ[i], ptsX[i], eaveH, ptsZ[i]);
        }
      }
    }

    // Optional bottom cap for elevated building:part volumes (min_height > 0.2m)
    if (minH > 0.2) {
      triangulateAndPushSlopedCap(
        ptsX,
        ptsZ,
        () => minH,
        positions,
        normals,
        colors,
        wallBotR * 0.9,
        wallBotG * 0.9,
        wallBotB * 0.9,
        true
      );
    }

    // 2. True LoD2 Roof Geometry
    if (roofShape === 1 && roofH > 0.2) {
      // PYRAMIDAL / CONE (bell towers, Gothic spires, pavilions!)
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        pushTri(
          positions,
          normals,
          colors,
          ptsX[i],
          eaveH,
          ptsZ[i],
          ptsX[j],
          eaveH,
          ptsZ[j],
          centroidX,
          h,
          centroidZ,
          roofR,
          roofG,
          roofB,
          true
        );

        // Emphasize spire arris lines on major corners so spires read razor-sharp against the sky
        const prev = (i + n - 1) % n;
        const dot = edgeNormalsX[prev] * edgeNormalsX[i] + edgeNormalsZ[prev] * edgeNormalsZ[i];
        if (dot < 0.84) {
          edgePositions.push(ptsX[i], eaveH, ptsZ[i], centroidX, h, centroidZ);
        }
      }
    } else if (roofShape === 2 && roofH > 0.2) {
      // GABLED (churches, basilicas, halls, townhouses — exact ridge split + filled gable walls!)
      const { ux, uz, vx, vz } = computeRidgeAxis(ptsX, ptsZ, roofDirDeg);
      let vMin = Infinity;
      let vMax = -Infinity;
      let uMin = Infinity;
      let uMax = -Infinity;
      for (let i = 0; i < n; i++) {
        const u = ptsX[i] * ux + ptsZ[i] * uz;
        const v = ptsX[i] * vx + ptsZ[i] * vz;
        if (u < uMin) uMin = u;
        if (u > uMax) uMax = u;
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      }
      const vMid = (vMin + vMax) * 0.5;
      const vHalf = Math.max(0.25, (vMax - vMin) * 0.5);

      const heightAt = (x: number, z: number) => {
        const v = x * vx + z * vz;
        return eaveH + roofH * Math.max(0, 1 - Math.abs(v - vMid) / vHalf);
      };

      const sideA = clipPolygonHalfPlane(ptsX, ptsZ, vx, vz, vMid, -1);
      const sideB = clipPolygonHalfPlane(ptsX, ptsZ, vx, vz, vMid, 1);

      triangulateAndPushSlopedCap(
        sideA.x,
        sideA.z,
        heightAt,
        positions,
        normals,
        colors,
        roofR,
        roofG,
        roofB
      );
      triangulateAndPushSlopedCap(
        sideB.x,
        sideB.z,
        heightAt,
        positions,
        normals,
        colors,
        roofR,
        roofG,
        roofB
      );

      // Fill triangular gable end walls along every footprint edge that rises above eaveH
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ax = ptsX[i];
        const az = ptsZ[i];
        const bx = ptsX[j];
        const bz = ptsZ[j];
        const va = ax * vx + az * vz - vMid;
        const vb = bx * vx + bz * vz - vMid;
        const ha = heightAt(ax, az);
        const hb = heightAt(bx, bz);
        const nx = edgeNormalsX[i];
        const nz = edgeNormalsZ[i];

        if ((va < -1e-4 && vb > 1e-4) || (va > 1e-4 && vb < -1e-4)) {
          // Edge crosses the ridge line -> split at the ridge peak so the gable peak is exact!
          const t = va / (va - vb);
          const mx = ax + (bx - ax) * t;
          const mz = az + (bz - az) * t;
          pushWallQuad(
            positions,
            normals,
            colors,
            ax,
            az,
            mx,
            mz,
            eaveH,
            eaveH,
            ha,
            h,
            nx,
            nz,
            wallTopR,
            wallTopG,
            wallTopB,
            wallTopR,
            wallTopG,
            wallTopB
          );
          pushWallQuad(
            positions,
            normals,
            colors,
            mx,
            mz,
            bx,
            bz,
            eaveH,
            eaveH,
            h,
            hb,
            nx,
            nz,
            wallTopR,
            wallTopG,
            wallTopB,
            wallTopR,
            wallTopG,
            wallTopB
          );
        } else if (ha > eaveH + 0.05 || hb > eaveH + 0.05) {
          pushWallQuad(
            positions,
            normals,
            colors,
            ax,
            az,
            bx,
            bz,
            eaveH,
            eaveH,
            ha,
            hb,
            nx,
            nz,
            wallTopR,
            wallTopG,
            wallTopB,
            wallTopR,
            wallTopG,
            wallTopB
          );
        }
      }

      // Crisp ridge line along the peak
      const rx0 = uMin * ux + vMid * vx;
      const rz0 = uMin * uz + vMid * vz;
      const rx1 = uMax * ux + vMid * vx;
      const rz1 = uMax * uz + vMid * vz;
      edgePositions.push(rx0, h + 0.04, rz0, rx1, h + 0.04, rz1);
    } else if ((roofShape === 3 || roofShape === 6) && roofH > 0.2) {
      // HIPPED (3) & MANSARD (6): inset crown ring at height h + sloped roof skirts on all sides!
      // Mansard uses a crisp 22% horizontal inset (classic French mansard); hipped uses 62% inset.
      const inset = roofShape === 6 ? 0.22 : 0.62;
      const innerX: number[] = new Array(n);
      const innerZ: number[] = new Array(n);
      for (let i = 0; i < n; i++) {
        innerX[i] = ptsX[i] + (centroidX - ptsX[i]) * inset;
        innerZ[i] = ptsZ[i] + (centroidZ - ptsZ[i]) * inset;
      }

      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        pushTri(
          positions,
          normals,
          colors,
          ptsX[i],
          eaveH,
          ptsZ[i],
          ptsX[j],
          eaveH,
          ptsZ[j],
          innerX[j],
          h,
          innerZ[j],
          roofR,
          roofG,
          roofB,
          true
        );
        pushTri(
          positions,
          normals,
          colors,
          ptsX[i],
          eaveH,
          ptsZ[i],
          innerX[j],
          h,
          innerZ[j],
          innerX[i],
          h,
          innerZ[i],
          roofR,
          roofG,
          roofB,
          true
        );
        edgePositions.push(innerX[i], h + 0.03, innerZ[i], innerX[j], h + 0.03, innerZ[j]);
      }

      // Flat upper crown cap
      triangulateAndPushSlopedCap(
        innerX,
        innerZ,
        () => h,
        positions,
        normals,
        colors,
        roofR * 0.96,
        roofG * 0.96,
        roofB * 0.96
      );
    } else if (roofShape === 4 && roofH > 0.2) {
      // DOME / ONION: 4-tier hemispherical dome converging cleanly to the apex
      const rings = 4;
      let prevX = ptsX;
      let prevZ = ptsZ;
      let prevY = eaveH;

      for (let step = 1; step <= rings; step++) {
        const frac = step / rings;
        const theta = frac * (Math.PI * 0.5);
        const scale = Math.cos(theta);
        const nextY = eaveH + roofH * Math.sin(theta);

        if (step === rings) {
          for (let i = 0; i < n; i++) {
            const j = (i + 1) % n;
            pushTri(
              positions,
              normals,
              colors,
              prevX[i],
              prevY,
              prevZ[i],
              prevX[j],
              prevY,
              prevZ[j],
              centroidX,
              h,
              centroidZ,
              roofR,
              roofG,
              roofB,
              true
            );
          }
        } else {
          const nextX: number[] = new Array(n);
          const nextZ: number[] = new Array(n);
          for (let i = 0; i < n; i++) {
            nextX[i] = centroidX + (ptsX[i] - centroidX) * scale;
            nextZ[i] = centroidZ + (ptsZ[i] - centroidZ) * scale;
          }
          for (let i = 0; i < n; i++) {
            const j = (i + 1) % n;
            pushTri(
              positions,
              normals,
              colors,
              prevX[i],
              prevY,
              prevZ[i],
              prevX[j],
              prevY,
              prevZ[j],
              nextX[j],
              nextY,
              nextZ[j],
              roofR,
              roofG,
              roofB,
              true
            );
            pushTri(
              positions,
              normals,
              colors,
              prevX[i],
              prevY,
              prevZ[i],
              nextX[j],
              nextY,
              nextZ[j],
              nextX[i],
              nextY,
              nextZ[i],
              roofR,
              roofG,
              roofB,
              true
            );
          }
          prevX = nextX;
          prevZ = nextZ;
          prevY = nextY;
        }
      }
    } else if (roofShape === 5 && roofH > 0.2) {
      // SKILLION (single tilted plane + sloped side walls)
      const { vx, vz } = computeRidgeAxis(ptsX, ptsZ, roofDirDeg);
      let vMin = Infinity;
      let vMax = -Infinity;
      for (let i = 0; i < n; i++) {
        const v = ptsX[i] * vx + ptsZ[i] * vz;
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      }
      const vSpan = Math.max(0.25, vMax - vMin);
      const heightAt = (x: number, z: number) =>
        eaveH + roofH * clamp01((x * vx + z * vz - vMin) / vSpan);

      triangulateAndPushSlopedCap(
        ptsX,
        ptsZ,
        heightAt,
        positions,
        normals,
        colors,
        roofR,
        roofG,
        roofB
      );
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ha = heightAt(ptsX[i], ptsZ[i]);
        const hb = heightAt(ptsX[j], ptsZ[j]);
        if (ha > eaveH + 0.05 || hb > eaveH + 0.05) {
          pushWallQuad(
            positions,
            normals,
            colors,
            ptsX[i],
            ptsZ[i],
            ptsX[j],
            ptsZ[j],
            eaveH,
            eaveH,
            ha,
            hb,
            edgeNormalsX[i],
            edgeNormalsZ[i],
            wallTopR,
            wallTopG,
            wallTopB,
            wallTopR,
            wallTopG,
            wallTopB
          );
        }
      }
    } else if (roofShape === 7 && roofH > 0.2) {
      // ROUND (barrel vault approximated via 4 clean bands along cross-axis v)
      const { vx, vz } = computeRidgeAxis(ptsX, ptsZ, roofDirDeg);
      let vMin = Infinity;
      let vMax = -Infinity;
      for (let i = 0; i < n; i++) {
        const v = ptsX[i] * vx + ptsZ[i] * vz;
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      }
      const vMid = (vMin + vMax) * 0.5;
      const vHalf = Math.max(0.25, (vMax - vMin) * 0.5);
      const heightAt = (x: number, z: number) => {
        const t = Math.min(1, Math.abs(x * vx + z * vz - vMid) / vHalf);
        return eaveH + roofH * Math.sqrt(Math.max(0, 1 - t * t));
      };
      const cuts = [vMin + vHalf * 0.5, vMid, vMax - vHalf * 0.5];
      let remX = ptsX;
      let remZ = ptsZ;
      for (const c of cuts) {
        const left = clipPolygonHalfPlane(remX, remZ, vx, vz, c, -1);
        triangulateAndPushSlopedCap(
          left.x,
          left.z,
          heightAt,
          positions,
          normals,
          colors,
          roofR,
          roofG,
          roofB
        );
        const right = clipPolygonHalfPlane(remX, remZ, vx, vz, c, 1);
        remX = right.x;
        remZ = right.z;
      }
      triangulateAndPushSlopedCap(
        remX,
        remZ,
        heightAt,
        positions,
        normals,
        colors,
        roofR,
        roofG,
        roofB
      );
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ha = heightAt(ptsX[i], ptsZ[i]);
        const hb = heightAt(ptsX[j], ptsZ[j]);
        if (ha > eaveH + 0.05 || hb > eaveH + 0.05) {
          pushWallQuad(
            positions,
            normals,
            colors,
            ptsX[i],
            ptsZ[i],
            ptsX[j],
            ptsZ[j],
            eaveH,
            eaveH,
            ha,
            hb,
            edgeNormalsX[i],
            edgeNormalsZ[i],
            wallTopR,
            wallTopG,
            wallTopB,
            wallTopR,
            wallTopG,
            wallTopB
          );
        }
      }
    } else {
      // FLAT LoD1 ROOF
      triangulateAndPushSlopedCap(
        ptsX,
        ptsZ,
        () => h,
        positions,
        normals,
        colors,
        roofR,
        roofG,
        roofB
      );
    }
  }

  if (positions.length === 0) return null;

  const meshGeometry = new THREE.BufferGeometry();
  meshGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  meshGeometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  meshGeometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

  const edgeGeometry = new THREE.BufferGeometry();
  edgeGeometry.setAttribute('position', new THREE.Float32BufferAttribute(edgePositions, 3));

  return { meshGeometry, edgeGeometry };
}

function extractProjectionMatrix(arg: MapLibreRenderArg): ArrayLike<number> | null {
  if (Array.isArray(arg) || ArrayBuffer.isView(arg)) {
    return arg as ArrayLike<number>;
  }
  if (arg && typeof arg === 'object' && 'defaultProjectionData' in arg) {
    return arg.defaultProjectionData?.mainMatrix ?? null;
  }
  return null;
}

export function createWebGLSunLayer(): WebGLSunLayer {
  const modelMatrix = new THREE.Matrix4();
  let hasOrigin = false;
  let anchorLat = 0;
  let anchorLon = 0;
  let anchorMetersPerDegLon = 111319.49;
  const ANCHOR_METERS_PER_DEG_LAT = 111132.92;

  function updateModelMatrixFromOrigin(lat: number, lon: number): void {
    anchorLat = lat;
    anchorLon = lon;
    anchorMetersPerDegLon = 111319.49 * Math.max(0.05, Math.cos((lat * Math.PI) / 180));
    const originMerc = maplibregl.MercatorCoordinate.fromLngLat([lon, lat], 0);
    const meterScale = originMerc.meterInMercatorCoordinateUnits();
    // Maps Three.js (X=East, Y=Up, Z=South) meters -> MapLibre Mercator coordinates with det(M * L) > 0
    modelMatrix
      .makeTranslation(originMerc.x, originMerc.y, originMerc.z)
      .scale(new THREE.Vector3(meterScale, -meterScale, meterScale))
      .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
    hasOrigin = true;
  }

  function geoToSceneXZ(lat: number, lon: number): [number, number] {
    const x = (lon - anchorLon) * anchorMetersPerDegLon;
    const z = -((lat - anchorLat) * ANCHOR_METERS_PER_DEG_LAT);
    return [x, z];
  }

  const mapMatrix = new THREE.Matrix4();
  const camera = new THREE.Camera();
  const scene = new THREE.Scene();

  // Ambient sky/ground hemisphere illumination
  const hemiLight = new THREE.HemisphereLight(DAY_SKY_COLOR.getHex(), DAY_GROUND_COLOR.getHex(), 1.85);
  hemiLight.position.set(0, 600, 0);
  scene.add(hemiLight);

  // Physical solar directional light + orthographic shadow camera.
  // Keep castShadow = true permanently so Three.js NEVER recompiles the buildings shader
  // when scrubbing across sunny / overcast / rain / night slots; control shadow visibility
  // via sunLight.shadow.intensity (0..1) and shadowPlane.visible instead.
  const sunLight = new THREE.DirectionalLight(MIDDAY_SUN_COLOR.getHex(), 2.6);
  sunLight.castShadow = true;
  sunLight.shadow.intensity = 1;
  sunLight.shadow.mapSize.set(SHADOW_MAP_SIZE_DESKTOP, SHADOW_MAP_SIZE_DESKTOP);
  sunLight.shadow.bias = -0.00025;
  sunLight.shadow.normalBias = 0.22;
  sunLight.shadow.radius = 1.7;
  sunLight.shadow.camera.near = 50;
  sunLight.shadow.camera.far = 4600;
  sunLight.shadow.camera.left = -1100;
  sunLight.shadow.camera.right = 1100;
  sunLight.shadow.camera.top = 1100;
  sunLight.shadow.camera.bottom = -1100;
  sunLight.shadow.camera.updateProjectionMatrix();
  scene.add(sunLight);
  scene.add(sunLight.target);

  // Full-city atmospheric veil (night darkness & subtle overcast/rain dimming)
  const veilGeometry = new THREE.PlaneGeometry(14000, 14000);
  veilGeometry.rotateX(-Math.PI / 2);
  const veilMaterial = new THREE.MeshBasicMaterial({
    color: VEIL_NIGHT_COLOR.getHex(),
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const veilMesh = new THREE.Mesh(veilGeometry, veilMaterial);
  veilMesh.position.set(0, 0.02, 0);
  veilMesh.visible = false;
  veilMesh.renderOrder = 0;
  veilMesh.frustumCulled = false;
  scene.add(veilMesh);

  // Shared circular radial fade uniforms (smooth circular horizon dissolve, zero harsh square edge)
  const fadeUniforms = {
    uFadeCenter: { value: new THREE.Vector2(0, 0) },
    uFadeStart: { value: 1120 },
    uFadeEnd: { value: 1520 },
    uEdgeFadeStart: { value: 760 },
    uEdgeFadeEnd: { value: 1180 },
    uShadowFadeStart: { value: 920 },
    uShadowFadeEnd: { value: 1380 },
    uHorizonColor: { value: new THREE.Color(0xfaf6ee) },
  };

  // Real GPU shadow-receiving ground plane (with smooth circular radial fade hooked on #include <fog_fragment>)
  const shadowPlaneGeometry = new THREE.PlaneGeometry(1, 1);
  shadowPlaneGeometry.rotateX(-Math.PI / 2);
  const shadowPlaneMaterial = new THREE.ShadowMaterial({
    color: 0x1e293b,
    opacity: 0.42,
    transparent: true,
    depthWrite: false,
  });
  shadowPlaneMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uFadeCenter = fadeUniforms.uFadeCenter;
    shader.uniforms.uShadowFadeStart = fadeUniforms.uShadowFadeStart;
    shader.uniforms.uShadowFadeEnd = fadeUniforms.uShadowFadeEnd;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vShadowWorldXZ;')
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvec4 swPos = modelMatrix * vec4(transformed, 1.0);\nvShadowWorldXZ = swPos.xz;'
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform vec2 uFadeCenter;\nuniform float uShadowFadeStart;\nuniform float uShadowFadeEnd;\nvarying vec2 vShadowWorldXZ;'
      )
      .replace(
        '#include <fog_fragment>',
        'float shDist = length(vShadowWorldXZ - uFadeCenter);\nfloat shFade = 1.0 - smoothstep(uShadowFadeStart, uShadowFadeEnd, shDist);\ngl_FragColor.a *= shFade;\n#include <fog_fragment>'
      );
  };
  const shadowPlane = new THREE.Mesh(shadowPlaneGeometry, shadowPlaneMaterial);
  shadowPlane.position.set(0, 0.06, 0);
  shadowPlane.scale.set(2800, 1, 2800);
  shadowPlane.receiveShadow = true;
  shadowPlane.castShadow = false;
  shadowPlane.renderOrder = 1;
  shadowPlane.frustumCulled = false;
  scene.add(shadowPlane);

  // Shared 3D LoD1 + LoD2 buildings material (world-space circular horizon tint + 4x4 Bayer dissolve)
  const buildingsMaterial = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  buildingsMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uFadeCenter = fadeUniforms.uFadeCenter;
    shader.uniforms.uFadeStart = fadeUniforms.uFadeStart;
    shader.uniforms.uFadeEnd = fadeUniforms.uFadeEnd;
    shader.uniforms.uHorizonColor = fadeUniforms.uHorizonColor;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vBldgWorldXZ;')
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvec4 bwPos = modelMatrix * vec4(transformed, 1.0);\nvBldgWorldXZ = bwPos.xz;'
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec2 uFadeCenter;
uniform float uFadeStart;
uniform float uFadeEnd;
uniform vec3 uHorizonColor;
varying vec2 vBldgWorldXZ;
float lezardeBayer4(vec2 p) {
  vec2 c = mod(floor(p), 4.0);
  int idx = int(c.x) + int(c.y) * 4;
  if (idx == 0) return 0.0625;
  if (idx == 1) return 0.5625;
  if (idx == 2) return 0.1875;
  if (idx == 3) return 0.6875;
  if (idx == 4) return 0.8125;
  if (idx == 5) return 0.3125;
  if (idx == 6) return 0.9375;
  if (idx == 7) return 0.4375;
  if (idx == 8) return 0.25;
  if (idx == 9) return 0.75;
  if (idx == 10) return 0.125;
  if (idx == 11) return 0.625;
  if (idx == 12) return 1.0;
  if (idx == 13) return 0.5;
  if (idx == 14) return 0.875;
  return 0.375;
}`
      )
      .replace(
        '#include <dithering_fragment>',
        `float bDist = length(vBldgWorldXZ - uFadeCenter);
float bFade = smoothstep(uFadeStart, uFadeEnd, bDist);
if (bFade > 0.001) {
  gl_FragColor.rgb = mix(gl_FragColor.rgb, uHorizonColor, bFade * 0.72);
  float ditherBand = smoothstep(0.28, 1.0, bFade);
  if (ditherBand > 0.01 && ditherBand >= lezardeBayer4(gl_FragCoord.xy)) discard;
}
#include <dithering_fragment>`
      );
  };
  const buildingsMesh = new THREE.Mesh(new THREE.BufferGeometry(), buildingsMaterial);
  buildingsMesh.castShadow = true;
  buildingsMesh.receiveShadow = true;
  buildingsMesh.visible = false;
  buildingsMesh.renderOrder = 2;
  buildingsMesh.frustumCulled = false;
  scene.add(buildingsMesh);

  // Architectural edge lines (world-space circular fade before the building horizon)
  const edgesMaterial = new THREE.LineBasicMaterial({
    color: 0x4a3f33,
    transparent: true,
    opacity: 0.16,
    depthWrite: false,
  });
  edgesMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uFadeCenter = fadeUniforms.uFadeCenter;
    shader.uniforms.uEdgeFadeStart = fadeUniforms.uEdgeFadeStart;
    shader.uniforms.uEdgeFadeEnd = fadeUniforms.uEdgeFadeEnd;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vEdgeWorldXZ;')
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvec4 ewPos = modelMatrix * vec4(transformed, 1.0);\nvEdgeWorldXZ = ewPos.xz;'
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform vec2 uFadeCenter;\nuniform float uEdgeFadeStart;\nuniform float uEdgeFadeEnd;\nvarying vec2 vEdgeWorldXZ;'
      )
      .replace(
        '#include <fog_fragment>',
        'float eDist = length(vEdgeWorldXZ - uFadeCenter);\nfloat eFade = 1.0 - smoothstep(uEdgeFadeStart, uEdgeFadeEnd, eDist);\ngl_FragColor.a *= eFade;\n#include <fog_fragment>'
      );
  };
  const edgesMesh = new THREE.LineSegments(new THREE.BufferGeometry(), edgesMaterial);
  edgesMesh.visible = false;
  edgesMesh.renderOrder = 3;
  edgesMesh.frustumCulled = false;
  scene.add(edgesMesh);

  // Incremental z=15 per-tile GPU mesh pool (avoids full unload/reload when shifting start point!)
  interface TileGpuEntry {
    key: string;
    group: THREE.Group;
    mesh: THREE.Mesh;
    edges: THREE.LineSegments;
    centerX: number;
    centerZ: number;
    addedAt: number;
    revealDelayMs: number;
    revealed: boolean;
    inRenderRange: boolean;
    hasGeom: boolean;
  }
  const TILE_REVEAL_MS = 340;
  const tilesGroup = new THREE.Group();
  scene.add(tilesGroup);
  const tilePool = new Map<string, TileGpuEntry>();
  let baseTilePoolSize = 48;
  let maxTilePoolSize = 48;
  let activeCircleRadius = 1650;
  let animatingReveal = false;

  // Mutable state
  let mapRef: maplibregl.Map | null = null;
  let renderer: THREE.WebGLRenderer | null = null;
  let currentBuildingsPack: BuildingsPack | null = null;
  let hasBuildings = false;
  let activeGl: WebGLRenderingContext | null = null;
  let activePrevDepthRange: Float32Array | null = null;

  const onBeforeShadowHook = (): void => {
    if (activeGl) {
      activeGl.depthMask(true);
      activeGl.clearDepth(1.0);
      activeGl.depthRange(0, 1);
    }
  };
  const onAfterShadowHook = (): void => {
    if (activeGl && activePrevDepthRange) {
      activeGl.depthRange(activePrevDepthRange[0], activePrevDepthRange[1]);
    }
  };
  buildingsMesh.onBeforeShadow = onBeforeShadowHook;
  buildingsMesh.onAfterShadow = onAfterShadowHook;

  function disposeTilePool(): void {
    for (const entry of tilePool.values()) {
      tilesGroup.remove(entry.group);
      entry.mesh.geometry.dispose();
      entry.edges.geometry.dispose();
    }
    tilePool.clear();
  }

  function evictFarthestTilesIfNeeded(): void {
    while (tilePool.size > maxTilePoolSize) {
      let farthestKey: string | null = null;
      let farthestDistSq = -1;
      for (const [k, entry] of tilePool.entries()) {
        const dx = entry.centerX - focusX;
        const dz = entry.centerZ - focusZ;
        const d2 = dx * dx + dz * dz;
        if (d2 > farthestDistSq) {
          farthestDistSq = d2;
          farthestKey = k;
        }
      }
      if (!farthestKey) break;
      const entry = tilePool.get(farthestKey);
      if (entry) {
        tilesGroup.remove(entry.group);
        entry.mesh.geometry.dispose();
        entry.edges.geometry.dispose();
        tilePool.delete(farthestKey);
      }
    }
  }

  function syncTileVisibilityAndShadows(): void {
    const renderLimit = activeCircleRadius + 680;
    const shadowLimit = shadowHalfSpan + 520;
    for (const entry of tilePool.values()) {
      if (!entry.hasGeom) continue;
      const dist = Math.hypot(entry.centerX - focusX, entry.centerZ - focusZ);
      entry.inRenderRange = dist <= renderLimit;
      entry.mesh.castShadow = dist <= shadowLimit;
      if (entry.revealed) {
        entry.mesh.visible = entry.inRenderRange;
        entry.edges.visible = entry.inRenderRange;
      } else if (!entry.inRenderRange) {
        entry.mesh.visible = false;
        entry.edges.visible = false;
      }
    }
  }

  function applyFocusFraming(cx: number, cz: number, circleR: number): void {
    focusX = cx;
    focusZ = cz;
    activeCircleRadius = circleR;

    fadeUniforms.uFadeCenter.value.set(focusX, focusZ);
    fadeUniforms.uFadeStart.value = Math.max(500, circleR * 0.72);
    fadeUniforms.uFadeEnd.value = Math.max(650, circleR * 0.99);
    fadeUniforms.uEdgeFadeStart.value = Math.max(400, circleR * 0.5);
    fadeUniforms.uEdgeFadeEnd.value = Math.max(550, circleR * 0.78);

    shadowHalfSpan = Math.min(1480, Math.max(1050, circleR * 0.78));
    // Fade ground shadows smoothly to 0 BEFORE reaching the orthographic shadow frustum OR the building rim
    const shadowOuter = Math.min(shadowHalfSpan * 0.92, circleR * 0.9);
    fadeUniforms.uShadowFadeStart.value = shadowOuter * 0.58;
    fadeUniforms.uShadowFadeEnd.value = shadowOuter;

    sunLight.shadow.camera.left = -shadowHalfSpan;
    sunLight.shadow.camera.right = shadowHalfSpan;
    sunLight.shadow.camera.top = shadowHalfSpan;
    sunLight.shadow.camera.bottom = -shadowHalfSpan;
    sunLight.shadow.camera.updateProjectionMatrix();

    const groundExtent = shadowHalfSpan * 2.4;
    shadowPlane.position.set(focusX, 0.06, focusZ);
    shadowPlane.scale.set(groundExtent, 1, groundExtent);
    shadowPlane.visible = hasBuildings && shadowsWanted && shadowPlaneMaterial.opacity > 0.01;

    veilMesh.position.set(focusX, 0.02, focusZ);
    syncTileVisibilityAndShadows();
    updateSunRigPosition();
  }

  function setFocusArea(center: LatLon, radiusMeters: number): void {
    // Only reset the scene anchor & tile pool if jumping to a distant city (> 15 km away)
    const distFromAnchor = hasOrigin
      ? Math.hypot(
          (center.lon - anchorLon) * anchorMetersPerDegLon,
          (center.lat - anchorLat) * ANCHOR_METERS_PER_DEG_LAT
        )
      : Infinity;

    if (!hasOrigin || distFromAnchor > 15_000) {
      disposeTilePool();
      disposeShadowCache();
      updateModelMatrixFromOrigin(center.lat, center.lon);
      hasBuildings = buildingsMesh.visible;
    }

    const [cx, cz] = geoToSceneXZ(center.lat, center.lon);
    const movedFocus = Math.hypot(cx - focusX, cz - focusZ);
    if (movedFocus > 35 || Math.abs(radiusMeters - fadeUniforms.uFadeEnd.value / 0.99) > 40) {
      // Shadow maps are centered on focusX/focusZ -> invalidate cached shadow targets on significant shift
      disposeShadowCache();
    }

    // Scale tile pool cap with latitude so high-latitude cities (London, Stockholm, Oslo) never thrash outer tiles
    const tileSideMeters = Math.max(250, 1222.992 * Math.max(0.12, Math.cos((center.lat * Math.PI) / 180)));
    const neededTileEstimate = Math.ceil((Math.PI * (radiusMeters + tileSideMeters * 0.72) ** 2) / (tileSideMeters * tileSideMeters));
    maxTilePoolSize = Math.max(baseTilePoolSize, neededTileEstimate + 14);

    applyFocusFraming(cx, cz, radiusMeters);
    evictFarthestTilesIfNeeded();

    if (currentEnv) {
      applyEnvironment(currentEnv);
    } else {
      mapRef?.triggerRepaint();
    }
  }

  function upsertTile(pack: BuildingsTilePack): void {
    if (!hasOrigin) {
      updateModelMatrixFromOrigin(pack.origin.lat, pack.origin.lon);
    }
    if (tilePool.has(pack.tileKey)) {
      return;
    }

    // Hide legacy monolithic mesh when streaming per-tile meshes
    if (buildingsMesh.visible) {
      buildingsMesh.visible = false;
      edgesMesh.visible = false;
    }

    const [dx, dz] = geoToSceneXZ(pack.origin.lat, pack.origin.lon);
    // Ignore stale tile belonging to a previous city far from current anchor
    if (Math.hypot(dx, dz) > 25_000) return;

    const merged = buildMergedBuildingsGeometry(pack);
    const hasGeom = Boolean(merged);
    const distFromFocus = Math.hypot(dx - focusX, dz - focusZ);
    const inRenderRange = distFromFocus <= activeCircleRadius + 680;
    const inShadowRange = distFromFocus <= shadowHalfSpan + 520;
    // Gentle center-outward stagger so inner tiles bloom first and outer rings follow organically
    const revealDelayMs = hasGeom ? Math.min(180, Math.round((distFromFocus / 1600) * 180)) : 0;

    const group = new THREE.Group();
    group.position.set(dx, 0, dz);
    // Start at subtle near-ground height so newly streamed tiles glide upward smoothly instead of popping
    group.scale.set(1, hasGeom ? 0.01 : 1, 1);

    const mesh = new THREE.Mesh(
      merged ? merged.meshGeometry : new THREE.BufferGeometry(),
      buildingsMaterial
    );
    mesh.castShadow = hasGeom && inShadowRange;
    mesh.receiveShadow = hasGeom;
    mesh.visible = hasGeom && inRenderRange && revealDelayMs === 0;
    mesh.renderOrder = 2;
    mesh.frustumCulled = false;
    mesh.onBeforeShadow = onBeforeShadowHook;
    mesh.onAfterShadow = onAfterShadowHook;

    const edges = new THREE.LineSegments(
      merged ? merged.edgeGeometry : new THREE.BufferGeometry(),
      edgesMaterial
    );
    edges.visible = false;
    edges.renderOrder = 3;
    edges.frustumCulled = false;

    group.add(mesh);
    group.add(edges);
    tilesGroup.add(group);

    tilePool.set(pack.tileKey, {
      key: pack.tileKey,
      group,
      mesh,
      edges,
      centerX: dx,
      centerZ: dz,
      addedAt: performance.now(),
      revealDelayMs,
      revealed: !hasGeom,
      inRenderRange,
      hasGeom,
    });
    evictFarthestTilesIfNeeded();

    // Empty water/park tiles require no shadow invalidation or repaint
    if (!hasGeom) {
      return;
    }

    animatingReveal = true;
    hasBuildings = true;
    shadowPlane.visible = shadowsWanted && shadowPlaneMaterial.opacity > 0.01;

    // Defer full shadow-cache rebake until the post-reveal pass at full building height
    // (if shadows haven't been rendered yet at all, trigger one initial pass so ground isn't bare)
    if (sunLight.shadow.map === null && currentEnv) {
      applyEnvironment(currentEnv);
    } else {
      mapRef?.triggerRepaint();
    }
  }

  // GPU Shadow-Map LRU Cache (keyed by quantized sun direction for the current building pack)
  const shadowCache = new Map<string, ShadowCacheEntry>();
  let shadowMapSize = SHADOW_MAP_SIZE_DESKTOP;
  let maxShadowCacheEntries = SHADOW_CACHE_MAX_DESKTOP;
  let canvasEl: HTMLCanvasElement | null = null;
  let isContextLost = false;
  const handleContextLost = (e: Event): void => {
    e.preventDefault();
    isContextLost = true;
    disposeShadowCache();
  };
  const handleContextRestored = (): void => {
    isContextLost = false;
  };

  let shadowsWanted = false;
  let desiredShadowKey: string | null = null;
  let activeShadowKey: string | null = null;
  let pendingShadowPass = false;
  let lastShadowRenderTime = 0;
  let shadowThrottleTimer: number | null = null;

  let focusX = 0;
  let focusZ = 0;
  let shadowHalfSpan = 1100;

  let lastLightDirX = 0;
  let lastLightDirY = 0.5;
  let lastLightDirZ = 0.866;

  let currentEnv: SunEnvironmentParams | null = null;

  // Scratch colors to avoid per-update allocations
  const tmpSunColor = new THREE.Color();
  const tmpSkyColor = new THREE.Color();
  const tmpGroundColor = new THREE.Color();
  const tmpVeilColor = new THREE.Color();

  function clearThrottleTimer(): void {
    if (shadowThrottleTimer !== null) {
      window.clearTimeout(shadowThrottleTimer);
      shadowThrottleTimer = null;
    }
  }

  function disposeShadowCache(): void {
    clearThrottleTimer();
    const activeTarget = sunLight.shadow.map;
    let activeDisposed = false;
    for (const entry of shadowCache.values()) {
      if (entry.target === activeTarget) activeDisposed = true;
      disposeRenderTarget(entry.target);
    }
    shadowCache.clear();
    if (activeTarget && !activeDisposed) {
      disposeRenderTarget(activeTarget);
    }
    sunLight.shadow.map = null;
    activeShadowKey = null;
    pendingShadowPass = false;
  }

  function bindCachedShadow(key: string, entry: ShadowCacheEntry): void {
    // Promote to MRU
    shadowCache.delete(key);
    shadowCache.set(key, entry);

    sunLight.shadow.map = entry.target;
    sunLight.shadow.matrix.copy(entry.matrix);
    activeShadowKey = key;
    pendingShadowPass = false;
    clearThrottleTimer();
  }

  function acquireTargetForRender(): THREE.RenderTarget | null {
    if (shadowCache.size >= maxShadowCacheEntries) {
      // Recycle the oldest cached render target that is not currently bound
      let evictKey: string | null = null;
      let evictEntry: ShadowCacheEntry | null = null;
      for (const [k, v] of shadowCache.entries()) {
        if (v.target !== sunLight.shadow.map) {
          evictKey = k;
          evictEntry = v;
          break;
        }
      }
      if (evictKey !== null && evictEntry !== null) {
        shadowCache.delete(evictKey);
        if (
          evictEntry.target.width === shadowMapSize &&
          evictEntry.target.height === shadowMapSize
        ) {
          return evictEntry.target;
        }
        disposeRenderTarget(evictEntry.target);
      }
    }
    // Returning null lets Three.js WebGLShadowMap allocate a 100% native PCF shadow RenderTarget
    return null;
  }

  function updateSunRigPosition(): void {
    sunLight.target.position.set(focusX, 0, focusZ);
    sunLight.position.set(
      focusX + lastLightDirX * SUN_DISTANCE_METERS,
      lastLightDirY * SUN_DISTANCE_METERS,
      focusZ + lastLightDirZ * SUN_DISTANCE_METERS
    );
    sunLight.target.updateMatrixWorld();
    sunLight.updateMatrixWorld();
  }

  function applyEnvironment(params: SunEnvironmentParams): void {
    currentEnv = params;

    const { sun, skyCondition, sunshineFactor } = params;
    const altDeg = sun.altitudeDeg;
    const sf = clamp01(sunshineFactor);

    // Smooth physical sunrise/sunset transitions
    const sunVisibility = smoothstep(-0.5, 4.0, altDeg);
    const goldenMix = 1 - smoothstep(2.0, 17.5, altDeg);
    let nightFactor = 1 - smoothstep(-5.5, 2.5, altDeg);
    if (skyCondition === 'night') {
      nightFactor = Math.max(nightFactor, 0.45);
    }

    // Exact astronomical sun vector in Three.js world space (X=East, Y=Up, Z=South)
    const clampedAltRad = (Math.max(MIN_SHADOW_ALT_DEG, altDeg) * Math.PI) / 180;
    const cosAlt = Math.cos(clampedAltRad);
    const sinAlt = Math.sin(clampedAltRad);
    lastLightDirX = cosAlt * sun.sunDir[0];
    lastLightDirY = sinAlt;
    lastLightDirZ = -cosAlt * sun.sunDir[1];

    tmpSunColor.lerpColors(MIDDAY_SUN_COLOR, GOLDEN_SUN_COLOR, goldenMix);
    sunLight.color.copy(tmpSunColor);

    let nextCastShadow = false;
    let sunIntensity = 0;
    let shadowOpacity = 0;
    let hemiIntensity = 1.85;
    let veilOpacity = 0;

    if (skyCondition === 'night' || altDeg <= -0.5) {
      nextCastShadow = false;
      sunIntensity = 0;
      shadowOpacity = 0;

      tmpSkyColor.copy(NIGHT_SKY_COLOR);
      tmpGroundColor.copy(NIGHT_GROUND_COLOR);
      hemiIntensity = 0.85;

      tmpVeilColor.copy(VEIL_NIGHT_COLOR);
      veilOpacity = 0.56 * nightFactor;
      edgesMaterial.opacity = 0.1;
    } else if (skyCondition === 'rain') {
      nextCastShadow = false;
      sunIntensity = 0.25 * sunVisibility;
      shadowOpacity = 0;

      tmpSkyColor.copy(RAIN_SKY_COLOR).lerp(NIGHT_SKY_COLOR, nightFactor);
      tmpGroundColor.copy(RAIN_GROUND_COLOR).lerp(NIGHT_GROUND_COLOR, nightFactor);
      hemiIntensity = THREE.MathUtils.lerp(1.85, 0.85, nightFactor);

      tmpVeilColor.copy(VEIL_RAIN_COLOR).lerp(VEIL_NIGHT_COLOR, nightFactor);
      veilOpacity = Math.max(0.14, 0.56 * nightFactor);
      edgesMaterial.opacity = 0.14;
    } else if (skyCondition === 'overcast') {
      nextCastShadow = false;
      sunIntensity = 0.35 * sunVisibility;
      shadowOpacity = 0;

      tmpSkyColor.copy(OVERCAST_SKY_COLOR).lerp(NIGHT_SKY_COLOR, nightFactor);
      tmpGroundColor.copy(OVERCAST_GROUND_COLOR).lerp(NIGHT_GROUND_COLOR, nightFactor);
      hemiIntensity = THREE.MathUtils.lerp(2.05, 0.85, nightFactor);

      tmpVeilColor.copy(VEIL_OVERCAST_COLOR).lerp(VEIL_NIGHT_COLOR, nightFactor);
      veilOpacity = Math.max(0.09, 0.56 * nightFactor);
      edgesMaterial.opacity = 0.15;
    } else if (skyCondition === 'partly-cloudy') {
      nextCastShadow = sunVisibility > 0.05;
      sunIntensity = (0.95 + 1.55 * sf) * sunVisibility;
      shadowOpacity = (0.15 + 0.24 * sf) * sunVisibility;

      tmpSkyColor
        .copy(CLOUDY_SKY_COLOR)
        .lerp(GOLDEN_SKY_COLOR, goldenMix * 0.65)
        .lerp(NIGHT_SKY_COLOR, nightFactor);
      tmpGroundColor
        .copy(CLOUDY_GROUND_COLOR)
        .lerp(GOLDEN_GROUND_COLOR, goldenMix * 0.65)
        .lerp(NIGHT_GROUND_COLOR, nightFactor);
      hemiIntensity = THREE.MathUtils.lerp(1.9, 0.85, nightFactor);

      tmpVeilColor.copy(VEIL_NIGHT_COLOR);
      veilOpacity = 0.56 * nightFactor;
      edgesMaterial.opacity = 0.16;
    } else {
      // Clear sunny sky
      nextCastShadow = sunVisibility > 0.05;
      sunIntensity = 2.75 * sunVisibility;
      shadowOpacity = 0.42 * sunVisibility;

      tmpSkyColor
        .copy(DAY_SKY_COLOR)
        .lerp(GOLDEN_SKY_COLOR, goldenMix)
        .lerp(NIGHT_SKY_COLOR, nightFactor);
      tmpGroundColor
        .copy(DAY_GROUND_COLOR)
        .lerp(GOLDEN_GROUND_COLOR, goldenMix)
        .lerp(NIGHT_GROUND_COLOR, nightFactor);
      hemiIntensity = THREE.MathUtils.lerp(1.85, 0.85, nightFactor);

      tmpVeilColor.copy(VEIL_NIGHT_COLOR);
      veilOpacity = 0.56 * nightFactor;
      edgesMaterial.opacity = 0.16;
    }

    sunLight.intensity = sunIntensity;
    sunLight.shadow.intensity = nextCastShadow ? 1 : 0;
    shadowsWanted = nextCastShadow;

    hemiLight.color.copy(tmpSkyColor);
    hemiLight.groundColor.copy(tmpGroundColor);
    hemiLight.intensity = hemiIntensity;

    shadowPlaneMaterial.opacity = shadowOpacity;
    shadowPlane.visible = hasBuildings && nextCastShadow && shadowOpacity > 0.01;

    veilMaterial.color.copy(tmpVeilColor);
    veilMaterial.opacity = veilOpacity;
    veilMesh.visible = veilOpacity > 0.005;

    // Harmonize horizon fade tint with time of day & weather (warm limestone day -> cool slate night)
    fadeUniforms.uHorizonColor.value
      .setHex(0xf6f1e7)
      .lerp(tmpSkyColor, skyCondition === 'night' ? 0.55 : 0.18)
      .lerp(VEIL_NIGHT_COLOR, nightFactor * 0.65);

    updateSunRigPosition();

    if (!nextCastShadow || !hasBuildings) {
      pendingShadowPass = false;
      clearThrottleTimer();
      mapRef?.triggerRepaint();
      return;
    }

    const key = computeSunCacheKey(sun);
    desiredShadowKey = key;

    // 1. Already active shadow map for this exact sun angle
    if (activeShadowKey === key && sunLight.shadow.map !== null) {
      pendingShadowPass = false;
      clearThrottleTimer();
      mapRef?.triggerRepaint();
      return;
    }

    // 2. GPU Shadow-Map LRU Cache HIT -> instant 0 ms swap!
    const cached = shadowCache.get(key);
    if (cached) {
      bindCachedShadow(key, cached);
      mapRef?.triggerRepaint();
      return;
    }

    // 3. GPU Shadow-Map Cache MISS -> throttled non-blocking depth render
    const now = performance.now();
    const elapsed = now - lastShadowRenderTime;
    if (sunLight.shadow.map === null || elapsed >= SHADOW_THROTTLE_MS) {
      pendingShadowPass = true;
      clearThrottleTimer();
    } else if (shadowThrottleTimer === null) {
      const waitMs = Math.max(16, SHADOW_THROTTLE_MS - elapsed);
      shadowThrottleTimer = window.setTimeout(() => {
        shadowThrottleTimer = null;
        if (shadowsWanted && hasBuildings && desiredShadowKey && activeShadowKey !== desiredShadowKey) {
          const lateHit = shadowCache.get(desiredShadowKey);
          if (lateHit) {
            bindCachedShadow(desiredShadowKey, lateHit);
          } else {
            pendingShadowPass = true;
          }
          mapRef?.triggerRepaint();
        }
      }, waitMs);
    }

    mapRef?.triggerRepaint();
  }

  function applyBuildings(pack: BuildingsPack | null): void {
    // Never rebuild static 3D geometry if the exact same building pack is passed again
    if (pack === currentBuildingsPack) return;
    currentBuildingsPack = pack;

    // Shadow maps are tied to the building geometry & shadow camera frustum -> reset GPU shadow cache
    disposeShadowCache();

    const prevGeom = buildingsMesh.geometry;
    const prevEdges = edgesMesh.geometry;

    if (!pack || pack.buildings.length === 0) {
      buildingsMesh.geometry = new THREE.BufferGeometry();
      edgesMesh.geometry = new THREE.BufferGeometry();
      prevGeom.dispose();
      prevEdges.dispose();
      hasBuildings = false;
      buildingsMesh.visible = false;
      edgesMesh.visible = false;
      shadowPlane.visible = false;
      mapRef?.triggerRepaint();
      return;
    }

    const merged = buildMergedBuildingsGeometry(pack);
    if (!merged) {
      buildingsMesh.geometry = new THREE.BufferGeometry();
      edgesMesh.geometry = new THREE.BufferGeometry();
      prevGeom.dispose();
      prevEdges.dispose();
      hasBuildings = false;
      buildingsMesh.visible = false;
      edgesMesh.visible = false;
      shadowPlane.visible = false;
      mapRef?.triggerRepaint();
      return;
    }

    buildingsMesh.geometry = merged.meshGeometry;
    edgesMesh.geometry = merged.edgeGeometry;
    prevGeom.dispose();
    prevEdges.dispose();
    hasBuildings = true;
    buildingsMesh.visible = true;
    edgesMesh.visible = true;

    if (pack.origin) {
      updateModelMatrixFromOrigin(pack.origin.lat, pack.origin.lon);
    }

    const { bounds } = pack;
    const cx = (bounds.minX + bounds.maxX) * 0.5;
    const cz = -((bounds.minY + bounds.maxY) * 0.5);
    const spanX = bounds.maxX - bounds.minX;
    const spanY = bounds.maxY - bounds.minY;
    const circleR = pack.radius ?? Math.max(spanX, spanY) * 0.5;

    applyFocusFraming(cx, cz, circleR);
    lastShadowRenderTime = 0;

    if (currentEnv) {
      applyEnvironment(currentEnv);
    } else {
      mapRef?.triggerRepaint();
    }
  }

  const layer: WebGLSunLayer = {
    id: 'lezarde-webgl-sun',
    type: 'custom',
    renderingMode: '3d',

    onAdd(map, gl) {
      mapRef = map;
      isContextLost = gl.isContextLost();
      canvasEl = map.getCanvas();
      canvasEl.addEventListener('webglcontextlost', handleContextLost);
      canvasEl.addEventListener('webglcontextrestored', handleContextRestored);

      renderer = new THREE.WebGLRenderer({
        canvas: canvasEl,
        context: gl,
        antialias: true,
      });
      renderer.autoClear = false;
      renderer.setPixelRatio(1);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFShadowMap;
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = false;

      const maxTex = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 2048;
      const isCoarse =
        typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
      if (isCoarse || maxTex < 2048) {
        shadowMapSize = SHADOW_MAP_SIZE_MOBILE;
        maxShadowCacheEntries = SHADOW_CACHE_MAX_MOBILE;
        baseTilePoolSize = 36;
      } else {
        shadowMapSize = SHADOW_MAP_SIZE_DESKTOP;
        maxShadowCacheEntries = SHADOW_CACHE_MAX_DESKTOP;
        baseTilePoolSize = 48;
      }
      maxTilePoolSize = Math.max(maxTilePoolSize, baseTilePoolSize);

      disposeShadowCache();
      sunLight.shadow.mapSize.set(shadowMapSize, shadowMapSize);
      updateSunRigPosition();
      if (currentEnv) {
        applyEnvironment(currentEnv);
      } else {
        map.triggerRepaint();
      }
    },

    render(gl, matrixOrOptions) {
      if (!renderer || !hasOrigin || isContextLost || gl.isContextLost()) return;
      if (mapRef && mapRef.getZoom() < 12.2) return;

      const rawMatrix = extractProjectionMatrix(matrixOrOptions as MapLibreRenderArg);
      if (!rawMatrix) return;

      mapMatrix.fromArray(rawMatrix);
      camera.projectionMatrix.copy(mapMatrix).multiply(modelMatrix);

      // Animate smooth center-outward ease-out bloom of newly arrived z=15 tiles (no hard chunk pop!)
      let stillAnimating = false;
      if (animatingReveal) {
        const nowPerf = performance.now();
        for (const entry of tilePool.values()) {
          if (!entry.hasGeom || entry.revealed) continue;
          const elapsed = nowPerf - entry.addedAt - entry.revealDelayMs;
          if (elapsed <= 0) {
            entry.mesh.visible = false;
            entry.edges.visible = false;
            stillAnimating = true;
            continue;
          }
          const rawT = Math.min(1, elapsed / TILE_REVEAL_MS);
          const eased = 1 - (1 - rawT) * (1 - rawT) * (1 - rawT);
          entry.group.scale.y = 0.01 + 0.99 * eased;
          entry.mesh.visible = entry.inRenderRange;
          if (rawT >= 0.35) {
            entry.edges.visible = entry.inRenderRange;
          }
          if (rawT < 1) {
            stillAnimating = true;
          } else {
            entry.group.scale.y = 1;
            entry.revealed = true;
            entry.mesh.visible = entry.inRenderRange;
            entry.edges.visible = entry.inRenderRange;
          }
        }
        animatingReveal = stillAnimating;
        // Once all revealing tiles reach full height (scale.y === 1), rebake shadow map cleanly at full height
        if (!stillAnimating && shadowsWanted && hasBuildings) {
          disposeShadowCache();
          pendingShadowPass = true;
        }
      }

      // Save MapLibre GL state before handing control to Three.js
      const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const prevViewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
      const prevDepthRange = gl.getParameter(gl.DEPTH_RANGE) as Float32Array;
      const prevScissorTest = gl.isEnabled(gl.SCISSOR_TEST);
      const prevPolygonOffset = gl.isEnabled(gl.POLYGON_OFFSET_FILL);

      renderer.resetState();

      // Render a fresh GPU shadow map natively inside renderer.render(scene, camera) ONLY on
      // cache miss when buildings & direct sun are active.
      activeGl = gl;
      activePrevDepthRange = prevDepthRange;

      let renderingCacheMissKey: string | null = null;
      try {
        if (pendingShadowPass && shadowsWanted && hasBuildings && desiredShadowKey) {
          const key = desiredShadowKey;
          const cached = shadowCache.get(key);
          if (cached) {
            bindCachedShadow(key, cached);
            renderer.shadowMap.needsUpdate = false;
          } else {
            renderingCacheMissKey = key;
            sunLight.shadow.map = acquireTargetForRender();
            renderer.shadowMap.needsUpdate = true;
          }
        } else {
          renderer.shadowMap.needsUpdate = false;
        }

        gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
        gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
        gl.depthRange(prevDepthRange[0], prevDepthRange[1]);
        renderer.setViewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
        renderer.render(scene, camera);

        if (renderingCacheMissKey !== null) {
          renderer.shadowMap.needsUpdate = false;
          const renderedTarget = sunLight.shadow.map;
          if (renderedTarget) {
            shadowCache.set(renderingCacheMissKey, {
              target: renderedTarget,
              matrix: sunLight.shadow.matrix.clone(),
            });
            activeShadowKey = renderingCacheMissKey;
          }
          lastShadowRenderTime = performance.now();
          pendingShadowPass = false;
        }
      } catch (err) {
        renderer.shadowMap.needsUpdate = false;
        pendingShadowPass = false;
        // Dispose any orphaned RenderTarget allocated/evicted for this failed pass
        const orphan = sunLight.shadow.map;
        if (orphan) {
          let inCache = false;
          for (const entry of shadowCache.values()) {
            if (entry.target === orphan) {
              inCache = true;
              break;
            }
          }
          if (!inCache) {
            disposeRenderTarget(orphan);
            sunLight.shadow.map = null;
            activeShadowKey = null;
          }
        }
        console.error('[Lézarde WebGL] render failed:', err);
      } finally {
        activeGl = null;
        activePrevDepthRange = null;
      }

      // Restore MapLibre framebuffer, viewport, depthRange, color/depth masks, and scissor state cleanly
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      gl.depthRange(prevDepthRange[0], prevDepthRange[1]);
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      if (prevScissorTest) {
        gl.enable(gl.SCISSOR_TEST);
      } else {
        gl.disable(gl.SCISSOR_TEST);
      }
      if (prevPolygonOffset) {
        gl.enable(gl.POLYGON_OFFSET_FILL);
      } else {
        gl.disable(gl.POLYGON_OFFSET_FILL);
      }

      if (stillAnimating) {
        mapRef?.triggerRepaint();
      }
    },

    onRemove() {
      canvasEl?.removeEventListener('webglcontextlost', handleContextLost);
      canvasEl?.removeEventListener('webglcontextrestored', handleContextRestored);
      canvasEl = null;
      isContextLost = false;
      disposeShadowCache();

      try {
        disposeTilePool();
        buildingsMesh.geometry.dispose();
        buildingsMaterial.dispose();
        edgesMesh.geometry.dispose();
        edgesMaterial.dispose();
        shadowPlaneGeometry.dispose();
        shadowPlaneMaterial.dispose();
        veilGeometry.dispose();
        veilMaterial.dispose();
        renderer?.dispose();
      } catch {
        // Context may already be lost on iOS backgrounding
      }
      renderer = null;
      mapRef = null;
      currentBuildingsPack = null;
    },

    setBuildings(pack) {
      applyBuildings(pack);
    },

    setFocusArea(center, radiusMeters) {
      setFocusArea(center, radiusMeters);
    },

    upsertTile(pack) {
      upsertTile(pack);
    },

    hasTile(tileKey) {
      return tilePool.has(tileKey);
    },

    setEnvironment(params) {
      applyEnvironment(params);
    },
  };

  return layer;
}
