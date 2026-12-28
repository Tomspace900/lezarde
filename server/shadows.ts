import type { CanopyKind, DatasetMeta, SunPosition, SunnySide } from '../shared/types.js';
import { createRoofHeightFn, type RoofHeightFn } from '../shared/roofSurface.js';
import { deciduousTreeTransmission, leafAmount, TREE_TRANSMISSION } from '../shared/season.js';
import type { ElevationGrid } from './elevationTiles.js';

export interface RawWood {
  id: string;
  name: string | null;
  leafType: 'needleleaved' | 'broadleaved' | 'mixed';
  b: [number, number, number, number];
  r: [number, number][];
  holes?: [number, number][][];
  /** Optional canopy height (m) — defaults to 14 m when absent */
  h?: number;
  /** Optional botanical zone typology (defaults to 'wood') */
  kind?: CanopyKind;
  /** Trees of this area are listed one by one: the outline itself casts no shade */
  surveyed?: boolean;
}

export interface RawTree {
  x: number;
  y: number;
  h: number;
  rad: number;
  /** 0=broadleaf, 1=conifer, 2=columnar, 3=ornamental */
  sp: 0 | 1 | 2 | 3;
}

export interface RawBuilding {
  h: number;
  b: [number, number, number, number];
  r: [number, number][];
  /** Courtyard rings */
  holes?: [number, number][][];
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
const DEFAULT_CANOPY_HEIGHT = 14.0;
const MAX_FACADE_PROBE_DIST = 22;
const MIN_ROOF_RISE = 0.2;
const MAX_ROOF_STEPS = 24;
/** Direct sun going through broadleaved areas: [bare, in full leaf] */
const CANOPY_TRANSMISSION: Record<CanopyKind, readonly [number, number]> = {
  wood: [0.42, 0.2],
  open: [0.75, 0.45],
  orchard: [0.78, 0.48],
  poplar: [0.78, 0.48],
  hedge: [0.85, 0.55],
  // Sparse grass/park fallback only — slightly cooler than asphalt, still sunlit
  park: [0.9, 0.72],
};
const TERRAIN_RAY_STEPS = [18, 40, 75, 120, 180, 260, 360, 500, 680, 900] as const;

export class ShadowEngine {
  readonly buildings: RawBuilding[];
  readonly woods: RawWood[];
  readonly trees: RawTree[];
  readonly meta: DatasetMeta;
  readonly elevation: ElevationGrid | null;
  readonly hasRelief: boolean;
  private readonly grid = new Map<number, number[]>();
  private readonly woodGrid = new Map<number, number[]>();
  private readonly treeGrid = new Map<number, number[]>();
  private readonly maxBuildingHeight: number;
  private readonly maxWoodHeight: number;
  private readonly maxTreeHeight: number;
  private readonly buildingBaseZ: Float32Array | null;
  private readonly woodBaseZ: Float32Array | null;
  private readonly treeBaseZ: Float32Array | null;
  private readonly maxTopZ: number;
  private readonly roofFns = new Map<number, RoofHeightFn>();
  private readonly _stamp: Uint32Array;
  private _stampCounter = 1;
  private readonly _woodStamp: Uint32Array;
  private _woodStampCounter = 1;
  private readonly _treeStamp: Uint32Array;
  private _treeStampCounter = 1;

  constructor(
    buildings: RawBuilding[],
    meta: DatasetMeta,
    options?: {
      woods?: RawWood[];
      canopies?: Omit<RawWood, 'id' | 'name'>[];
      trees?: RawTree[];
      elevation?: ElevationGrid | null;
    }
  ) {
    this.buildings = buildings;
    const baseWoods = options?.woods ?? [];
    const extraCanopies: RawWood[] = (options?.canopies ?? []).map((c, idx) => ({
      id: `canopy-${idx}`,
      name: null,
      leafType: c.leafType,
      b: c.b,
      r: c.r,
      ...(c.holes ? { holes: c.holes } : {}),
      h: c.h,
      kind: c.kind,
      surveyed: c.surveyed,
    }));
    // Put dense wood/open/orchard/hedge canopies ahead of fallback park grass canopies
    this.woods = [...baseWoods, ...extraCanopies];
    this.trees = options?.trees ?? [];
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

    let maxWoodH = 0;
    const woodBaseZ = this.hasRelief && this.woods.length > 0 ? new Float32Array(this.woods.length) : null;
    for (let idx = 0; idx < this.woods.length; idx++) {
      const w = this.woods[idx];
      const wh = w.h ?? DEFAULT_CANOPY_HEIGHT;
      if (wh > maxWoodH) maxWoodH = wh;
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

    let maxTreeH = 0;
    const treeBaseZ = this.hasRelief && this.trees.length > 0 ? new Float32Array(this.trees.length) : null;
    for (let idx = 0; idx < this.trees.length; idx++) {
      const tr = this.trees[idx];
      if (tr.h > maxTreeH) maxTreeH = tr.h;
      if (treeBaseZ && this.elevation) {
        treeBaseZ[idx] = this.elevation.sampleXY(tr.x, tr.y);
      }
      const cx0 = Math.floor((tr.x - tr.rad) / CELL_SIZE);
      const cx1 = Math.floor((tr.x + tr.rad) / CELL_SIZE);
      const cy0 = Math.floor((tr.y - tr.rad) / CELL_SIZE);
      const cy1 = Math.floor((tr.y + tr.rad) / CELL_SIZE);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          const key = (cx + 10000) * 20000 + (cy + 10000);
          let arr = this.treeGrid.get(key);
          if (!arr) {
            arr = [];
            this.treeGrid.set(key, arr);
          }
          arr.push(idx);
        }
      }
    }

    this.maxBuildingHeight = maxH;
    this.maxWoodHeight = maxWoodH;
    this.maxTreeHeight = maxTreeH;
    this.buildingBaseZ = buildingBaseZ;
    this.woodBaseZ = woodBaseZ;
    this.treeBaseZ = treeBaseZ;
    this.maxTopZ = maxTopZ;
    this._stamp = new Uint32Array(buildings.length);
    this._woodStamp = new Uint32Array(this.woods.length);
    this._treeStamp = new Uint32Array(this.trees.length);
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

  private nextTreeStamp(): number {
    this._treeStampCounter++;
    if (this._treeStampCounter >= 0xfffffffe) {
      this._treeStamp.fill(0);
      this._treeStampCounter = 1;
    }
    return this._treeStampCounter;
  }

  private pointInCanopy(x: number, y: number, w: RawWood): boolean {
    const [minX, minY, maxX, maxY] = w.b;
    if (x < minX || x > maxX || y < minY || y > maxY) return false;
    if (!pointInRing(x, y, w.r)) return false;
    if (w.holes) {
      for (let i = 0; i < w.holes.length; i++) {
        if (pointInRing(x, y, w.holes[i])) return false;
      }
    }
    return true;
  }

  isInsideWood(x: number, y: number): RawWood | null {
    if (this.woods.length === 0) return null;
    const cx = Math.floor(x / CELL_SIZE);
    const cy = Math.floor(y / CELL_SIZE);
    const cell = this.woodGrid.get((cx + 10000) * 20000 + (cy + 10000));
    if (!cell) return null;
    for (let i = 0; i < cell.length; i++) {
      const w = this.woods[cell[i]];
      // 'park' fallback canopies represent open grass/scattered trees, not dense woods
      if (w.kind === 'park') continue;
      if (this.pointInCanopy(x, y, w)) return w;
    }
    return null;
  }

  getCanopyTransmission(wood: RawWood, month1to12: number): number {
    const kind = wood.kind ?? 'wood';
    if (wood.leafType === 'needleleaved') {
      return kind === 'open' ? 0.42 : kind === 'hedge' ? 0.5 : 0.2;
    }
    const leaf = leafAmount(month1to12, this.meta.center.lat);
    const [bare, leafy] = CANOPY_TRANSMISSION[kind];
    return bare + (leafy - bare) * leaf;
  }

  private getTreeTransmission(tree: RawTree, month1to12: number): number {
    if (tree.sp === 1) return TREE_TRANSMISSION.evergreen;
    return deciduousTreeTransmission(leafAmount(month1to12, this.meta.center.lat));
  }

  private roofHeightFn(idx: number): RoofHeightFn {
    let fn = this.roofFns.get(idx);
    if (!fn) {
      const b = this.buildings[idx];
      fn = createRoofHeightFn({
        ring: b.r,
        shape: b.rs ?? 0,
        totalH: b.h,
        roofH: b.rh ?? 0,
        directionDeg: b.rd !== undefined && b.rd >= 0 ? b.rd : b.ro === 1 ? -2 : -1,
      });
      this.roofFns.set(idx, fn);
    }
    return fn;
  }

  /**
   * Whether the sun ray crosses the volume of a building: walls, overhang, courtyards and roof slopes.
   * `eyeZ` is the start height of the ray above the base of the building.
   */
  private isRayBlockedBy(
    idx: number,
    x: number,
    y: number,
    dx: number,
    dy: number,
    eyeZ: number,
    tanAlt: number,
    maxDist: number
  ): boolean {
    const b = this.buildings[idx];
    const crossings: number[] = [];
    collectRayCrossings(x, y, dx, dy, b.r, crossings);
    for (const hole of b.holes ?? []) collectRayCrossings(x, y, dx, dy, hole, crossings);
    if (crossings.length === 0) return false;
    crossings.sort((p, q) => p - q);

    const underside = (b.mh ?? 0) > PERSON_HEIGHT ? (b.mh ?? 0) : 0;
    const isPitched = (b.rs ?? 0) > 0 && (b.rh ?? 0) > MIN_ROOF_RISE;
    const wallTop = isPitched ? b.h - (b.rh ?? 0) : b.h;

    // An odd count means the ray starts inside the footprint
    let from = crossings.length % 2 === 1 ? 0 : crossings[0];
    let next = crossings.length % 2 === 1 ? 0 : 1;
    while (next < crossings.length && from <= maxDist) {
      const to = Math.min(crossings[next], maxDist);
      // Closer than 0.4 m is rounding noise along the façade the point stands against
      if (to >= 0.4 && eyeZ + to * tanAlt >= underside) {
        if (eyeZ + from * tanAlt <= wallTop) return true;
        if (isPitched) {
          const roofAt = this.roofHeightFn(idx);
          const steps = Math.min(MAX_ROOF_STEPS, Math.max(2, Math.ceil(to - from)));
          for (let i = 0; i <= steps; i++) {
            const t = from + ((to - from) * i) / steps;
            if (eyeZ + t * tanAlt < roofAt(x + dx * t, y + dy * t)) return true;
          }
        }
      }
      from = crossings[next + 1];
      next += 2;
    }
    return false;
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
      if (pointInRing(x, y, b.r) && !b.holes?.some((hole) => pointInRing(x, y, hole))) return true;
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

          if (this.isRayBlockedBy(idx, x, y, dx, dy, pedZ - bBaseZ, tanAlt, maxShadowDist)) return 0;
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

    // 3. Seasonal canopy polygons (woods, IGN groves, orchards, hedges, park fallback)
    let transmission = 1.0;
    let hitDenseCanopy = false;
    if (this.woods.length > 0) {
      const wcx0 = Math.floor(x / CELL_SIZE);
      const wcy0 = Math.floor(y / CELL_SIZE);
      const cell0 = this.woodGrid.get((wcx0 + 10000) * 20000 + (wcy0 + 10000));
      if (cell0) {
        for (let i = 0; i < cell0.length; i++) {
          const w = this.woods[cell0[i]];
          if (w.kind === 'park' || w.surveyed) continue;
          if (this.pointInCanopy(x, y, w)) {
            transmission = Math.min(transmission, this.getCanopyTransmission(w, month1to12));
            if (transmission <= 0.25) hitDenseCanopy = true;
          }
        }
      }

      if (!hitDenseCanopy) {
        const maxWoodH = Math.max(DEFAULT_CANOPY_HEIGHT, this.maxWoodHeight);
        const maxWoodDist = Math.min(90, Math.max(14, (maxWoodH - PERSON_HEIGHT + 8) / tanAlt));
        const woodStamp = this.nextWoodStamp();
        let wcx = wcx0;
        let wcy = wcy0;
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
              const kind = w.kind ?? 'wood';
              if (kind === 'park' || w.surveyed) continue;
              const wTopZ = (this.woodBaseZ ? this.woodBaseZ[wIdx] : 0) + (w.h ?? DEFAULT_CANOPY_HEIGHT);
              const wMaxDist = (wTopZ - pedZ) / tanAlt;
              if (wMaxDist < wtCurrent || wMaxDist <= 0.4) continue;
              const [minX, minY, maxX, maxY] = w.b;
              const cappedDist = Math.min(maxWoodDist, wMaxDist);
              if (!rayIntersectsAABB(x, y, dx, dy, cappedDist, minX, minY, maxX, maxY)) continue;
              const hitDist = rayHitPolygon(x, y, dx, dy, cappedDist, w.r);
              if (hitDist >= 0.4 && hitDist <= wMaxDist) {
                // Skip if hit point enters an interior clearing rather than canopy body
                const probeT = Math.min(wMaxDist, hitDist + 0.6);
                if (w.holes && w.holes.length > 0) {
                  const px = x + dx * probeT;
                  const py = y + dy * probeT;
                  let inHole = false;
                  for (let hi = 0; hi < w.holes.length; hi++) {
                    if (pointInRing(px, py, w.holes[hi])) {
                      inHole = true;
                      break;
                    }
                  }
                  if (inHole) continue;
                }
                transmission = Math.min(transmission, this.getCanopyTransmission(w, month1to12));
                if (transmission <= 0.25) {
                  hitDenseCanopy = true;
                  break;
                }
              }
            }
          }
          if (hitDenseCanopy) break;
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
    }

    // 4. Individual OSM trees & tree rows (boulevard & park shade parity with 3D WebGL map)
    if (!hitDenseCanopy && this.trees.length > 0) {
      const maxTreeDist = Math.min(45, Math.max(10, (Math.max(8, this.maxTreeHeight) - PERSON_HEIGHT + 4) / tanAlt));
      const treeStamp = this.nextTreeStamp();
      let tcx = Math.floor(x / CELL_SIZE);
      let tcy = Math.floor(y / CELL_SIZE);
      const tNextX = stepX > 0 ? (tcx + 1) * CELL_SIZE : tcx * CELL_SIZE;
      const tNextY = stepY > 0 ? (tcy + 1) * CELL_SIZE : tcy * CELL_SIZE;
      let ttMaxX = stepX !== 0 ? (tNextX - x) / dx : Infinity;
      let ttMaxY = stepY !== 0 ? (tNextY - y) / dy : Infinity;
      let ttCurrent = 0;

      while (ttCurrent <= maxTreeDist) {
        const tCell = this.treeGrid.get((tcx + 10000) * 20000 + (tcy + 10000));
        if (tCell) {
          for (let i = 0; i < tCell.length; i++) {
            const tIdx = tCell[i];
            if (this._treeStamp[tIdx] === treeStamp) continue;
            this._treeStamp[tIdx] = treeStamp;
            const tr = this.trees[tIdx];
            const tTopZ = (this.treeBaseZ ? this.treeBaseZ[tIdx] : 0) + tr.h;
            const tMaxDist = (tTopZ - pedZ) / tanAlt;
            if (tMaxDist <= 0) continue;

            const vx = tr.x - x;
            const vy = tr.y - y;
            const proj = vx * dx + vy * dy;
            if (proj < -tr.rad || proj > Math.min(maxTreeDist, tMaxDist) + tr.rad) continue;
            const perpSq = vx * vx + vy * vy - proj * proj;
            const effRad = tr.rad * 1.05;
            if (perpSq <= effRad * effRad) {
              transmission = Math.min(transmission, this.getTreeTransmission(tr, month1to12));
              if (transmission <= 0.25) break;
            }
          }
        }
        if (transmission <= 0.25) break;
        if (ttMaxX < ttMaxY) {
          ttCurrent = ttMaxX;
          ttMaxX += tDeltaX;
          tcx += stepX;
        } else {
          ttCurrent = ttMaxY;
          ttMaxY += tDeltaY;
          tcy += stepY;
        }
      }
    }

    // 5. Fallback open-park subtle ambient shade only if nothing denser shaded the point
    if (transmission >= 0.99 && this.woods.length > 0) {
      const wcx0 = Math.floor(x / CELL_SIZE);
      const wcy0 = Math.floor(y / CELL_SIZE);
      const cell0 = this.woodGrid.get((wcx0 + 10000) * 20000 + (wcy0 + 10000));
      if (cell0) {
        for (let i = 0; i < cell0.length; i++) {
          const w = this.woods[cell0[i]];
          if (w.kind !== 'park' || w.surveyed) continue;
          if (this.pointInCanopy(x, y, w)) {
            transmission = Math.min(transmission, this.getCanopyTransmission(w, month1to12));
            break;
          }
        }
      }
    }

    return transmission;
  }

  isPointInSun(x: number, y: number, sun: SunPosition, month1to12 = 6): boolean {
    return this.getPointSunTransmission(x, y, sun, month1to12) >= 0.5;
  }

  private distanceToNearestBuilding(
    x: number,
    y: number,
    dx: number,
    dy: number,
    maxDist = MAX_FACADE_PROBE_DIST
  ): number {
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
          for (const ring of b.holes ? [b.r, ...b.holes] : [b.r]) {
            const hit = rayHitPolygon(x, y, dx, dy, best, ring);
            if (hit >= 0.1 && hit < best) best = hit;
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
  ): {
    transmission: number;
    shadeTransmission: number;
    inSun: boolean;
    inShade: boolean;
    sunnySide: SunnySide;
  } {
    if (!sun.isDay) {
      return {
        transmission: 0,
        shadeTransmission: 0,
        inSun: false,
        inShade: true,
        sunnySide: 'none',
      };
    }

    const centerTrans = this.getPointSunTransmission(x, y, sun, month1to12);

    // Narrow footpaths & park trails: stay on the actual centerline instead of jumping 3.2 m sideways
    if (defaultHalfWidth <= 1.8) {
      const inSun = centerTrans >= 0.5;
      return {
        transmission: centerTrans,
        shadeTransmission: centerTrans,
        inSun,
        inShade: !inSun,
        sunnySide: inSun ? 'both' : 'none',
      };
    }

    const nx = -ty;
    const ny = tx;
    const leftFacadeDist = this.distanceToNearestBuilding(x, y, nx, ny, MAX_FACADE_PROBE_DIST);
    const rightFacadeDist = this.distanceToNearestBuilding(x, y, -nx, -ny, MAX_FACADE_PROBE_DIST);
    const leftOffset =
      leftFacadeDist < MAX_FACADE_PROBE_DIST
        ? Math.max(0.8, Math.min(leftFacadeDist - 1.2, 16.0))
        : defaultHalfWidth;
    const rightOffset =
      rightFacadeDist < MAX_FACADE_PROBE_DIST
        ? Math.max(0.8, Math.min(rightFacadeDist - 1.2, 16.0))
        : defaultHalfWidth;

    const lx = x + nx * leftOffset;
    const ly = y + ny * leftOffset;
    const rx = x - nx * rightOffset;
    const ry = y - ny * rightOffset;

    const leftValid = !this.isInsideBuilding(lx, ly);
    const rightValid = !this.isInsideBuilding(rx, ry);
    const leftTrans = leftValid ? this.getPointSunTransmission(lx, ly, sun, month1to12) : NaN;
    const rightTrans = rightValid ? this.getPointSunTransmission(rx, ry, sun, month1to12) : NaN;

    const leftSunny = leftValid && leftTrans >= 0.5;
    const rightSunny = rightValid && rightTrans >= 0.5;
    const sunnySide: SunnySide =
      leftSunny && rightSunny ? 'both' : leftSunny ? 'left' : rightSunny ? 'right' : 'none';

    const transmission = Math.max(
      leftValid ? leftTrans : 0,
      rightValid ? rightTrans : 0,
      centerTrans
    );
    // Shade-seeking pedestrians pick the shadiest walkable sidewalk (not the sunniest lane!)
    let shadeTransmission = Infinity;
    if (leftValid) shadeTransmission = Math.min(shadeTransmission, leftTrans);
    if (rightValid) shadeTransmission = Math.min(shadeTransmission, rightTrans);
    if (!Number.isFinite(shadeTransmission)) shadeTransmission = centerTrans;

    return {
      transmission,
      shadeTransmission,
      inSun: transmission >= 0.5,
      inShade: shadeTransmission < 0.5,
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

/** Distances at which a ray crosses the sides of a closed ring */
function collectRayCrossings(
  ox: number,
  oy: number,
  dx: number,
  dy: number,
  ring: [number, number][],
  out: number[]
): void {
  // Signed side of each vertex: a shared corner counts for exactly one of its two edges
  for (let i = 0; i + 1 < ring.length; i++) {
    const ax = ring[i][0] - ox;
    const ay = ring[i][1] - oy;
    const bx = ring[i + 1][0] - ox;
    const by = ring[i + 1][1] - oy;
    const sideA = dx * ay - dy * ax;
    const sideB = dx * by - dy * bx;
    if (sideA > 0 === sideB > 0) continue;
    const u = sideA / (sideA - sideB);
    const t = (ax + (bx - ax) * u) * dx + (ay + (by - ay) * u) * dy;
    if (t > 0) out.push(t);
  }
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
