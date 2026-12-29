import {
  BUILDING_HEADER_SIZE,
  type CanopyKind,
  type CompactCanopy,
  type CompactTrees,
  type TileElevationGrid,
} from '../../shared/types';

export interface TileGeometryInput {
  schemaVersion?: number;
  buildings: number[][];
  /** Courtyards: [building index, x0, y0, x1, y1, ...] */
  buildingHoles?: number[][];
  canopies?: CompactCanopy[];
  trees?: CompactTrees;
  elevation?: TileElevationGrid;
}

/**
 * Compact 32 B/instance GPU-ready tree buffers per botanical archetype:
 *  - posRad: Float32x4 [localX, relElevY, localZ, radiusM]
 *  - meta:   Float32x4 [heightM, rotYRad, canopyDensity01, hueTempMinus1To1]
 * Archetypes: 0 = broadleaf, 1 = conifer, 2 = grove clump (dense forest), 3 = columnar (poplar/cypress)
 */
export interface PackedTreeArchetypeBuffers {
  posRad: Float32Array;
  meta: Float32Array;
}

/**
 * Packed 24 B/vertex Transferable tile geometry output:
 *  - position: Float32x3 (12 B, flat local height above ground)
 *  - terrainY: Float32x1 (4 B, terrain elevation delta relative to baseElevM, scaled by uTerrainMix)
 *  - normal:   Int8x4    (4 B, xyz = normalized unit normal, w = per-building seed [-1..1])
 *  - color:    Uint8x4   (4 B, rgb = linear vertex color, a = heightAboveGround / 127.5m)
 */
export interface PackedTileGeometryResult {
  bldgPositions: Float32Array;
  bldgTerrainY: Float32Array;
  bldgNormals: Int8Array;
  bldgColors: Uint8Array;
  edgePositions: Float32Array;
  edgeTerrainY: Float32Array;
  aoPositions: Float32Array;
  aoTerrainY: Float32Array;
  aoAlphas: Float32Array;
  terrainPositions: Float32Array;
  terrainNormals: Int8Array;
  terrainIndices: Uint16Array;
  /** Length 4: [broadleaf, conifer, groveClump, columnar] compact GPU instance buffers */
  treeArchetypes: [
    PackedTreeArchetypeBuffers,
    PackedTreeArchetypeBuffers,
    PackedTreeArchetypeBuffers,
    PackedTreeArchetypeBuffers,
  ];
  baseElevM: number;
  hasRelief: boolean;
  /** Maximum local Y (meters above baseElevM) for tight CPU tile-AABB frustum culling */
  maxTopY: number;
}

interface RGB {
  r: number;
  g: number;
  b: number;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function srgbChannelToLinear(c: number): number {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

function hexToLinearRgb(hex: number): RGB {
  return {
    r: srgbChannelToLinear(((hex >> 16) & 255) / 255),
    g: srgbChannelToLinear(((hex >> 8) & 255) / 255),
    b: srgbChannelToLinear((hex & 255) / 255),
  };
}

function lerpRgb(a: RGB, b: RGB, t: number, out: RGB): RGB {
  out.r = a.r + (b.r - a.r) * t;
  out.g = a.g + (b.g - a.g) * t;
  out.b = a.b + (b.b - a.b) * t;
  return out;
}

function copyRgb(src: RGB, out: RGB): RGB {
  out.r = src.r;
  out.g = src.g;
  out.b = src.b;
  return out;
}

function scaleRgb(c: RGB, s: number): RGB {
  c.r *= s;
  c.g *= s;
  c.b *= s;
  return c;
}

function deterministicHash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

// Warm "Pierre Blonde" architectural palette (linear RGB, matching Three.js ColorManagement)
const STONE_LOW = hexToLinearRgb(0xf4ede1);
const STONE_MID = hexToLinearRgb(0xeadfce);
const STONE_HIGH = hexToLinearRgb(0xddcfba);

const ROOF_DEFAULT_TINT = hexToLinearRgb(0xe5d8c4);
const ROOF_SLATE = hexToLinearRgb(0x637180);
const ROOF_TERRACOTTA = hexToLinearRgb(0xc2815d);
const ROOF_METAL = hexToLinearRgb(0x8d9aa6);
const ROOF_STONE = hexToLinearRgb(0xdfd0b8);

function sampleWallColor(
  height: number,
  wallColorHex: number,
  cx: number,
  cz: number,
  out: RGB
): RGB {
  if (height <= 5) {
    copyRgb(STONE_LOW, out);
  } else if (height <= 14) {
    lerpRgb(STONE_LOW, STONE_MID, (height - 5) / 9, out);
  } else if (height <= 28) {
    lerpRgb(STONE_MID, STONE_HIGH, (height - 14) / 14, out);
  } else {
    copyRgb(STONE_HIGH, out);
  }

  if (wallColorHex > 0) {
    const osmCol = hexToLinearRgb(wallColorHex);
    lerpRgb(out, osmCol, 0.52, out);
  } else {
    const h = deterministicHash(Math.round(cx * 0.5), Math.round(cz * 0.5));
    scaleRgb(out, 0.96 + h * 0.08);
  }
  return out;
}

function sampleRoofColor(
  roofShape: number,
  roofMat: number,
  roofColorHex: number,
  wallColor: RGB,
  cx: number,
  cz: number,
  out: RGB
): RGB {
  if (roofColorHex > 0) {
    const rc = hexToLinearRgb(roofColorHex);
    lerpRgb(rc, ROOF_STONE, 0.22, out);
    return out;
  }

  if (roofMat === 1) {
    copyRgb(ROOF_SLATE, out);
  } else if (roofMat === 2) {
    copyRgb(ROOF_TERRACOTTA, out);
  } else if (roofMat === 3) {
    copyRgb(ROOF_METAL, out);
  } else if (roofMat === 4) {
    copyRgb(ROOF_STONE, out);
  } else if (roofShape > 0) {
    lerpRgb(wallColor, ROOF_TERRACOTTA, 0.28, out);
    scaleRgb(out, 0.95);
  } else {
    const h = deterministicHash(Math.round(cx * 0.5) + 17, Math.round(cz * 0.5) + 31);
    lerpRgb(wallColor, ROOF_DEFAULT_TINT, 0.45, out);
    scaleRgb(out, 0.94 + h * 0.05);
  }
  return out;
}

/**
 * Sample elevation (meters ASL) from a TileElevationGrid at local Three.js (x=East, z=South).
 */
export function sampleElevationGridXZ(
  grid: TileElevationGrid | undefined,
  x: number,
  z: number
): number {
  if (!grid || grid.size < 2 || grid.elevM.length < grid.size * grid.size) return 0;
  const { size, bounds, elevM } = grid;
  const [minX, minY, maxX, maxY] = bounds;
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (spanX <= 1e-3 || spanY <= 1e-3) return grid.baseElevM;

  const localY = -z; // local North meters
  const fx = clamp01((x - minX) / spanX) * (size - 1);
  const fy = clamp01((maxY - localY) / spanY) * (size - 1);

  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(size - 1, x0 + 1);
  const y1 = Math.min(size - 1, y0 + 1);
  const wx = fx - x0;
  const wy = fy - y0;

  const e00 = elevM[y0 * size + x0];
  const e10 = elevM[y0 * size + x1];
  const e01 = elevM[y1 * size + x0];
  const e11 = elevM[y1 * size + x1];

  const top = e00 + (e10 - e00) * wx;
  const bot = e01 + (e11 - e01) * wx;
  return top + (bot - top) * wy;
}

// -----------------------------------------------------------------------------
// Fast, zero-dependency 2D Ear-Clipping Polygon Triangulator
// Input: CCW polygon in (x, y) where y = -z (standard Cartesian CCW)
// -----------------------------------------------------------------------------
function pointInTri2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number
): boolean {
  const c1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const c2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
  const c3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
  return c1 >= -1e-7 && c2 >= -1e-7 && c3 >= -1e-7;
}

function triangulateSimplePolygonXZ(ptsX: number[], ptsZ: number[]): number[] {
  const n = ptsX.length;
  if (n < 3) return [];
  if (n === 3) return [0, 1, 2];

  // Work in standard 2D (x, y = -z)
  const ys = new Array<number>(n);
  for (let i = 0; i < n; i++) ys[i] = -ptsZ[i];

  // Signed area in (x, y)
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area2 += ptsX[i] * ys[j] - ptsX[j] * ys[i];
  }
  if (Math.abs(area2) < 1e-6) return [];

  const idx: number[] = new Array(n);
  if (area2 > 0) {
    for (let i = 0; i < n; i++) idx[i] = i;
  } else {
    for (let i = 0; i < n; i++) idx[i] = n - 1 - i;
  }

  const out: number[] = [];
  let guard = n * n + 8;

  while (idx.length > 3 && guard-- > 0) {
    const m = idx.length;
    let earFound = false;

    for (let i = 0; i < m; i++) {
      const iPrev = idx[(i + m - 1) % m];
      const iCurr = idx[i];
      const iNext = idx[(i + 1) % m];

      const ax = ptsX[iPrev];
      const ay = ys[iPrev];
      const bx = ptsX[iCurr];
      const by = ys[iCurr];
      const cx = ptsX[iNext];
      const cy = ys[iNext];

      const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (cross <= 1e-7) continue; // reflex or collinear

      let hasInside = false;
      for (let k = 0; k < m; k++) {
        const ik = idx[k];
        if (ik === iPrev || ik === iCurr || ik === iNext) continue;
        // Bridges to courtyards visit the same corner twice: a duplicate never blocks an ear
        const kx = ptsX[ik];
        const ky = ys[ik];
        if ((kx === ax && ky === ay) || (kx === bx && ky === by) || (kx === cx && ky === cy)) continue;
        if (pointInTri2D(ptsX[ik], ys[ik], ax, ay, bx, by, cx, cy)) {
          hasInside = true;
          break;
        }
      }

      if (!hasInside) {
        out.push(iPrev, iCurr, iNext);
        idx.splice(i, 1);
        earFound = true;
        break;
      }
    }

    if (!earFound) {
      // Degenerate/self-touching polygon fallback: clip sharpest convex vertex to terminate cleanly
      let bestI = 0;
      let bestCross = -Infinity;
      for (let i = 0; i < m; i++) {
        const a = idx[(i + m - 1) % m];
        const b = idx[i];
        const c = idx[(i + 1) % m];
        const cross = (ptsX[b] - ptsX[a]) * (ys[c] - ys[a]) - (ys[b] - ys[a]) * (ptsX[c] - ptsX[a]);
        if (cross > bestCross) {
          bestCross = cross;
          bestI = i;
        }
      }
      const a = idx[(bestI + m - 1) % m];
      const b = idx[bestI];
      const c = idx[(bestI + 1) % m];
      if (bestCross > 1e-9) out.push(a, b, c);
      idx.splice(bestI, 1);
    }
  }

  if (idx.length === 3) {
    out.push(idx[0], idx[1], idx[2]);
  }
  return out;
}

const LANDMARK_HEIGHT_M = 60;
const AO_SKIRT_WIDTH_M = 2.6;
const AO_SKIRT_MITER_MAX = 1.45;
const AO_SKIRT_FLAT_Y = 0.18;

interface RingXZ {
  x: number[];
  z: number[];
}

function segmentsCross(
  ax: number, az: number, bx: number, bz: number,
  cx: number, cz: number, dx: number, dz: number
): boolean {
  const side = (px: number, pz: number, qx: number, qz: number, rx: number, rz: number) =>
    (qx - px) * (rz - pz) - (qz - pz) * (rx - px);
  return (
    side(ax, az, bx, bz, cx, cz) * side(ax, az, bx, bz, dx, dz) < -1e-9 &&
    side(cx, cz, dx, dz, ax, az) * side(cx, cz, dx, dz, bx, bz) < -1e-9
  );
}

/**
 * Joins courtyards to their outer ring through zero-width bridges, so the plain ear-clipper can
 * triangulate the roof around them. Holes must wind the opposite way of the outer ring.
 */
function bridgeHoles(outer: RingXZ, holes: RingXZ[]): RingXZ {
  let merged: RingXZ = { x: outer.x.slice(), z: outer.z.slice() };
  const pending = holes.slice();
  while (pending.length > 0) {
    let best: { hole: number; m: number; h: number; d: number } | null = null;
    for (let hi = 0; hi < pending.length; hi++) {
      const hole = pending[hi];
      for (let h = 0; h < hole.x.length; h++) {
        for (let m = 0; m < merged.x.length; m++) {
          const d = (merged.x[m] - hole.x[h]) ** 2 + (merged.z[m] - hole.z[h]) ** 2;
          if (best && d >= best.d) continue;
          const isFree = [merged, ...pending].every((ring) => {
            for (let i = 0; i < ring.x.length; i++) {
              const j = (i + 1) % ring.x.length;
              if (segmentsCross(merged.x[m], merged.z[m], hole.x[h], hole.z[h], ring.x[i], ring.z[i], ring.x[j], ring.z[j])) {
                return false;
              }
            }
            return true;
          });
          if (isFree) best = { hole: hi, m, h, d };
        }
      }
    }
    if (!best) break;
    const [hole] = pending.splice(best.hole, 1);
    const splice = (ring: number[], inner: number[], m: number, h: number) => [
      ...ring.slice(0, m + 1),
      ...inner.slice(h),
      ...inner.slice(0, h + 1),
      ...ring.slice(m),
    ];
    merged = {
      x: splice(merged.x, hole.x, best.m, best.h),
      z: splice(merged.z, hole.z, best.m, best.h),
    };
  }
  return merged;
}

/** Open courtyard ring wound so that its façades face the courtyard */
function parseCourtyard(entry: number[]): RingXZ | null {
  const x: number[] = [];
  const z: number[] = [];
  for (let k = 1; k + 1 < entry.length; k += 2) {
    const last = x.length - 1;
    if (last >= 0 && x[last] === entry[k] && z[last] === -entry[k + 1]) continue;
    x.push(entry[k]);
    z.push(-entry[k + 1]);
  }
  if (x.length > 1 && x[0] === x[x.length - 1] && z[0] === z[z.length - 1]) {
    x.pop();
    z.pop();
  }
  if (x.length < 3) return null;
  let area2 = 0;
  for (let i = 0; i < x.length; i++) {
    const j = (i + 1) % x.length;
    area2 += x[i] * z[j] - x[j] * z[i];
  }
  if (area2 < 0) {
    x.reverse();
    z.reverse();
  }
  return { x, z };
}

// -----------------------------------------------------------------------------
// Growable packed buffer writer (24 B/vertex: Float32x3 + Float32x1 + Int8x4 + Uint8x4)
// -----------------------------------------------------------------------------
class PackedMeshBuilder {
  private pos: Float32Array;
  private terrainY: Float32Array;
  private norm: Int8Array;
  private col: Uint8Array;
  private count = 0;
  private cap: number;

  constructor(initialVertices = 2048) {
    this.cap = Math.max(64, initialVertices);
    this.pos = new Float32Array(this.cap * 3);
    this.terrainY = new Float32Array(this.cap);
    this.norm = new Int8Array(this.cap * 4);
    this.col = new Uint8Array(this.cap * 4);
  }

  private ensure(extraVerts: number): void {
    const needed = this.count + extraVerts;
    if (needed <= this.cap) return;
    let nextCap = this.cap;
    while (nextCap < needed) nextCap *= 2;
    const nextPos = new Float32Array(nextCap * 3);
    const nextTerrainY = new Float32Array(nextCap);
    const nextNorm = new Int8Array(nextCap * 4);
    const nextCol = new Uint8Array(nextCap * 4);
    nextPos.set(this.pos.subarray(0, this.count * 3));
    nextTerrainY.set(this.terrainY.subarray(0, this.count));
    nextNorm.set(this.norm.subarray(0, this.count * 4));
    nextCol.set(this.col.subarray(0, this.count * 4));
    this.pos = nextPos;
    this.terrainY = nextTerrainY;
    this.norm = nextNorm;
    this.col = nextCol;
    this.cap = nextCap;
  }

  pushVertex(
    x: number,
    y: number,
    z: number,
    ty: number,
    nxI8: number,
    nyI8: number,
    nzI8: number,
    seedI8: number,
    rU8: number,
    gU8: number,
    bU8: number,
    relHU8: number
  ): void {
    this.ensure(1);
    const p = this.count * 3;
    const q = this.count * 4;
    this.pos[p] = x;
    this.pos[p + 1] = y;
    this.pos[p + 2] = z;
    this.terrainY[this.count] = ty;
    this.norm[q] = nxI8;
    this.norm[q + 1] = nyI8;
    this.norm[q + 2] = nzI8;
    this.norm[q + 3] = seedI8;
    this.col[q] = rU8;
    this.col[q + 1] = gU8;
    this.col[q + 2] = bU8;
    this.col[q + 3] = relHU8;
    this.count++;
  }

  pushTri(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    ty: number,
    r: number,
    g: number,
    b: number,
    seedI8: number,
    relHa: number,
    relHb: number,
    relHc: number,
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
      const tx = bx;
      const ty2 = by;
      const tz = bz;
      const th = relHb;
      bx = cx;
      by = cy;
      bz = cz;
      relHb = relHc;
      cx = tx;
      cy = ty2;
      cz = tz;
      relHc = th;
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }

    const inv = 127 / len;
    const nxI8 = Math.max(-127, Math.min(127, Math.round(nx * inv)));
    const nyI8 = Math.max(-127, Math.min(127, Math.round(ny * inv)));
    const nzI8 = Math.max(-127, Math.min(127, Math.round(nz * inv)));

    const rU8 = Math.max(0, Math.min(255, Math.round(clamp01(r) * 255)));
    const gU8 = Math.max(0, Math.min(255, Math.round(clamp01(g) * 255)));
    const bU8 = Math.max(0, Math.min(255, Math.round(clamp01(b) * 255)));

    const haU8 = Math.max(0, Math.min(255, Math.round(Math.max(0, relHa) * 2)));
    const hbU8 = Math.max(0, Math.min(255, Math.round(Math.max(0, relHb) * 2)));
    const hcU8 = Math.max(0, Math.min(255, Math.round(Math.max(0, relHc) * 2)));

    this.ensure(3);
    this.pushVertex(ax, ay, az, ty, nxI8, nyI8, nzI8, seedI8, rU8, gU8, bU8, haU8);
    this.pushVertex(bx, by, bz, ty, nxI8, nyI8, nzI8, seedI8, rU8, gU8, bU8, hbU8);
    this.pushVertex(cx, cy, cz, ty, nxI8, nyI8, nzI8, seedI8, rU8, gU8, bU8, hcU8);
  }

  pushWallQuad(
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    yBot0: number,
    yBot1: number,
    yTop0: number,
    yTop1: number,
    tyBot: number,
    tyTop: number,
    relBot0: number,
    relBot1: number,
    relTop0: number,
    relTop1: number,
    nx: number,
    nz: number,
    seedI8: number,
    botR: number,
    botG: number,
    botB: number,
    topR: number,
    topG: number,
    topB: number
  ): void {
    const h0 = Math.max(yTop0 - yBot0, yTop0 + tyTop - (yBot0 + tyBot));
    const h1 = Math.max(yTop1 - yBot1, yTop1 + tyTop - (yBot1 + tyBot));
    if (h0 < 0.01 && h1 < 0.01) return;

    const nxI8 = Math.max(-127, Math.min(127, Math.round(nx * 127)));
    const nzI8 = Math.max(-127, Math.min(127, Math.round(nz * 127)));

    const brU8 = Math.max(0, Math.min(255, Math.round(clamp01(botR) * 255)));
    const bgU8 = Math.max(0, Math.min(255, Math.round(clamp01(botG) * 255)));
    const bbU8 = Math.max(0, Math.min(255, Math.round(clamp01(botB) * 255)));

    const trU8 = Math.max(0, Math.min(255, Math.round(clamp01(topR) * 255)));
    const tgU8 = Math.max(0, Math.min(255, Math.round(clamp01(topG) * 255)));
    const tbU8 = Math.max(0, Math.min(255, Math.round(clamp01(topB) * 255)));

    const rb0 = Math.max(0, Math.min(255, Math.round(Math.max(0, relBot0) * 2)));
    const rb1 = Math.max(0, Math.min(255, Math.round(Math.max(0, relBot1) * 2)));
    const rt0 = Math.max(0, Math.min(255, Math.round(Math.max(0, relTop0) * 2)));
    const rt1 = Math.max(0, Math.min(255, Math.round(Math.max(0, relTop1) * 2)));

    if (h1 >= 0.01) {
      this.ensure(3);
      this.pushVertex(x0, yBot0, z0, tyBot, nxI8, 0, nzI8, seedI8, brU8, bgU8, bbU8, rb0);
      this.pushVertex(x1, yBot1, z1, tyBot, nxI8, 0, nzI8, seedI8, brU8, bgU8, bbU8, rb1);
      this.pushVertex(x1, yTop1, z1, tyTop, nxI8, 0, nzI8, seedI8, trU8, tgU8, tbU8, rt1);
    }
    if (h0 >= 0.01) {
      this.ensure(3);
      this.pushVertex(x0, yBot0, z0, tyBot, nxI8, 0, nzI8, seedI8, brU8, bgU8, bbU8, rb0);
      this.pushVertex(x1, yTop1, z1, tyTop, nxI8, 0, nzI8, seedI8, trU8, tgU8, tbU8, rt1);
      this.pushVertex(x0, yTop0, z0, tyTop, nxI8, 0, nzI8, seedI8, trU8, tgU8, tbU8, rt0);
    }
  }

  finish(): { positions: Float32Array; terrainY: Float32Array; normals: Int8Array; colors: Uint8Array } {
    if (this.count === 0) {
      return {
        positions: new Float32Array(0),
        terrainY: new Float32Array(0),
        normals: new Int8Array(0),
        colors: new Uint8Array(0),
      };
    }
    return {
      positions: this.pos.slice(0, this.count * 3),
      terrainY: this.terrainY.slice(0, this.count),
      normals: this.norm.slice(0, this.count * 4),
      colors: this.col.slice(0, this.count * 4),
    };
  }
}

function computeRidgeAxis(
  ptsX: number[],
  ptsZ: number[],
  roofDirDeg: number
): { ux: number; uz: number; vx: number; vz: number } {
  let ux = 1;
  let uz = 0;

  if (roofDirDeg >= 0) {
    const rad = (roofDirDeg * Math.PI) / 180;
    const slopeX = Math.sin(rad);
    const slopeZ = -Math.cos(rad);
    ux = -slopeZ;
    uz = slopeX;
  } else {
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
      const tmp = ux;
      ux = -uz;
      uz = tmp;
    }
  }

  const vx = -uz;
  const vz = ux;
  return { ux, uz, vx, vz };
}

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
  builder: PackedMeshBuilder,
  polyX: number[],
  polyZ: number[],
  heightAt: (x: number, z: number) => number,
  relHeightAt: (x: number, z: number) => number,
  ty: number,
  r: number,
  g: number,
  b: number,
  seedI8: number,
  forceDownward = false
): void {
  const n = polyX.length;
  if (n < 3) return;
  const tris = triangulateSimplePolygonXZ(polyX, polyZ);
  for (let t = 0; t + 2 < tris.length; t += 3) {
    const ia = tris[t];
    const ib = tris[t + 1];
    const ic = tris[t + 2];
    const ax = polyX[ia];
    const az = polyZ[ia];
    const ay = heightAt(ax, az);
    const bx = polyX[ib];
    const bz = polyZ[ib];
    const by = heightAt(bx, bz);
    const cx = polyX[ic];
    const cz = polyZ[ic];
    const cy = heightAt(cx, cz);

    const ra = relHeightAt(ax, az);
    const rb = relHeightAt(bx, bz);
    const rc = relHeightAt(cx, cz);

    if (forceDownward) {
      builder.pushTri(ax, ay, az, cx, cy, cz, bx, by, bz, ty, r, g, b, seedI8, ra, rc, rb, false);
    } else {
      builder.pushTri(ax, ay, az, bx, by, bz, cx, cy, cz, ty, r, g, b, seedI8, ra, rb, rc, true);
    }
  }
}

function buildBuildingsPacked(
  input: TileGeometryInput,
  baseElevM: number,
  hasRelief: boolean
): {
  bldgPositions: Float32Array;
  bldgTerrainY: Float32Array;
  bldgNormals: Int8Array;
  bldgColors: Uint8Array;
  edgePositions: Float32Array;
  edgeTerrainY: Float32Array;
  aoPositions: Float32Array;
  aoTerrainY: Float32Array;
  aoAlphas: Float32Array;
} {
  const { buildings, elevation } = input;
  if (!buildings || buildings.length === 0) {
    return {
      bldgPositions: new Float32Array(0),
      bldgTerrainY: new Float32Array(0),
      bldgNormals: new Int8Array(0),
      bldgColors: new Uint8Array(0),
      edgePositions: new Float32Array(0),
      edgeTerrainY: new Float32Array(0),
      aoPositions: new Float32Array(0),
      aoTerrainY: new Float32Array(0),
      aoAlphas: new Float32Array(0),
    };
  }

  const builder = new PackedMeshBuilder(Math.max(1024, buildings.length * 18));
  const edgePositions: number[] = [];
  const edgeTerrainY: number[] = [];
  const aoPositions: number[] = [];
  const aoTerrainY: number[] = [];
  const aoAlphas: number[] = [];

  const wallCol: RGB = { r: 0, g: 0, b: 0 };
  const roofCol: RGB = { r: 0, g: 0, b: 0 };
  const ptsX: number[] = [];
  const ptsZ: number[] = [];

  const courtyardsByBuilding = new Map<number, RingXZ[]>();
  for (const entry of input.buildingHoles ?? []) {
    const ring = parseCourtyard(entry);
    if (!ring) continue;
    const list = courtyardsByBuilding.get(entry[0]);
    if (list) list.push(ring);
    else courtyardsByBuilding.set(entry[0], [ring]);
  }

  const isV2 = input.schemaVersion === 2;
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

    const bldgArea = Math.abs(area2) * 0.5;
    const centroidX = cxSum / (3 * area2);
    const centroidZ = czSum / (3 * area2);

    // Normalize winding to CCW-from-above (area2 < 0 because +Z points South)
    if (area2 > 0) {
      ptsX.reverse();
      ptsZ.reverse();
    }

    // Terrain relief alignment (relative to tile baseElevM):
    // - Keep position.y flat (0..h) so toggling 3D <-> 3D+ only changes uTerrainMix in the vertex shader!
    // - Store terrain delta in aTerrainY: centroidRelY for upper/elevated verts, minCornerRelY - 2.5m for ground foundations
    const centroidRelY = hasRelief ? sampleElevationGridXZ(elevation, centroidX, centroidZ) - baseElevM : 0;
    let minCornerRelY = centroidRelY;
    const cornerGroundRelY: number[] | null = hasRelief ? new Array(n) : null;
    if (hasRelief && cornerGroundRelY) {
      for (let i = 0; i < n; i++) {
        const ey = sampleElevationGridXZ(elevation, ptsX[i], ptsZ[i]) - baseElevM;
        cornerGroundRelY[i] = ey;
        if (ey < minCornerRelY) minCornerRelY = ey;
      }
    }

    const flatBotY = minH > 0.1 ? minH : 0;
    const botTerrainY = minH > 0.1 ? centroidRelY : hasRelief ? minCornerRelY - 2.5 : 0;
    const foundationY = flatBotY + botTerrainY;
    const eaveY = centroidRelY + eaveH;

    const seed01 = deterministicHash(Math.round(centroidX * 0.5) + 7, Math.round(centroidZ * 0.5) + 13);
    // Encode 4 architectural profiles into Int8 aBldgMeta (normalized -1..+1, 0 extra vertex bytes):
    //   Band 0 (-127,      < -0.78)      : Windowless (landmarks/spires/domes, annexes, large low sheds)
    //   Band 1 (-92..-40,  -0.78..-0.26) : Houses & pavilions
    //   Band 2 (-30..+42,  -0.26..+0.38) : Classic urban / town buildings
    //   Band 3 (+52..+120, >= +0.38)     : Modern / tall blocks
    const isWindowless =
      roofShape === 1 ||
      roofShape === 4 ||
      h > LANDMARK_HEIGHT_M ||
      eaveH < 4.8 ||
      (eaveH <= 11.0 && bldgArea > 750);
    const isHouse = !isWindowless && eaveH <= 9.5 && (bldgArea < 240 || roofShape > 0);
    const isClassicUrban =
      !isWindowless && !isHouse && eaveH <= 22.0 && !(roofShape === 0 && bldgArea > 550);
    const seedI8 = isWindowless
      ? -127
      : isHouse
        ? Math.round(-92 + seed01 * 52)
        : isClassicUrban
          ? Math.round(-30 + seed01 * 72)
          : Math.round(52 + seed01 * 68);

    sampleWallColor(h, wallColorHex, centroidX, centroidZ, wallCol);
    sampleRoofColor(roofShape, roofMat, roofColorHex, wallCol, centroidX, centroidZ, roofCol);

    const wallTopR = wallCol.r * 0.99;
    const wallTopG = wallCol.g * 0.99;
    const wallTopB = wallCol.b * 0.99;

    const wallBotR = wallCol.r * 0.9;
    const wallBotG = wallCol.g * 0.9;
    const wallBotB = wallCol.b * 0.9;

    const roofR = Math.min(1, roofCol.r * 1.02);
    const roofG = Math.min(1, roofCol.g * 1.02);
    const roofB = Math.min(1, roofCol.b * 1.02);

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
      const nx = -dz / edgeLen;
      const nz = dx / edgeLen;
      edgeNormalsX[i] = nx;
      edgeNormalsZ[i] = nz;

      if (eaveY - foundationY >= 0.05 || eaveH - flatBotY >= 0.05) {
        const g0 = cornerGroundRelY ? cornerGroundRelY[i] : 0;
        const g1 = cornerGroundRelY ? cornerGroundRelY[j] : 0;
        const relBot0 = minH > 0.1 ? minH : Math.max(0, foundationY - g0);
        const relBot1 = minH > 0.1 ? minH : Math.max(0, foundationY - g1);
        const relTop0 = Math.max(0, eaveY - g0);
        const relTop1 = Math.max(0, eaveY - g1);

        const wallSeedI8 = isHouse && edgeLen < 4.5 ? -127 : seedI8;

        builder.pushWallQuad(
          ptsX[i],
          ptsZ[i],
          ptsX[j],
          ptsZ[j],
          flatBotY,
          flatBotY,
          eaveH,
          eaveH,
          botTerrainY,
          centroidRelY,
          relBot0,
          relBot1,
          relTop0,
          relTop1,
          nx,
          nz,
          wallSeedI8,
          wallBotR,
          wallBotG,
          wallBotB,
          wallTopR,
          wallTopG,
          wallTopB
        );
      }

      edgePositions.push(ptsX[i], eaveH + 0.03, ptsZ[i], ptsX[j], eaveH + 0.03, ptsZ[j]);
      edgeTerrainY.push(centroidRelY, centroidRelY);
    }

    // Local contact-AO ground skirt for grounded buildings
    if (minH <= 0.2 && eaveH >= 2.5) {
      const ox: number[] = new Array(n);
      const oz: number[] = new Array(n);
      const outerGroundRelY: number[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const prev = (i + n - 1) % n;
        const n0x = edgeNormalsX[prev];
        const n0z = edgeNormalsZ[prev];
        const n1x = edgeNormalsX[i];
        const n1z = edgeNormalsZ[i];
        const has0 = n0x !== 0 || n0z !== 0;
        const has1 = n1x !== 0 || n1z !== 0;

        let dxOff = 0;
        let dzOff = 0;
        if (has0 && has1) {
          const mx = n0x + n1x;
          const mz = n0z + n1z;
          const mLen = Math.hypot(mx, mz);
          if (mLen > 1e-4) {
            const miterScale = Math.min(AO_SKIRT_MITER_MAX, 2 / mLen);
            const scale = (AO_SKIRT_WIDTH_M * miterScale) / mLen;
            dxOff = mx * scale;
            dzOff = mz * scale;
          } else {
            dxOff = n1x * AO_SKIRT_WIDTH_M;
            dzOff = n1z * AO_SKIRT_WIDTH_M;
          }
        } else if (has1) {
          dxOff = n1x * AO_SKIRT_WIDTH_M;
          dzOff = n1z * AO_SKIRT_WIDTH_M;
        } else if (has0) {
          dxOff = n0x * AO_SKIRT_WIDTH_M;
          dzOff = n0z * AO_SKIRT_WIDTH_M;
        }

        ox[i] = dxOff;
        oz[i] = dzOff;
        outerGroundRelY[i] = hasRelief
          ? sampleElevationGridXZ(elevation, ptsX[i] + dxOff, ptsZ[i] + dzOff) - baseElevM
          : 0;
      }

      for (let i = 0; i < n; i++) {
        if (edgeNormalsX[i] === 0 && edgeNormalsZ[i] === 0) continue;
        const j = (i + 1) % n;
        const ax = ptsX[i];
        const az = ptsZ[i];
        const bx = ptsX[j];
        const bz = ptsZ[j];
        const cx = bx + ox[j];
        const cz = bz + oz[j];
        const dx = ax + ox[i];
        const dz = az + oz[i];

        const tyA = cornerGroundRelY ? cornerGroundRelY[i] : 0;
        const tyB = cornerGroundRelY ? cornerGroundRelY[j] : 0;
        const tyC = outerGroundRelY[j];
        const tyD = outerGroundRelY[i];

        // Upward-facing (+Y normal) ground quad: (A, D, C) and (A, C, B)
        aoPositions.push(
          ax, AO_SKIRT_FLAT_Y, az,
          dx, AO_SKIRT_FLAT_Y, dz,
          cx, AO_SKIRT_FLAT_Y, cz,
          ax, AO_SKIRT_FLAT_Y, az,
          cx, AO_SKIRT_FLAT_Y, cz,
          bx, AO_SKIRT_FLAT_Y, bz
        );
        aoTerrainY.push(tyA, tyD, tyC, tyA, tyC, tyB);
        aoAlphas.push(1.0, 0.0, 0.0, 1.0, 0.0, 1.0);
      }
    }

    const courtyards = roofShape === 0 ? courtyardsByBuilding.get(bIdx) : undefined;
    for (const { x: hx, z: hz } of courtyards ?? []) {
      for (let i = 0; i < hx.length; i++) {
        const j = (i + 1) % hx.length;
        const dx = hx[j] - hx[i];
        const dz = hz[j] - hz[i];
        const len = Math.hypot(dx, dz);
        if (len < 1e-4) continue;
        const relTop = Math.max(0, eaveY - minCornerRelY);
        builder.pushWallQuad(
          hx[i], hz[i], hx[j], hz[j],
          flatBotY, flatBotY, eaveH, eaveH,
          botTerrainY, centroidRelY,
          minH, minH, relTop, relTop,
          -dz / len, dx / len, seedI8,
          wallBotR, wallBotG, wallBotB,
          wallTopR, wallTopG, wallTopB
        );
        edgePositions.push(hx[i], eaveH + 0.03, hz[i], hx[j], eaveH + 0.03, hz[j]);
        edgeTerrainY.push(centroidRelY, centroidRelY);
      }
    }
    const capRing: RingXZ = courtyards ? bridgeHoles({ x: ptsX, z: ptsZ }, courtyards) : { x: ptsX, z: ptsZ };

    if (eaveH - minH >= 2.5) {
      for (let i = 0; i < n; i++) {
        const prev = (i + n - 1) % n;
        const dot = edgeNormalsX[prev] * edgeNormalsX[i] + edgeNormalsZ[prev] * edgeNormalsZ[i];
        if (dot < 0.74) {
          const cornerBotTerrainY =
            minH > 0.1 ? centroidRelY : cornerGroundRelY ? Math.max(botTerrainY, cornerGroundRelY[i]) : 0;
          edgePositions.push(ptsX[i], flatBotY, ptsZ[i], ptsX[i], eaveH, ptsZ[i]);
          edgeTerrainY.push(cornerBotTerrainY, centroidRelY);
        }
      }
    }

    if (minH > 0.2) {
      triangulateAndPushSlopedCap(
        builder,
        capRing.x,
        capRing.z,
        () => minH,
        () => minH,
        centroidRelY,
        wallBotR * 0.9,
        wallBotG * 0.9,
        wallBotB * 0.9,
        seedI8,
        true
      );
    }

    // 2. True LoD2 Roof Geometry
    if (roofShape === 1 && roofH > 0.2) {
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        builder.pushTri(
          ptsX[i],
          eaveH,
          ptsZ[i],
          ptsX[j],
          eaveH,
          ptsZ[j],
          centroidX,
          h,
          centroidZ,
          centroidRelY,
          roofR,
          roofG,
          roofB,
          seedI8,
          eaveH,
          eaveH,
          h,
          true
        );

        const prev = (i + n - 1) % n;
        const dot = edgeNormalsX[prev] * edgeNormalsX[i] + edgeNormalsZ[prev] * edgeNormalsZ[i];
        if (dot < 0.84) {
          edgePositions.push(ptsX[i], eaveH, ptsZ[i], centroidX, h, centroidZ);
          edgeTerrainY.push(centroidRelY, centroidRelY);
        }
      }
    } else if (roofShape === 2 && roofH > 0.2) {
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

      const relHeightAt = (x: number, z: number) => {
        const v = x * vx + z * vz;
        return eaveH + roofH * Math.max(0, 1 - Math.abs(v - vMid) / vHalf);
      };

      const sideA = clipPolygonHalfPlane(ptsX, ptsZ, vx, vz, vMid, -1);
      const sideB = clipPolygonHalfPlane(ptsX, ptsZ, vx, vz, vMid, 1);

      triangulateAndPushSlopedCap(builder, sideA.x, sideA.z, relHeightAt, relHeightAt, centroidRelY, roofR, roofG, roofB, seedI8);
      triangulateAndPushSlopedCap(builder, sideB.x, sideB.z, relHeightAt, relHeightAt, centroidRelY, roofR, roofG, roofB, seedI8);

      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ax = ptsX[i];
        const az = ptsZ[i];
        const bx = ptsX[j];
        const bz = ptsZ[j];
        const va = ax * vx + az * vz - vMid;
        const vb = bx * vx + bz * vz - vMid;
        const rha = relHeightAt(ax, az);
        const rhb = relHeightAt(bx, bz);
        const nx = edgeNormalsX[i];
        const nz = edgeNormalsZ[i];
        const gableSeedI8 = isHouse && Math.hypot(bx - ax, bz - az) < 4.5 ? -127 : seedI8;

        if ((va < -1e-4 && vb > 1e-4) || (va > 1e-4 && vb < -1e-4)) {
          const t = va / (va - vb);
          const mx = ax + (bx - ax) * t;
          const mz = az + (bz - az) * t;
          builder.pushWallQuad(
            ax,
            az,
            mx,
            mz,
            eaveH,
            eaveH,
            rha,
            h,
            centroidRelY,
            centroidRelY,
            eaveH,
            eaveH,
            rha,
            h,
            nx,
            nz,
            gableSeedI8,
            wallTopR,
            wallTopG,
            wallTopB,
            wallTopR,
            wallTopG,
            wallTopB
          );
          builder.pushWallQuad(
            mx,
            mz,
            bx,
            bz,
            eaveH,
            eaveH,
            h,
            rhb,
            centroidRelY,
            centroidRelY,
            eaveH,
            eaveH,
            h,
            rhb,
            nx,
            nz,
            gableSeedI8,
            wallTopR,
            wallTopG,
            wallTopB,
            wallTopR,
            wallTopG,
            wallTopB
          );
        } else if (rha > eaveH + 0.05 || rhb > eaveH + 0.05) {
          builder.pushWallQuad(
            ax,
            az,
            bx,
            bz,
            eaveH,
            eaveH,
            rha,
            rhb,
            centroidRelY,
            centroidRelY,
            eaveH,
            eaveH,
            rha,
            rhb,
            nx,
            nz,
            gableSeedI8,
            wallTopR,
            wallTopG,
            wallTopB,
            wallTopR,
            wallTopG,
            wallTopB
          );
        }
      }

      const rx0 = uMin * ux + vMid * vx;
      const rz0 = uMin * uz + vMid * vz;
      const rx1 = uMax * ux + vMid * vx;
      const rz1 = uMax * uz + vMid * vz;
      edgePositions.push(rx0, h + 0.04, rz0, rx1, h + 0.04, rz1);
      edgeTerrainY.push(centroidRelY, centroidRelY);
    } else if (roofShape === 3 && roofH > 0.2) {
      // True ridge-line hipped roof for compact/near-rectangular footprints; inset fallback for complex shapes
      const { ux, uz, vx, vz } = computeRidgeAxis(ptsX, ptsZ, roofDirDeg);
      let uMin = Infinity;
      let uMax = -Infinity;
      let vMin = Infinity;
      let vMax = -Infinity;
      for (let i = 0; i < n; i++) {
        const u = ptsX[i] * ux + ptsZ[i] * uz;
        const v = ptsX[i] * vx + ptsZ[i] * vz;
        if (u < uMin) uMin = u;
        if (u > uMax) uMax = u;
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      }
      const uSpan = uMax - uMin;
      const vSpan = vMax - vMin;
      const vMid = (vMin + vMax) * 0.5;
      const uMid = (uMin + uMax) * 0.5;

      // Check simple convexity so ridge projection never self-intersects on L/U-shaped footprints
      let isConvex = n <= 8;
      if (isConvex) {
        for (let i = 0; i < n; i++) {
          const ax = ptsX[i];
          const az = ptsZ[i];
          const bx = ptsX[(i + 1) % n];
          const bz = ptsZ[(i + 1) % n];
          const cx = ptsX[(i + 2) % n];
          const cz = ptsZ[(i + 2) % n];
          const cross = (bx - ax) * (cz - bz) - (bz - az) * (cx - bx);
          // CCW-from-above in +X East, +Z South means cross <= 0
          if (cross > 0.25) {
            isConvex = false;
            break;
          }
        }
      }

      if (isConvex && uSpan > 1.0 && vSpan > 1.0) {
        const hipInset = Math.min(uSpan * 0.45, vSpan * 0.48);
        const rU0 = uMin + hipInset;
        const rU1 = uMax - hipInset;
        const hasRidgeSeg = rU1 - rU0 > 0.35;
        const r0x = (hasRidgeSeg ? rU0 : uMid) * ux + vMid * vx;
        const r0z = (hasRidgeSeg ? rU0 : uMid) * uz + vMid * vz;
        const r1x = (hasRidgeSeg ? rU1 : uMid) * ux + vMid * vx;
        const r1z = (hasRidgeSeg ? rU1 : uMid) * uz + vMid * vz;

        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          if (!hasRidgeSeg) {
            builder.pushTri(
              ptsX[i],
              eaveH,
              ptsZ[i],
              ptsX[j],
              eaveH,
              ptsZ[j],
              r0x,
              h,
              r0z,
              centroidRelY,
              roofR,
              roofG,
              roofB,
              seedI8,
              eaveH,
              eaveH,
              h,
              true
            );
          } else {
            const ui = ptsX[i] * ux + ptsZ[i] * uz;
            const uj = ptsX[j] * ux + ptsZ[j] * uz;
            const ri = ui <= uMid ? 0 : 1;
            const rj = uj <= uMid ? 0 : 1;
            const rix = ri === 0 ? r0x : r1x;
            const riz = ri === 0 ? r0z : r1z;
            const rjx = rj === 0 ? r0x : r1x;
            const rjz = rj === 0 ? r0z : r1z;
            if (ri === rj) {
              builder.pushTri(
                ptsX[i],
                eaveH,
                ptsZ[i],
                ptsX[j],
                eaveH,
                ptsZ[j],
                rix,
                h,
                riz,
                centroidRelY,
                roofR,
                roofG,
                roofB,
                seedI8,
                eaveH,
                eaveH,
                h,
                true
              );
            } else {
              builder.pushTri(
                ptsX[i],
                eaveH,
                ptsZ[i],
                ptsX[j],
                eaveH,
                ptsZ[j],
                rjx,
                h,
                rjz,
                centroidRelY,
                roofR,
                roofG,
                roofB,
                seedI8,
                eaveH,
                eaveH,
                h,
                true
              );
              builder.pushTri(
                ptsX[i],
                eaveH,
                ptsZ[i],
                rjx,
                h,
                rjz,
                rix,
                h,
                riz,
                centroidRelY,
                roofR,
                roofG,
                roofB,
                seedI8,
                eaveH,
                h,
                h,
                true
              );
            }
          }
        }
        if (hasRidgeSeg) {
          edgePositions.push(r0x, h + 0.04, r0z, r1x, h + 0.04, r1z);
          edgeTerrainY.push(centroidRelY, centroidRelY);
        }
      } else {
        // Concave / complex polygon fallback: tight inset hipped cap
        const inset = 0.72;
        const innerX: number[] = new Array(n);
        const innerZ: number[] = new Array(n);
        for (let i = 0; i < n; i++) {
          innerX[i] = ptsX[i] + (centroidX - ptsX[i]) * inset;
          innerZ[i] = ptsZ[i] + (centroidZ - ptsZ[i]) * inset;
        }
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          builder.pushTri(
            ptsX[i],
            eaveH,
            ptsZ[i],
            ptsX[j],
            eaveH,
            ptsZ[j],
            innerX[j],
            h,
            innerZ[j],
            centroidRelY,
            roofR,
            roofG,
            roofB,
            seedI8,
            eaveH,
            eaveH,
            h,
            true
          );
          builder.pushTri(
            ptsX[i],
            eaveH,
            ptsZ[i],
            innerX[j],
            h,
            innerZ[j],
            innerX[i],
            h,
            innerZ[i],
            centroidRelY,
            roofR,
            roofG,
            roofB,
            seedI8,
            eaveH,
            h,
            h,
            true
          );
        }
        triangulateAndPushSlopedCap(
          builder,
          innerX,
          innerZ,
          () => h,
          () => h,
          centroidRelY,
          roofR * 0.96,
          roofG * 0.96,
          roofB * 0.96,
          seedI8
        );
      }
    } else if (roofShape === 6 && roofH > 0.2) {
      const inset = 0.22;
      const innerX: number[] = new Array(n);
      const innerZ: number[] = new Array(n);
      for (let i = 0; i < n; i++) {
        innerX[i] = ptsX[i] + (centroidX - ptsX[i]) * inset;
        innerZ[i] = ptsZ[i] + (centroidZ - ptsZ[i]) * inset;
      }

      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        builder.pushTri(
          ptsX[i],
          eaveH,
          ptsZ[i],
          ptsX[j],
          eaveH,
          ptsZ[j],
          innerX[j],
          h,
          innerZ[j],
          centroidRelY,
          roofR,
          roofG,
          roofB,
          seedI8,
          eaveH,
          eaveH,
          h,
          true
        );
        builder.pushTri(
          ptsX[i],
          eaveH,
          ptsZ[i],
          innerX[j],
          h,
          innerZ[j],
          innerX[i],
          h,
          innerZ[i],
          centroidRelY,
          roofR,
          roofG,
          roofB,
          seedI8,
          eaveH,
          h,
          h,
          true
        );
        edgePositions.push(innerX[i], h + 0.03, innerZ[i], innerX[j], h + 0.03, innerZ[j]);
        edgeTerrainY.push(centroidRelY, centroidRelY);
      }

      triangulateAndPushSlopedCap(
        builder,
        innerX,
        innerZ,
        () => h,
        () => h,
        centroidRelY,
        roofR * 0.96,
        roofG * 0.96,
        roofB * 0.96,
        seedI8
      );
    } else if (roofShape === 4 && roofH > 0.2) {
      const rings = 4;
      let prevX = ptsX;
      let prevZ = ptsZ;
      let prevRel = eaveH;

      for (let step = 1; step <= rings; step++) {
        const frac = step / rings;
        const theta = frac * (Math.PI * 0.5);
        const scale = Math.cos(theta);
        const nextRel = eaveH + roofH * Math.sin(theta);

        if (step === rings) {
          for (let i = 0; i < n; i++) {
            const j = (i + 1) % n;
            builder.pushTri(
              prevX[i],
              prevRel,
              prevZ[i],
              prevX[j],
              prevRel,
              prevZ[j],
              centroidX,
              h,
              centroidZ,
              centroidRelY,
              roofR,
              roofG,
              roofB,
              seedI8,
              prevRel,
              prevRel,
              h,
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
            builder.pushTri(
              prevX[i],
              prevRel,
              prevZ[i],
              prevX[j],
              prevRel,
              prevZ[j],
              nextX[j],
              nextRel,
              nextZ[j],
              centroidRelY,
              roofR,
              roofG,
              roofB,
              seedI8,
              prevRel,
              prevRel,
              nextRel,
              true
            );
            builder.pushTri(
              prevX[i],
              prevRel,
              prevZ[i],
              nextX[j],
              nextRel,
              nextZ[j],
              nextX[i],
              nextRel,
              nextZ[i],
              centroidRelY,
              roofR,
              roofG,
              roofB,
              seedI8,
              prevRel,
              nextRel,
              nextRel,
              true
            );
          }
          prevX = nextX;
          prevZ = nextZ;
          prevRel = nextRel;
        }
      }
    } else if (roofShape === 5 && roofH > 0.2) {
      const { vx, vz } = computeRidgeAxis(ptsX, ptsZ, roofDirDeg);
      let vMin = Infinity;
      let vMax = -Infinity;
      for (let i = 0; i < n; i++) {
        const v = ptsX[i] * vx + ptsZ[i] * vz;
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      }
      const vSpan = Math.max(0.25, vMax - vMin);
      const relHeightAt = (x: number, z: number) =>
        eaveH + roofH * clamp01((x * vx + z * vz - vMin) / vSpan);

      triangulateAndPushSlopedCap(builder, ptsX, ptsZ, relHeightAt, relHeightAt, centroidRelY, roofR, roofG, roofB, seedI8);
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const rha = relHeightAt(ptsX[i], ptsZ[i]);
        const rhb = relHeightAt(ptsX[j], ptsZ[j]);
        if (rha > eaveH + 0.05 || rhb > eaveH + 0.05) {
          builder.pushWallQuad(
            ptsX[i],
            ptsZ[i],
            ptsX[j],
            ptsZ[j],
            eaveH,
            eaveH,
            rha,
            rhb,
            centroidRelY,
            centroidRelY,
            eaveH,
            eaveH,
            rha,
            rhb,
            edgeNormalsX[i],
            edgeNormalsZ[i],
            seedI8,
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
      const relHeightAt = (x: number, z: number) => {
        const t = Math.min(1, Math.abs(x * vx + z * vz - vMid) / vHalf);
        return eaveH + roofH * Math.sqrt(Math.max(0, 1 - t * t));
      };

      const cuts = [vMin + vHalf * 0.5, vMid, vMax - vHalf * 0.5];
      let remX = ptsX;
      let remZ = ptsZ;
      for (const c of cuts) {
        const left = clipPolygonHalfPlane(remX, remZ, vx, vz, c, -1);
        triangulateAndPushSlopedCap(builder, left.x, left.z, relHeightAt, relHeightAt, centroidRelY, roofR, roofG, roofB, seedI8);
        const right = clipPolygonHalfPlane(remX, remZ, vx, vz, c, 1);
        remX = right.x;
        remZ = right.z;
      }
      triangulateAndPushSlopedCap(builder, remX, remZ, relHeightAt, relHeightAt, centroidRelY, roofR, roofG, roofB, seedI8);

      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const rha = relHeightAt(ptsX[i], ptsZ[i]);
        const rhb = relHeightAt(ptsX[j], ptsZ[j]);
        if (rha > eaveH + 0.05 || rhb > eaveH + 0.05) {
          builder.pushWallQuad(
            ptsX[i],
            ptsZ[i],
            ptsX[j],
            ptsZ[j],
            eaveH,
            eaveH,
            rha,
            rhb,
            centroidRelY,
            centroidRelY,
            eaveH,
            eaveH,
            rha,
            rhb,
            edgeNormalsX[i],
            edgeNormalsZ[i],
            seedI8,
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
      triangulateAndPushSlopedCap(
        builder,
        capRing.x,
        capRing.z,
        () => h,
        () => h,
        centroidRelY,
        roofR,
        roofG,
        roofB,
        seedI8
      );
    }
  }

  const packed = builder.finish();
  return {
    bldgPositions: packed.positions,
    bldgTerrainY: packed.terrainY,
    bldgNormals: packed.normals,
    bldgColors: packed.colors,
    edgePositions: edgePositions.length > 0 ? new Float32Array(edgePositions) : new Float32Array(0),
    edgeTerrainY: edgeTerrainY.length > 0 ? new Float32Array(edgeTerrainY) : new Float32Array(0),
    aoPositions: aoPositions.length > 0 ? new Float32Array(aoPositions) : new Float32Array(0),
    aoTerrainY: aoTerrainY.length > 0 ? new Float32Array(aoTerrainY) : new Float32Array(0),
    aoAlphas: aoAlphas.length > 0 ? new Float32Array(aoAlphas) : new Float32Array(0),
  };
}

function pointInRingXZ(x: number, z: number, ringX: number[], ringZ: number[]): boolean {
  let inside = false;
  const n = ringX.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ringX[i];
    const zi = ringZ[i];
    const xj = ringX[j];
    const zj = ringZ[j];
    const intersect = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function valueNoise2D(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = deterministicHash(ix, iz);
  const b = deterministicHash(ix + 1, iz);
  const c = deterministicHash(ix, iz + 1);
  const d = deterministicHash(ix + 1, iz + 1);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm2D(x: number, z: number): number {
  return valueNoise2D(x, z) * 0.65 + valueNoise2D(x * 2.03 + 17.3, z * 2.03 + 31.7) * 0.35;
}

/**
 * Populates forest/wood & park polygons with organic jittered hexagonal groves of low-poly 3D trees
 * (Apple Maps 3D maquette style: casts realistic canopy shadows while keeping forest paths,
 * clearings, ponds, and terrain relief clearly readable beneath the treetops).
 */
function populateCanopyTrees(
  canopies: CompactCanopy[] | undefined,
  elevation: TileElevationGrid | undefined,
  baseElevM: number,
  useRelief: boolean,
  outTrees: number[]
): void {
  if (!canopies || canopies.length === 0) return;

  const MAX_CANOPY_TREES_PER_TILE = 680;
  let added = 0;

  const parseRingXZ = (flat: number[]): { x: number[]; z: number[] } | null => {
    if (!flat || flat.length < 6) return null;
    const x: number[] = [];
    const z: number[] = [];
    for (let k = 0; k + 1 < flat.length; k += 2) {
      const px = flat[k];
      const pz = -flat[k + 1];
      const len = x.length;
      if (len > 0 && Math.abs(px - x[len - 1]) < 0.25 && Math.abs(pz - z[len - 1]) < 0.25) {
        continue;
      }
      x.push(px);
      z.push(pz);
    }
    while (x.length > 2 && Math.hypot(x[x.length - 1] - x[0], z[z.length - 1] - z[0]) < 0.25) {
      x.pop();
      z.pop();
    }
    return x.length >= 3 ? { x, z } : null;
  };

  // Pre-compute total wooded area in this tile so spacing scales cleanly and NEVER truncates mid-tile
  interface ParsedCanopyEntry {
    outer: { x: number[]; z: number[] };
    holes: { x: number[]; z: number[] }[];
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    area: number;
    h: number;
    lt: 0 | 1 | 2;
    kind: CanopyKind;
  }
  const entries: ParsedCanopyEntry[] = [];
  let totalTileCanopyArea = 0;

  for (let cIdx = 0; cIdx < canopies.length; cIdx++) {
    const canopy = canopies[cIdx];
    const outer = parseRingXZ(canopy.r);
    if (!outer) continue;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let area2 = 0;
    for (let i = 0; i < outer.x.length; i++) {
      const j = (i + 1) % outer.x.length;
      const px = outer.x[i];
      const pz = outer.z[i];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
      area2 += px * outer.z[j] - outer.x[j] * pz;
    }
    const polyArea = Math.abs(area2) * 0.5;
    if (polyArea < 60) continue;

    const holes: { x: number[]; z: number[] }[] = [];
    if (canopy.holes) {
      for (const hFlat of canopy.holes) {
        const ph = parseRingXZ(hFlat);
        if (ph) holes.push(ph);
      }
    }

    const kind: CanopyKind = canopy.kind ?? 'wood';
    totalTileCanopyArea += kind === 'park' ? polyArea * 0.45 : kind === 'open' ? polyArea * 0.65 : polyArea;
    entries.push({
      outer,
      holes,
      minX,
      maxX,
      minZ,
      maxZ,
      area: polyArea,
      h: Math.max(3.5, Math.min(22, canopy.h || (kind === 'park' ? 9.5 : 13))),
      lt: canopy.lt,
      kind,
    });
  }

  // Adaptive tile-wide spacing floor guarantees even coverage across the entire tile (zero row cutoffs)
  const tileBudgetSpacing = Math.sqrt(totalTileCanopyArea / 560);

  for (let eIdx = 0; eIdx < entries.length && added < MAX_CANOPY_TREES_PER_TILE; eIdx++) {
    const { outer, holes, minX, maxX, minZ, maxZ, area: polyArea, h: baseH, lt, kind } =
      entries[eIdx];
    const isPark = kind === 'park';
    const isOrchard = kind === 'orchard';
    const isHedge = kind === 'hedge';
    const isPoplar = kind === 'poplar';
    const isOpen = kind === 'open';
    const isLargeForest = kind === 'wood' && polyArea >= 10_000;

    const baseSpacing = isOrchard
      ? 8.5
      : isHedge
        ? 6.8
        : isPoplar
          ? 12.0
          : isPark
            ? 15.0
            : isOpen
              ? 17.5
              : isLargeForest
                ? 24.5
                : polyArea >= 3_000
                  ? 17.5
                  : 13.0;
    const spacing = Math.max(baseSpacing, isOrchard || isHedge ? tileBudgetSpacing * 0.55 : tileBudgetSpacing);
    const rowStep = isOrchard ? spacing : spacing * 0.866;
    const jitter = isOrchard ? spacing * 0.12 : spacing * 0.36;

    const rStart = Math.floor(minZ / rowStep);
    const rEnd = Math.ceil(maxZ / rowStep);
    const cStart = Math.floor(minX / spacing);
    const cEnd = Math.ceil(maxX / spacing);

    for (let row = rStart; row <= rEnd && added < MAX_CANOPY_TREES_PER_TILE; row++) {
      const rowOffset = !isOrchard && (row & 1) !== 0 ? spacing * 0.5 : 0;
      for (let col = cStart; col <= cEnd && added < MAX_CANOPY_TREES_PER_TILE; col++) {
        const seedA = deterministicHash(col * 1.37 + 11.3, row * 1.91 + 5.7);
        const seedB = deterministicHash(col * 2.13 + 31.1, row * 1.17 + 19.4);

        const x = col * spacing + rowOffset + (seedA - 0.5) * 2 * jitter;
        const z = row * rowStep + (seedB - 0.5) * 2 * jitter;

        // Natural bosquets (groves of 3-8 trees + open sunny lawns) for urban parks & open woodlands
        if (isPark) {
          const groveField = fbm2D(x * 0.028, z * 0.028);
          if (groveField < 0.44 && seedA > 0.12) continue;
        } else if (isOpen) {
          const copseField = fbm2D(x * 0.024 + 5.1, z * 0.024 + 9.2);
          if (copseField < 0.36) continue;
        }

        if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
        if (!pointInRingXZ(x, z, outer.x, outer.z)) continue;

        let inHole = false;
        for (let h = 0; h < holes.length; h++) {
          if (pointInRingXZ(x, z, holes[h].x, holes[h].z)) {
            inHole = true;
            break;
          }
        }
        if (inHole) continue;

        const seedC = deterministicHash(Math.round(x * 0.7) + 3, Math.round(z * 0.7) + 17);
        const relY = useRelief ? sampleElevationGridXZ(elevation, x, z) - baseElevM : 0;
        // Multi-scale emergence: slightly taller mother crowns surrounded by companion crowns
        const emerge = Math.pow(seedC, 1.35);
        const h = baseH * (0.76 + emerge * 0.46);

        let archetype = 0;
        let hueBias = 0;
        if (isPoplar) {
          archetype = 3; // columnar poplar
          hueBias = 0.35;
        } else if (isOrchard) {
          archetype = 0;
          hueBias = 0.42;
        } else if (isHedge) {
          archetype = 0;
          hueBias = 0.18;
        } else if (lt === 1) {
          archetype = 1; // conifer stand
          hueBias = -0.2;
        } else if (lt === 2) {
          // Coherent spatial-noise stands of conifers & broadleafs in mixed forests
          const standMix = fbm2D(x * 0.022 + 13.7, z * 0.022 + 4.3);
          if (standMix > 0.54) {
            archetype = 1;
            hueBias = -0.18;
          } else {
            archetype = isLargeForest ? 2 : 0;
            hueBias = 0.12;
          }
        } else if (isLargeForest) {
          archetype = 2; // multi-crown woodland grove clump
        } else if (isOpen) {
          archetype = 0;
          hueBias = 0.25;
        }

        const rad = isOrchard
          ? 2.3 + seedC * 0.8
          : isHedge
            ? 2.2 + seedC * 0.9
            : isPoplar
              ? 2.4 + seedC * 1.1
              : isPark
                ? 3.8 + emerge * 2.5
                : isLargeForest
                  ? spacing * (archetype === 2 ? 0.38 + seedA * 0.14 : 0.29 + seedA * 0.12)
                  : polyArea >= 3_000
                    ? 5.0 + seedA * 2.8
                    : 3.7 + seedA * 2.2;

        // Pack 7 values: x, relY, z, h, rad, archetype, hueBias
        outTrees.push(x, relY, z, h, rad, archetype, hueBias);
        added++;
      }
    }
  }
}

/**
 * Builds an indexed terrain-conforming shadow mesh for a z=15 tile when DEM relief is present
 * (441 indexed verts instead of 2,400 non-indexed verts: -81% vertex shader work & VRAM).
 */
function buildTerrainMesh(
  elevation: TileElevationGrid | undefined,
  baseElevM: number
): { terrainPositions: Float32Array; terrainNormals: Int8Array; terrainIndices: Uint16Array } {
  if (!elevation || elevation.size < 2) {
    return {
      terrainPositions: new Float32Array(0),
      terrainNormals: new Int8Array(0),
      terrainIndices: new Uint16Array(0),
    };
  }

  const srcSize = elevation.size;
  const [minX, minY, maxX, maxY] = elevation.bounds;
  const elev = elevation.elevM;
  // Keep full 33x33 ground shadow catcher resolution (cutting chord sag over micro-hills by ~4x)
  // for EVERY tile including flat plazas & rivers so water/quays always receive shadows cleanly.
  const stride = 1;
  const size = Math.floor((srcSize - 1) / stride) + 1;
  const cells = size - 1;
  const dx = (maxX - minX) / cells;
  const dz = (maxY - minY) / cells;

  // Lift (+0.55m) above MapLibre's rendered Mapterhorn DEM so micro-hills never clip ground shadows
  const LIFT_M = 0.55;

  const vertCount = size * size;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Int8Array(vertCount * 4);

  for (let r = 0; r < size; r++) {
    const sr = Math.min(srcSize - 1, r * stride);
    const z = -(maxY - r * dz);
    for (let c = 0; c < size; c++) {
      const sc = Math.min(srcSize - 1, c * stride);
      const idx = r * size + c;
      positions[idx * 3] = minX + c * dx;
      positions[idx * 3 + 1] = elev[sr * srcSize + sc] - baseElevM + LIFT_M;
      positions[idx * 3 + 2] = z;
    }
  }

  for (let r = 0; r < size; r++) {
    const sr = Math.min(srcSize - 1, r * stride);
    const srPrev = Math.max(0, (r - 1) * stride);
    const srNext = Math.min(srcSize - 1, (r + 1) * stride);
    const spanZ = Math.max(1e-3, ((srNext - srPrev) / stride) * dz);
    for (let c = 0; c < size; c++) {
      const sc = Math.min(srcSize - 1, c * stride);
      const scPrev = Math.max(0, (c - 1) * stride);
      const scNext = Math.min(srcSize - 1, (c + 1) * stride);
      const spanX = Math.max(1e-3, ((scNext - scPrev) / stride) * dx);

      const dYdX = (elev[sr * srcSize + scNext] - elev[sr * srcSize + scPrev]) / spanX;
      const dYdZ = (elev[srNext * srcSize + sc] - elev[srPrev * srcSize + sc]) / spanZ;

      let nx = -dYdX;
      let ny = 1;
      let nz = -dYdZ;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;

      const q = (r * size + c) * 4;
      normals[q] = Math.max(-127, Math.min(127, Math.round(nx * 127)));
      normals[q + 1] = Math.max(-127, Math.min(127, Math.round(ny * 127)));
      normals[q + 2] = Math.max(-127, Math.min(127, Math.round(nz * 127)));
      normals[q + 3] = 0;
    }
  }

  const indices = new Uint16Array(cells * cells * 6);
  let k = 0;
  for (let r = 0; r < cells; r++) {
    for (let c = 0; c < cells; c++) {
      const i00 = r * size + c;
      const i10 = r * size + (c + 1);
      const i01 = (r + 1) * size + c;
      const i11 = (r + 1) * size + (c + 1);
      indices[k++] = i00;
      indices[k++] = i01;
      indices[k++] = i10;
      indices[k++] = i10;
      indices[k++] = i01;
      indices[k++] = i11;
    }
  }

  return { terrainPositions: positions, terrainNormals: normals, terrainIndices: indices };
}

function buildTreeArchetypeBuffers(
  trees: CompactTrees | undefined,
  canopies: CompactCanopy[] | undefined,
  buildings: number[][],
  schemaVersion: number | undefined,
  elevation: TileElevationGrid | undefined,
  baseElevM: number,
  useRelief: boolean
): [
  PackedTreeArchetypeBuffers,
  PackedTreeArchetypeBuffers,
  PackedTreeArchetypeBuffers,
  PackedTreeArchetypeBuffers,
] {
  const flat: number[] = [];

  if (trees && trees.length >= 5) {
    const count = Math.floor(trees.length / 5);
    for (let i = 0; i < count; i++) {
      const o = i * 5;
      const x = trees[o];
      const z = -trees[o + 1];
      const h = trees[o + 2];
      const rad = trees[o + 3];
      const sp = trees[o + 4] ?? 0;
      const relY = useRelief ? sampleElevationGridXZ(elevation, x, z) - baseElevM : 0;
      const arch = sp === 1 ? 1 : sp === 2 ? 3 : 0;
      const hueBias = sp === 3 ? 0.45 : sp === 2 ? -0.35 : sp === 1 ? -0.15 : 0;
      flat.push(x, relY, z, h, rad, arch, hueBias);
    }
  }

  const preCanopyCount = flat.length / 7;
  populateCanopyTrees(canopies, elevation, baseElevM, useRelief, flat);

  // Build fast 24 m spatial grid of building AABBs so scattered park/forest trees never clip inside buildings
  const bldgCellSize = 24;
  const bldgBoxes: number[] = [];
  const bldgGrid = new Map<string, number[]>();
  const coordOffset = schemaVersion && schemaVersion >= 2 ? BUILDING_HEADER_SIZE : 1;
  if (flat.length / 7 > preCanopyCount && buildings.length > 0) {
    for (let bi = 0; bi < buildings.length; bi++) {
      const b = buildings[bi];
      if (!b || b.length < coordOffset + 6) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let k = coordOffset; k + 1 < b.length; k += 2) {
        const px = b[k];
        const pz = -b[k + 1];
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }
      if (!Number.isFinite(minX)) continue;
      const boxIdx = bldgBoxes.length / 4;
      bldgBoxes.push(minX + 0.5, minZ + 0.5, maxX - 0.5, maxZ - 0.5);
      const gx0 = Math.floor(minX / bldgCellSize);
      const gx1 = Math.floor(maxX / bldgCellSize);
      const gz0 = Math.floor(minZ / bldgCellSize);
      const gz1 = Math.floor(maxZ / bldgCellSize);
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gz = gz0; gz <= gz1; gz++) {
          const key = `${gx},${gz}`;
          let arr = bldgGrid.get(key);
          if (!arr) {
            arr = [];
            bldgGrid.set(key, arr);
          }
          arr.push(boxIdx);
        }
      }
    }
  }

  const hitsBuilding = (x: number, z: number): boolean => {
    if (bldgGrid.size === 0) return false;
    const arr = bldgGrid.get(`${Math.floor(x / bldgCellSize)},${Math.floor(z / bldgCellSize)}`);
    if (!arr) return false;
    for (let i = 0; i < arr.length; i++) {
      const bo = arr[i] * 4;
      if (x >= bldgBoxes[bo] && x <= bldgBoxes[bo + 2] && z >= bldgBoxes[bo + 1] && z <= bldgBoxes[bo + 3]) {
        return true;
      }
    }
    return false;
  };

  // Filter canopy-scattered trees against building footprints, then compute O(N) canopyDensity
  const keptIdx: number[] = [];
  const rawN = Math.floor(flat.length / 7);
  for (let i = 0; i < rawN; i++) {
    const o = i * 7;
    if (i >= preCanopyCount && hitsBuilding(flat[o], flat[o + 2])) continue;
    keptIdx.push(i);
  }

  // O(N) 14 m spatial hash for volumetric canopy-to-canopy ambient occlusion & zoom cohesion
  const hashCell = 14;
  const treeGrid = new Map<string, number[]>();
  for (let ki = 0; ki < keptIdx.length; ki++) {
    const o = keptIdx[ki] * 7;
    const gx = Math.floor(flat[o] / hashCell);
    const gz = Math.floor(flat[o + 2] / hashCell);
    const key = `${gx},${gz}`;
    let arr = treeGrid.get(key);
    if (!arr) {
      arr = [];
      treeGrid.set(key, arr);
    }
    arr.push(ki);
  }

  const bucketsPos: [number[], number[], number[], number[]] = [[], [], [], []];
  const bucketsMeta: [number[], number[], number[], number[]] = [[], [], [], []];

  for (let ki = 0; ki < keptIdx.length; ki++) {
    const o = keptIdx[ki] * 7;
    const x = flat[o];
    const relY = flat[o + 1];
    const z = flat[o + 2];
    const h = flat[o + 3];
    const rad = flat[o + 4];
    const rawArch = flat[o + 5];
    const arch = rawArch === 1 ? 1 : rawArch === 2 ? 2 : rawArch === 3 ? 3 : 0;
    const hueBias = flat[o + 6];

    const gx = Math.floor(x / hashCell);
    const gz = Math.floor(z / hashCell);
    let neighborScore = arch === 2 ? 0.55 : 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const cell = treeGrid.get(`${gx + dx},${gz + dz}`);
        if (!cell) continue;
        for (let ci = 0; ci < cell.length; ci++) {
          const otherKi = cell[ci];
          if (otherKi === ki) continue;
          const oo = keptIdx[otherKi] * 7;
          const d = Math.hypot(flat[oo] - x, flat[oo + 2] - z);
          const reach = 2.2 * (rad + flat[oo + 4]);
          if (d < reach) {
            const w = 1 - d / reach;
            neighborScore += w * 0.45;
          }
        }
      }
    }
    const canopyDensity = clamp01(neighborScore);

    const seed = deterministicHash(Math.round(x * 2.1) + 13, Math.round(z * 2.1) + 29);
    const rotY = seed * Math.PI * 2;
    const patchNoise = fbm2D(x * 0.02, z * 0.02);
    const hueTemp = Math.max(
      -1,
      Math.min(1, (patchNoise - 0.5) * 1.4 + (seed - 0.5) * 0.45 + hueBias)
    );

    bucketsPos[arch].push(x, relY, z, rad);
    bucketsMeta[arch].push(h, rotY, canopyDensity, hueTemp);
  }

  return [
    { posRad: new Float32Array(bucketsPos[0]), meta: new Float32Array(bucketsMeta[0]) },
    { posRad: new Float32Array(bucketsPos[1]), meta: new Float32Array(bucketsMeta[1]) },
    { posRad: new Float32Array(bucketsPos[2]), meta: new Float32Array(bucketsMeta[2]) },
    { posRad: new Float32Array(bucketsPos[3]), meta: new Float32Array(bucketsMeta[3]) },
  ];
}

export function buildPackedTileGeometry(input: TileGeometryInput): PackedTileGeometryResult {
  const elevation = input.elevation;
  const baseElevM = elevation?.baseElevM ?? 0;
  const hasRelief = Boolean(elevation?.hasRelief);

  const bldg = buildBuildingsPacked(input, baseElevM, hasRelief);
  const terrain = buildTerrainMesh(elevation, baseElevM);
  const treeArchetypes = buildTreeArchetypeBuffers(
    input.trees,
    input.canopies,
    input.buildings,
    input.schemaVersion,
    elevation,
    baseElevM,
    hasRelief
  );

  let maxTopY = 24;
  for (let i = 0, vi = 0; i + 2 < bldg.bldgPositions.length; i += 3, vi++) {
    const top = bldg.bldgPositions[i + 1] + Math.max(0, bldg.bldgTerrainY[vi]);
    if (top > maxTopY) maxTopY = top;
  }
  for (let a = 0; a < 4; a++) {
    const posRad = treeArchetypes[a].posRad;
    const meta = treeArchetypes[a].meta;
    for (let i = 0; i < posRad.length; i += 4) {
      const ty = Math.max(0, posRad[i + 1]) + meta[i];
      if (ty > maxTopY) maxTopY = ty;
    }
  }

  return {
    bldgPositions: bldg.bldgPositions,
    bldgTerrainY: bldg.bldgTerrainY,
    bldgNormals: bldg.bldgNormals,
    bldgColors: bldg.bldgColors,
    edgePositions: bldg.edgePositions,
    edgeTerrainY: bldg.edgeTerrainY,
    aoPositions: bldg.aoPositions,
    aoTerrainY: bldg.aoTerrainY,
    aoAlphas: bldg.aoAlphas,
    terrainPositions: terrain.terrainPositions,
    terrainNormals: terrain.terrainNormals,
    terrainIndices: terrain.terrainIndices,
    treeArchetypes,
    baseElevM,
    hasRelief,
    maxTopY: Math.ceil(maxTopY + 4),
  };
}
