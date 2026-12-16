import type { DatasetMeta, SunPosition } from '../shared/types.ts';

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

export class ShadowEngine {
  readonly buildings: RawBuilding[];
  readonly meta: DatasetMeta;
  private readonly grid = new Map<number, number[]>();
  private readonly maxBuildingHeight: number;
  private readonly _stamp: Uint32Array;
  private _stampCounter = 1;

  constructor(buildings: RawBuilding[], meta: DatasetMeta) {
    this.buildings = buildings;
    this.meta = meta;
    let maxH = 0;

    for (let idx = 0; idx < buildings.length; idx++) {
      const b = buildings[idx];
      if (b.h > maxH) maxH = b.h;
      const [minX, minY, maxX, maxY] = b.b;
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

    this.maxBuildingHeight = maxH;
    this._stamp = new Uint32Array(buildings.length);
  }

  private nextStamp(): number {
    this._stampCounter++;
    if (this._stampCounter >= 0xfffffffe) {
      this._stamp.fill(0);
      this._stampCounter = 1;
    }
    return this._stampCounter;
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

  isPointInSun(x: number, y: number, sun: SunPosition): boolean {
    if (!sun.isDay || sun.altitude <= 0.02) return false;

    const tanAlt = Math.tan(sun.altitude);
    const maxRayDist = Math.min(280, Math.max(25, (this.maxBuildingHeight - PERSON_HEIGHT) / tanAlt));
    const dx = sun.sunDir[0];
    const dy = sun.sunDir[1];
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
        const minHeightAtCell = PERSON_HEIGHT + tCurrent * tanAlt;
        for (let i = 0; i < cell.length; i++) {
          const idx = cell[i];
          if (this._stamp[idx] === stamp) continue;
          this._stamp[idx] = stamp;

          const b = this.buildings[idx];
          if (b.h <= minHeightAtCell) continue;

          const maxShadowDist = (b.h - PERSON_HEIGHT) / tanAlt;
          if (maxShadowDist < tCurrent) continue;

          const [minX, minY, maxX, maxY] = b.b;
          if (!rayIntersectsAABB(x, y, dx, dy, maxShadowDist, minX, minY, maxX, maxY)) continue;

          const hitDist = rayHitPolygon(x, y, dx, dy, maxShadowDist, b.r);
          if (hitDist >= 0.4 && hitDist <= maxShadowDist) {
            // For tall pyramidal spires, taper effective height by perpendicular offset from center
            if (b.rs === 1 && b.rh && b.rh > 4) {
              const bx = (minX + maxX) * 0.5;
              const by = (minY + maxY) * 0.5;
              const radius = Math.max(2, Math.hypot(maxX - minX, maxY - minY) * 0.5);
              const perpDist = Math.abs((bx - x) * dy - (by - y) * dx);
              const taper = Math.max(0, 1 - perpDist / radius);
              const effH = b.h - b.rh + b.rh * taper;
              const rayHeightAtCenter = PERSON_HEIGHT + Math.max(hitDist, (bx - x) * dx + (by - y) * dy) * tanAlt;
              if (rayHeightAtCenter > effH) continue;
            }
            if ((b.mh ?? 0) > PERSON_HEIGHT) {
              const rayHeightAtHit = PERSON_HEIGHT + hitDist * tanAlt;
              if (rayHeightAtHit < (b.mh ?? 0)) continue;
            }
            return false;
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
    return true;
  }

  isStreetPointInSun(
    x: number,
    y: number,
    tx: number,
    ty: number,
    sun: SunPosition,
    halfWidth = 3.5
  ): boolean {
    if (!sun.isDay) return false;
    if (this.isPointInSun(x, y, sun)) return true;
    const nx = -ty;
    const ny = tx;
    const lx = x + nx * halfWidth;
    const ly = y + ny * halfWidth;
    if (!this.isInsideBuilding(lx, ly) && this.isPointInSun(lx, ly, sun)) return true;
    const rx = x - nx * halfWidth;
    const ry = y - ny * halfWidth;
    if (!this.isInsideBuilding(rx, ry) && this.isPointInSun(rx, ry, sun)) return true;
    return false;
  }

  evaluateSpotSun(cx: number, cy: number, radius: number, sun: SunPosition): number {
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
      if (this.isPointInSun(px, py, sun)) sunny++;
    }
    return valid > 0 ? sunny / valid : 0;
  }

  getBuildingsInBox(minX: number, minY: number, maxX: number, maxY: number): RawBuilding[] {
    const cx0 = Math.floor(minX / CELL_SIZE);
    const cx1 = Math.floor(maxX / CELL_SIZE);
    const cy0 = Math.floor(minY / CELL_SIZE);
    const cy1 = Math.floor(maxY / CELL_SIZE);
    const stamp = this.nextStamp();
    const out: RawBuilding[] = [];
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const cell = this.grid.get((cx + 10000) * 20000 + (cy + 10000));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i++) {
          const idx = cell[i];
          if (this._stamp[idx] === stamp) continue;
          this._stamp[idx] = stamp;
          out.push(this.buildings[idx]);
        }
      }
    }
    return out;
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
