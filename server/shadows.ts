import type { DatasetMeta, SunPosition, SunnySide } from '../shared/types.js';
import type { ElevationGrid } from './elevationTiles.js';

export interface RawWood {
  id: string;
  name: string | null;
  leafType: 'needleleaved' | 'broadleaved' | 'mixed';
  b: [number, number, number, number];
  r: [number, number][];
}

export interface RawBuilding {
  h: number;
  b: [number, number, number, number];
  r: [number, number][];
  /** Optional OSM Simple 3D Buildings (S3DB) attributes */
  mh?: number; // min_height (m)
  rs?: number; // roof:shape code (0..7)
  rh?: number; // roof:height (m)
  ro?: number; // roof:orientation across flag (1 = across)
  rd?: number; // roof:direction compass degrees (0..359)
  rm?: number; // roof:material code (0..4)
  rc?: number; // roof:colour 24-bit RGB
  wc?: number; // building:colour 24-bit RGB
  osm?: number; // 1 if detailed OSM 3D geometry
}

const CELL_SIZE = 50;
const PERSON_HEIGHT = 1.5;
const CANOPY_HEIGHT = 14.0;
const TERRAIN_RAY_STEPS = [18, 40, 75, 120, 180, 260, 360, 500, 680, 900] as const;

export class ShadowEngine {
  readonly buildings: RawBuilding[];
  readonly woods: RawWood[];
  readonly meta: DatasetMeta;
  readonly elevation: ElevationGrid | null;
  readonly hasRelief: boolean;
  private readonly grid = new Map<number, number[]>();
  private readonly woodGrid = new Map<number, number[]>();
  private readonly maxBuildingHeight: number;
  private readonly buildingBaseZ: Float32Array | null;
  private readonly woodBaseZ: Float32Array | null;
  private readonly maxTopZ: number;
  private readonly _stamp: Uint32Array;
  private _stampCounter = 1;
  private readonly _woodStamp: Uint32Array;
  private _woodStampCounter = 1;

  constructor(
    buildings: RawBuilding[],
    meta: DatasetMeta,
    options?: { woods?: RawWood[]; elevation?: ElevationGrid | null }
  ) {
    this.buildings = buildings;
    this.woods = options?.woods ?? [];
    this.meta = meta;
    this.elevation = options?.elevation ?? null;
    this.hasRelief = Boolean(this.elevation?.hasRelief());
    let maxH = 0;
    let maxTopZ = 0;
    const buildingBaseZ = this.hasRelief ? new Float32Array(buildings.length) : null;

    for (let idx = 0; idx < buildings.length; idx++) {
      const b = buildings[idx];
      if (b.h > maxH) maxH = b.h;
      const [minX, minY, maxX, maxY] = b.b;
      if (buildingBaseZ && this.elevation) {
        const bz = this.elevation.sampleXY((minX + maxX) * 0.5, (minY + maxY) * 0.5);
        buildingBaseZ[idx] = bz;
        if (bz + b.h > maxTopZ) maxTopZ = bz + b.h;
      }
      const cx0 = Math.floor(minX / CELL_SIZE);
      const cx1 = Math.floor(maxX / CELL_SIZE);
      const cy0 = Math.floor(minY / CELL_SIZE);
      const cy1 = Math.floor(maxY / CELL_SIZE);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          const key = (cx + 10000) * 20000 + (cy + 10000);
          let arr = this.grid.get(key);
          if (!arr) {
            arr = [];
            this.grid.set(key, arr);
          }
          arr.push(idx);
        }
      }
    }

    const woodBaseZ = this.hasRelief && this.woods.length > 0 ? new Float32Array(this.woods.length) : null;
    for (let idx = 0; idx < this.woods.length; idx++) {
      const w = this.woods[idx];
      const [minX, minY, maxX, maxY] = w.b;
      if (woodBaseZ && this.elevation) {
        woodBaseZ[idx] = this.elevation.sampleXY((minX + maxX) * 0.5, (minY + maxY) * 0.5);
      }
      const cx0 = Math.floor(minX / CELL_SIZE);
      const cx1 = Math.floor(maxX / CELL_SIZE);
      const cy0 = Math.floor(minY / CELL_SIZE);
      const cy1 = Math.floor(maxY / CELL_SIZE);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          const key = (cx + 10000) * 20000 + (cy + 10000);
          let arr = this.woodGrid.get(key);
          if (!arr) {
            arr = [];
            this.woodGrid.set(key, arr);
          }
          arr.push(idx);
        }
      }
    }

    this.maxBuildingHeight = maxH;
    this.buildingBaseZ = buildingBaseZ;
    this.woodBaseZ = woodBaseZ;
    this.maxTopZ = maxTopZ;
    this._stamp = new Uint32Array(buildings.length);
    this._woodStamp = new Uint32Array(this.woods.length);
  }

  private nextStamp(): number {
    this._stampCounter++;
    if (this._stampCounter >= 0xfffffffe) {
      this._stamp.fill(0);
      this._stampCounter = 1;
    }
    return this._stampCounter;
  }

  private nextWoodStamp(): number {
    this._woodStampCounter++;
    if (this._woodStampCounter >= 0xfffffffe) {
      this._woodStamp.fill(0);
      this._woodStampCounter = 1;
    }
    return this._woodStampCounter;
  }

  isInsideWood(x: number, y: number): RawWood | null {
    if (this.woods.length === 0) return null;
    const cx = Math.floor(x / CELL_SIZE);
    const cy = Math.floor(y / CELL_SIZE);
    const cell = this.woodGrid.get((cx + 10000) * 20000 + (cy + 10000));
    if (!cell) return null;
    for (let i = 0; i < cell.length; i++) {
      const w = this.woods[cell[i]];
      const [minX, minY, maxX, maxY] = w.b;
      if (x < minX || x > maxX || y < minY || y > maxY) continue;
      if (pointInRing(x, y, w.r)) return w;
    }
    return null;
  }

  getCanopyTransmission(wood: RawWood, month1to12: number): number {
    if (wood.leafType === 'needleleaved') return 0.2;
    const lat = this.meta.center.lat;
    const isLeafySeason =
      Math.abs(lat) < 23.5
        ? true
        : lat >= 0
          ? month1to12 >= 4 && month1to12 <= 10
          : month1to12 >= 10 || month1to12 <= 4;
    return isLeafySeason ? 0.2 : 0.6;
  }

  isInsideBuilding(x: number, y: number): boolean {
    const cx = Math.floor(x / CELL_SIZE);
    const cy = Math.floor(y / CELL_SIZE);
    const cell = this.grid.get((cx + 10000) * 20000 + (cy + 10000));
    if (!cell) return false;
    for (let i = 0; i < cell.length; i++) {
      const b = this.buildings[cell[i]];
      if ((b.mh ?? 0) > PERSON_HEIGHT) continue;
      const [minX, minY, maxX, maxY] = b.b;
      if (x < minX || x > maxX || y < minY || y > maxY) continue;
      if (pointInRing(x, y, b.r)) return true;
    }
    return false;
  }

  getPointSunTransmission(x: number, y: number, sun: SunPosition, month1to12 = 6): number {
    if (!sun.isDay || sun.altitude <= 0.02) return 0;

    const tanAlt = Math.tan(sun.altitude);
    const dx = sun.sunDir[0];
    const dy = sun.sunDir[1];
    const groundZ = this.hasRelief && this.elevation ? this.elevation.sampleXY(x, y) : 0;
    const pedZ = groundZ + PERSON_HEIGHT;

    // 1. Hillside / terrain self-shadowing (only when relief exists)
    if (this.hasRelief && this.elevation) {
      for (let i = 0; i < TERRAIN_RAY_STEPS.length; i++) {
        const d = TERRAIN_RAY_STEPS[i];
        const rayZ = pedZ + d * tanAlt;
        const terrZ = this.elevation.sampleXY(x + dx * d, y + dy * d);
        if (terrZ > rayZ + 1.5) return 0;
      }
    }

    // 2. Building shadow raycast (accounting for elevation difference when relief exists)
    const maxRelTop = this.hasRelief
      ? Math.max(this.maxBuildingHeight - PERSON_HEIGHT, this.maxTopZ - pedZ)
      : this.maxBuildingHeight - PERSON_HEIGHT;
    const maxRayCap = this.hasRelief ? 450 : 280;
    const maxRayDist = Math.min(maxRayCap, Math.max(25, maxRelTop / tanAlt));
    const stamp = this.nextStamp();

    let cx = Math.floor(x / CELL_SIZE);
    let cy = Math.floor(y / CELL_SIZE);

    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;

    const nextGridX = stepX > 0 ? (cx + 1) * CELL_SIZE : cx * CELL_SIZE;
    const nextGridY = stepY > 0 ? (cy + 1) * CELL_SIZE : cy * CELL_SIZE;

    let tMaxX = stepX !== 0 ? (nextGridX - x) / dx : Infinity;
    let tMaxY = stepY !== 0 ? (nextGridY - y) / dy : Infinity;
    const tDeltaX = stepX !== 0 ? Math.abs(CELL_SIZE / dx) : Infinity;
    const tDeltaY = stepY !== 0 ? Math.abs(CELL_SIZE / dy) : Infinity;

    let tCurrent = 0;

    while (tCurrent <= maxRayDist) {
      const cell = this.grid.get((cx + 10000) * 20000 + (cy + 10000));
      if (cell) {
        const minRayZAtCell = pedZ + tCurrent * tanAlt;
        for (let i = 0; i < cell.length; i++) {
          const idx = cell[i];
          if (this._stamp[idx] === stamp) continue;
          this._stamp[idx] = stamp;

          const b = this.buildings[idx];
          const bBaseZ = this.buildingBaseZ ? this.buildingBaseZ[idx] : 0;
          const bTopZ = bBaseZ + b.h;
          if (bTopZ <= minRayZAtCell) continue;

          const maxShadowDist = (bTopZ - pedZ) / tanAlt;
          if (maxShadowDist < tCurrent) continue;

          const [minX, minY, maxX, maxY] = b.b;
          if (!rayIntersectsAABB(x, y, dx, dy, maxShadowDist, minX, minY, maxX, maxY)) continue;

          const hitDist = rayHitPolygon(x, y, dx, dy, maxShadowDist, b.r);
          if (hitDist >= 0.4 && hitDist <= maxShadowDist) {
            if (b.rs === 1 && b.rh && b.rh > 4) {
              const bx = (minX + maxX) * 0.5;
              const by = (minY + maxY) * 0.5;
              const radius = Math.max(2, Math.hypot(maxX - minX, maxY - minY) * 0.5);
              const perpDist = Math.abs((bx - x) * dy - (by - y) * dx);
              const taper = Math.max(0, 1 - perpDist / radius);
              const effTopZ = bBaseZ + b.h - b.rh + b.rh * taper;
              const rayHeightAtCenter = pedZ + Math.max(hitDist, (bx - x) * dx + (by - y) * dy) * tanAlt;
              if (rayHeightAtCenter > effTopZ) continue;
            }
            if ((b.mh ?? 0) > PERSON_HEIGHT) {
              const rayZAtHit = pedZ + hitDist * tanAlt;
              if (rayZAtHit < bBaseZ + (b.mh ?? 0)) continue;
            }
            return 0;
          }
        }
      }

      if (tMaxX < tMaxY) {
        tCurrent = tMaxX;
        tMaxX += tDeltaX;
        cx += stepX;
      } else {
        tCurrent = tMaxY;
        tMaxY += tDeltaY;
        cy += stepY;
      }
    }

    // 3. Seasonal forest canopy & ~14m forest edge shading
    let transmission = 1.0;
    if (this.woods.length > 0) {
      const insideWood = this.isInsideWood(x, y);
      if (insideWood) {
        transmission = Math.min(transmission, this.getCanopyTransmission(insideWood, month1to12));
      }

      const maxWoodDist = Math.min(90, Math.max(14, (CANOPY_HEIGHT - PERSON_HEIGHT + 8) / tanAlt));
      const woodStamp = this.nextWoodStamp();
      let wcx = Math.floor(x / CELL_SIZE);
      let wcy = Math.floor(y / CELL_SIZE);
      const wNextX = stepX > 0 ? (wcx + 1) * CELL_SIZE : wcx * CELL_SIZE;
      const wNextY = stepY > 0 ? (wcy + 1) * CELL_SIZE : wcy * CELL_SIZE;
      let wtMaxX = stepX !== 0 ? (wNextX - x) / dx : Infinity;
      let wtMaxY = stepY !== 0 ? (wNextY - y) / dy : Infinity;
      let wtCurrent = 0;

      while (wtCurrent <= maxWoodDist) {
        const wCell = this.woodGrid.get((wcx + 10000) * 20000 + (wcy + 10000));
        if (wCell) {
          for (let i = 0; i < wCell.length; i++) {
            const wIdx = wCell[i];
            if (this._woodStamp[wIdx] === woodStamp) continue;
            this._woodStamp[wIdx] = woodStamp;
            const w = this.woods[wIdx];
            const wTopZ = (this.woodBaseZ ? this.woodBaseZ[wIdx] : 0) + CANOPY_HEIGHT;
            const wMaxDist = (wTopZ - pedZ) / tanAlt;
            if (wMaxDist < wtCurrent || wMaxDist <= 0.4) continue;
            const [minX, minY, maxX, maxY] = w.b;
            if (!rayIntersectsAABB(x, y, dx, dy, Math.min(maxWoodDist, wMaxDist), minX, minY, maxX, maxY)) continue;
            const hitDist = rayHitPolygon(x, y, dx, dy, Math.min(maxWoodDist, wMaxDist), w.r);
            if (hitDist >= 0.4 && hitDist <= wMaxDist) {
              transmission = Math.min(transmission, this.getCanopyTransmission(w, month1to12));
            }
          }
        }
        if (wtMaxX < wtMaxY) {
          wtCurrent = wtMaxX;
          wtMaxX += tDeltaX;
          wcx += stepX;
        } else {
          wtCurrent = wtMaxY;
          wtMaxY += tDeltaY;
          wcy += stepY;
        }
      }
    }

    return transmission;
  }

  isPointInSun(x: number, y: number, sun: SunPosition, month1to12 = 6): boolean {
    return this.getPointSunTransmission(x, y, sun, month1to12) >= 0.5;
  }

  private distanceToNearestBuilding(x: number, y: number, dx: number, dy: number, maxDist = 14): number {
    const stamp = this.nextStamp();
    let cx = Math.floor(x / CELL_SIZE);
    let cy = Math.floor(y / CELL_SIZE);
    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    const nextGridX = stepX > 0 ? (cx + 1) * CELL_SIZE : cx * CELL_SIZE;
    const nextGridY = stepY > 0 ? (cy + 1) * CELL_SIZE : cy * CELL_SIZE;
    let tMaxX = stepX !== 0 ? (nextGridX - x) / dx : Infinity;
    let tMaxY = stepY !== 0 ? (nextGridY - y) / dy : Infinity;
    const tDeltaX = stepX !== 0 ? Math.abs(CELL_SIZE / dx) : Infinity;
    const tDeltaY = stepY !== 0 ? Math.abs(CELL_SIZE / dy) : Infinity;
    let tCurrent = 0;
    let best = maxDist;

    while (tCurrent <= best) {
      const cell = this.grid.get((cx + 10000) * 20000 + (cy + 10000));
      if (cell) {
        for (let i = 0; i < cell.length; i++) {
          const idx = cell[i];
          if (this._stamp[idx] === stamp) continue;
          this._stamp[idx] = stamp;
          const b = this.buildings[idx];
          if ((b.mh ?? 0) > PERSON_HEIGHT) continue;
          const [minX, minY, maxX, maxY] = b.b;
          if (!rayIntersectsAABB(x, y, dx, dy, best, minX, minY, maxX, maxY)) continue;
          const hit = rayHitPolygon(x, y, dx, dy, best, b.r);
          if (hit >= 0.1 && hit < best) best = hit;
        }
      }
      if (tMaxX < tMaxY) {
        tCurrent = tMaxX;
        tMaxX += tDeltaX;
        cx += stepX;
      } else {
        tCurrent = tMaxY;
        tMaxY += tDeltaY;
        cy += stepY;
      }
    }
    return best;
  }

  evaluateStreetPointSun(
    x: number,
    y: number,
    tx: number,
    ty: number,
    sun: SunPosition,
    defaultHalfWidth = 3.5,
    month1to12 = 6
  ): { transmission: number; inSun: boolean; sunnySide: SunnySide } {
    if (!sun.isDay) return { transmission: 0, inSun: false, sunnySide: 'none' };

    const nx = -ty;
    const ny = tx;
    const leftFacadeDist = this.distanceToNearestBuilding(x, y, nx, ny, 14);
    const rightFacadeDist = this.distanceToNearestBuilding(x, y, -nx, -ny, 14);
    const leftOffset = leftFacadeDist < 14 ? Math.max(0.8, Math.min(leftFacadeDist - 1.2, 8.5)) : defaultHalfWidth;
    const rightOffset = rightFacadeDist < 14 ? Math.max(0.8, Math.min(rightFacadeDist - 1.2, 8.5)) : defaultHalfWidth;

    const lx = x + nx * leftOffset;
    const ly = y + ny * leftOffset;
    const rx = x - nx * rightOffset;
    const ry = y - ny * rightOffset;

    const leftTrans = !this.isInsideBuilding(lx, ly)
      ? this.getPointSunTransmission(lx, ly, sun, month1to12)
      : 0;
    const rightTrans = !this.isInsideBuilding(rx, ry)
      ? this.getPointSunTransmission(rx, ry, sun, month1to12)
      : 0;
    const centerTrans = this.getPointSunTransmission(x, y, sun, month1to12);

    const leftSunny = leftTrans >= 0.5;
    const rightSunny = rightTrans >= 0.5;
    const sunnySide: SunnySide =
      leftSunny && rightSunny ? 'both' : leftSunny ? 'left' : rightSunny ? 'right' : 'none';

    const transmission = Math.max(leftTrans, rightTrans, centerTrans);
    return {
      transmission,
      inSun: transmission >= 0.5,
      sunnySide,
    };
  }

  isStreetPointInSun(
    x: number,
    y: number,
    tx: number,
    ty: number,
    sun: SunPosition,
    halfWidth = 3.5,
    month1to12 = 6
  ): boolean {
    return this.evaluateStreetPointSun(x, y, tx, ty, sun, halfWidth, month1to12).inSun;
  }

  evaluateSpotSun(cx: number, cy: number, radius: number, sun: SunPosition, month1to12 = 6): number {
    if (!sun.isDay) return 0;
    const r = Math.min(Math.max(radius * 0.55, 10), 45);
    const offsets: [number, number][] = [
      [0, 0],
      [r, 0],
      [-r, 0],
      [0, r],
      [0, -r],
      [r * 0.7, r * 0.7],
      [-r * 0.7, r * 0.7],
      [r * 0.7, -r * 0.7],
      [-r * 0.7, -r * 0.7],
    ];
    let sunny = 0;
    let valid = 0;
    for (const [ox, oy] of offsets) {
      const px = cx + ox;
      const py = cy + oy;
      if (this.isInsideBuilding(px, py)) continue;
      valid++;
      sunny += this.getPointSunTransmission(px, py, sun, month1to12);
    }
    return valid > 0 ? sunny / valid : 0;
  }
}

function pointInRing(x: number, y: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function rayIntersectsAABB(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  maxT: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): boolean {
  let tmin = 0;
  let tmax = maxT;

  if (Math.abs(dx) < 1e-9) {
    if (ox < minX || ox > maxX) return false;
  } else {
    const inv = 1 / dx;
    let t1 = (minX - ox) * inv;
    let t2 = (maxX - ox) * inv;
    if (t1 > t2) [t1, t2] = [t2, t1];
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }

  if (Math.abs(dy) < 1e-9) {
    if (oy < minY || oy > maxY) return false;
  } else {
    const inv = 1 / dy;
    let t1 = (minY - oy) * inv;
    let t2 = (maxY - oy) * inv;
    if (t1 > t2) [t1, t2] = [t2, t1];
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }

  return tmax >= 0 && tmin <= maxT;
}

function rayHitPolygon(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  maxT: number,
  ring: [number, number][]
): number {
  let best = Infinity;
  for (let i = 0; i < ring.length - 1; i++) {
    const ax = ring[i][0];
    const ay = ring[i][1];
    const bx = ring[i + 1][0];
    const by = ring[i + 1][1];
    const sx = bx - ax;
    const sy = by - ay;
    const denom = dx * sy - dy * sx;
    if (Math.abs(denom) < 1e-9) continue;

    const qpx = ax - ox;
    const qpy = ay - oy;
    const t = (qpx * sy - qpy * sx) / denom;
    if (t < 0.01 || t > maxT || t >= best) continue;

    const u = (qpx * dy - qpy * dx) / denom;
    if (u >= 0 && u <= 1) best = t;
  }
  return best === Infinity ? -1 : best;
}
