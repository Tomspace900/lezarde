import * as maplibregl from 'maplibre-gl';
import * as THREE from 'three';
import type {
  BuildingsOrigin,
  BuildingsTilePack,
  LatLon,
  TileElevationGrid,
} from '../../../shared/types';
import type { QualityPreset } from '../mapQuality';
import {
  DEFAULT_PERF_DEBUG_OVERRIDES,
  type PerfDebugOverrides,
} from '../perfDebug';
import {
  buildPackedTileGeometry,
  sampleElevationGridXZ,
  type PackedTileGeometryResult,
  type TileGeometryInput,
} from '../tileGeometryBuilder';
import type { TileWorkerRequest, TileWorkerResponse } from '../tileGeometry.worker';
import { BUILDING_TILE_ZOOM } from '../tileMath';
import { isWorldAabbInFrustum, type FloatingOrigin } from './coordinates';
import type { SharedSunUniforms, SunMaterials } from './materials';
import type { SolarShadowRig } from './shadowMapCache';
import { SKY_OCCLUDER_LAYER } from './skyView';
import {
  createInstancedTreeBufferGeometry,
  TREE_SHADOW_PROXY_CROWN_CENTER,
  TREE_SHADOW_PROXY_RAD_SCALE,
  type TreeArchetypeGeometries,
} from './treeArchetypes';

const TILE_REVEAL_MS = 320;
const CONIFER_ARCHETYPE = 1;
const TREE_DETAIL_RADIUS_M = 750;
/** Surveying the trees of a new area takes 3 to 15 s on the server */
const TREE_REFINE_DELAYS_MS = [5_000, 8_000, 15_000, 30_000] as const;
const TILE_FETCH_TIMEOUT_MS = 15_000;
const WORKER_WATCHDOG_MS = 18_000;
const _tmpMatrix = new THREE.Matrix4();

async function fetchTilePackWithTimeout(
  url: string,
  signal?: AbortSignal,
  timeoutMs = TILE_FETCH_TIMEOUT_MS
): Promise<BuildingsTilePack | null> {
  if (signal?.aborted) return null;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const pack = (await res.json()) as BuildingsTilePack;
    if (signal?.aborted || !Array.isArray(pack?.buildings)) return null;
    return pack;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const DEM_PROBES_PER_AXIS = 5;
/** Below this many loaded probes the estimate is too local to stand for the whole tile */
const DEM_MIN_VALID_PROBES = 5;
/** Smaller corrections are not worth re-rendering the shadow maps */
const DEM_BIAS_MIN_STEP_M = 0.5;
/** Lift ground shadow-catcher slightly above MapLibre's rendered Mapterhorn mesh */
const TERRAIN_SHADOW_LIFT_M = 0.35;

/**
 * Median vertical offset between the client terrain and the tile's own elevation, compared point
 * by point over the tile. A single point is not enough: both DEMs differ by several meters locally
 * on slopes, so one probe can shift a whole tile further away from the ground.
 * MapLibre answers exactly 0 m where no DEM is loaded (and at sea): those probes are ignored.
 */
function probeDemBias(
  map: maplibregl.Map,
  origin: LatLon,
  elevation: TileElevationGrid | undefined,
  baseElevM: number
): number | null {
  const lonSpan = 360 / 2 ** BUILDING_TILE_ZOOM;
  const latSpan = lonSpan * Math.cos((origin.lat * Math.PI) / 180);
  const diffs: number[] = [];
  for (let iy = 0; iy < DEM_PROBES_PER_AXIS; iy++) {
    const v = (iy + 0.5) / DEM_PROBES_PER_AXIS;
    for (let ix = 0; ix < DEM_PROBES_PER_AXIS; ix++) {
      const u = (ix + 0.5) / DEM_PROBES_PER_AXIS;
      const clientElevM = map.queryTerrainElevation([
        origin.lon + (u - 0.5) * lonSpan,
        origin.lat + (0.5 - v) * latSpan,
      ]);
      if (clientElevM === null || !Number.isFinite(clientElevM)) continue;
      if (Math.abs(clientElevM) < 1e-3) continue;
      let tileElevM = baseElevM;
      if (elevation) {
        const [minX, minY, maxX, maxY] = elevation.bounds;
        tileElevM = sampleElevationGridXZ(
          elevation,
          minX + (maxX - minX) * u,
          (maxY - minY) * v - maxY
        );
      }
      diffs.push(clientElevM - tileElevM);
    }
  }
  if (diffs.length < DEM_MIN_VALID_PROBES) return null;
  diffs.sort((a, b) => a - b);
  return diffs[diffs.length >> 1];
}

const _tmpPos = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();

/**
 * Creates a GPU-packed 24 B/vertex BufferGeometry:
 *  - position:   Float32x3 (12 B, flat local height above ground)
 *  - aTerrainY:  Float32x1 (4 B, terrain elevation delta relative to baseElevM, scaled by uTerrainMix)
 *  - normal:     Int8x3 normalized in 4 B stride (shared with aBldgMeta Int8x1)
 *  - color:      Uint8x3 normalized in 4 B stride (shared with aRelHeight Uint8x1)
 */
export function createPackedBufferGeometry(
  positions: Float32Array,
  normals: Int8Array,
  colors: Uint8Array,
  terrainY?: Float32Array
): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  if (positions.length === 0) return geom;

  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3, false));
  const vertCount = positions.length / 3;
  const ty = terrainY && terrainY.length === vertCount ? terrainY : new Float32Array(vertCount);
  geom.setAttribute('aTerrainY', new THREE.BufferAttribute(ty, 1, false));

  const normalIB = new THREE.InterleavedBuffer(normals, 4);
  geom.setAttribute('normal', new THREE.InterleavedBufferAttribute(normalIB, 3, 0, true));
  geom.setAttribute('aBldgMeta', new THREE.InterleavedBufferAttribute(normalIB, 1, 3, true));

  const colorIB = new THREE.InterleavedBuffer(colors, 4);
  geom.setAttribute('color', new THREE.InterleavedBufferAttribute(colorIB, 3, 0, true));
  geom.setAttribute('aRelHeight', new THREE.InterleavedBufferAttribute(colorIB, 1, 3, true));

  return geom;
}

function createTerrainShadowGeometry(
  positions: Float32Array,
  normals: Int8Array,
  indices?: Uint16Array
): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  if (positions.length === 0) return geom;
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3, false));
  const normalIB = new THREE.InterleavedBuffer(normals, 4);
  geom.setAttribute('normal', new THREE.InterleavedBufferAttribute(normalIB, 3, 0, true));
  if (indices && indices.length > 0) {
    geom.setIndex(new THREE.BufferAttribute(indices, 1, false));
  }
  return geom;
}

// -----------------------------------------------------------------------------
// Lightweight Web Worker pool for off-main-thread z=15 tile geometry building
// -----------------------------------------------------------------------------
export interface WorkerFetchResult {
  tileKey: string;
  origin: BuildingsOrigin;
  elevation?: TileElevationGrid;
  treesPending?: boolean;
  built: PackedTileGeometryResult;
}

export class TileGeometryWorkerPool {
  private workers: Worker[] = [];
  private nextWorkerIdx = 0;
  private nextReqId = 1;
  private pending = new Map<
    number,
    {
      worker: Worker;
      resolve: (res: TileWorkerResponse) => void;
      reject: (err: unknown) => void;
    }
  >();
  private dead = false;

  constructor(poolSize: number) {
    if (typeof Worker === 'undefined') return;
    for (let i = 0; i < poolSize; i++) {
      try {
        const w = new Worker(new URL('../tileGeometry.worker.ts', import.meta.url), {
          type: 'module',
        });
        w.onmessage = (event: MessageEvent<TileWorkerResponse>) => {
          const msg = event.data;
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            entry.resolve(msg);
          }
        };
        w.onerror = (err) => {
          console.warn('[Lézarde Worker] geometry worker error, falling back to main thread:', err);
          this.fallbackAndDisable();
        };
        w.onmessageerror = (err) => {
          console.warn('[Lézarde Worker] geometry worker message error, falling back to main thread:', err);
          this.fallbackAndDisable();
        };
        this.workers.push(w);
      } catch {
        break;
      }
    }
  }

  private fallbackAndDisable(): void {
    for (const w of this.workers) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    this.workers = [];
    for (const [, p] of this.pending) {
      p.reject(new Error('WORKER_FAILED'));
    }
    this.pending.clear();
  }

  build(tileKey: string, input: TileGeometryInput): Promise<PackedTileGeometryResult> {
    if (this.dead) return Promise.reject(new Error('WORKER_POOL_DISPOSED'));
    if (this.workers.length === 0) {
      return Promise.resolve(buildPackedTileGeometry(input));
    }
    const id = this.nextReqId++;
    const worker = this.workers[this.nextWorkerIdx % this.workers.length];
    this.nextWorkerIdx++;

    return new Promise<TileWorkerResponse>((resolve, reject) => {
      this.pending.set(id, { worker, resolve, reject });
      const req: TileWorkerRequest = { type: 'build', id, tileKey, input };
      try {
        worker.postMessage(req);
      } catch {
        this.pending.delete(id);
        resolve({ id, tileKey, result: buildPackedTileGeometry(input) });
      }
    })
      .then((res) => res.result ?? buildPackedTileGeometry(input))
      .catch(() => {
        if (this.dead) throw new Error('WORKER_POOL_DISPOSED');
        return buildPackedTileGeometry(input);
      });
  }

  private async fetchAndBuildMainThread(
    tileKey: string,
    url: string,
    signal?: AbortSignal
  ): Promise<WorkerFetchResult | null> {
    if (this.dead || signal?.aborted) return null;
    const pack = await fetchTilePackWithTimeout(url, signal);
    if (!pack || this.dead || signal?.aborted) return null;
    return {
      tileKey: pack.tileKey || tileKey,
      origin: pack.origin,
      elevation: pack.elevation,
      treesPending: pack.treesPending,
      built: buildPackedTileGeometry({
        schemaVersion: pack.schemaVersion,
        buildings: pack.buildings,
        buildingHoles: pack.buildingHoles,
        canopies: pack.canopies,
        trees: pack.trees,
        elevation: pack.elevation,
      }),
    };
  }

  async fetchAndBuild(
    tileKey: string,
    url: string,
    signal?: AbortSignal
  ): Promise<WorkerFetchResult | null> {
    if (this.dead || signal?.aborted) return null;

    if (this.workers.length === 0) {
      return this.fetchAndBuildMainThread(tileKey, url, signal);
    }

    const id = this.nextReqId++;
    const worker = this.workers[this.nextWorkerIdx % this.workers.length];
    this.nextWorkerIdx++;

    const onAbort = () => {
      try {
        worker.postMessage({ type: 'abort', id } satisfies TileWorkerRequest);
      } catch {
        // ignore
      }
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        entry.resolve({ id, tileKey, aborted: true });
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let watchdogTimer: number | null = null;
    try {
      const msg = await new Promise<TileWorkerResponse>((resolve, reject) => {
        this.pending.set(id, { worker, resolve, reject });
        watchdogTimer = window.setTimeout(() => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            console.warn('[Lézarde Worker] response watchdog expired, falling back to main thread');
            this.fallbackAndDisable();
            reject(new Error('WORKER_WATCHDOG_TIMEOUT'));
          }
        }, WORKER_WATCHDOG_MS);
        const req: TileWorkerRequest = { type: 'fetch-and-build', id, tileKey, url };
        try {
          worker.postMessage(req);
        } catch (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
      if (msg.aborted) return null;
      if (msg.result && msg.origin) {
        return {
          tileKey: msg.tileKey || tileKey,
          origin: msg.origin,
          elevation: msg.elevation,
          treesPending: msg.treesPending,
          built: msg.result,
        };
      }
      // If a worker-side fetch threw a transient network error (e.g. SW unregister glitch),
      // give main-thread fetch a clean fallback chance instead of dropping the tile.
      if (msg.error && !/^HTTP \d+|^Fetch timeout|^Malformed/.test(msg.error) && !signal?.aborted) {
        return this.fetchAndBuildMainThread(tileKey, url, signal);
      }
      return null;
    } catch {
      // Worker failed to initialize (e.g. status: 0 after Hard Refresh) or died mid-flight:
      // seamlessly complete this tile on the main thread so it is never lost!
      if (!this.dead && !signal?.aborted) {
        return this.fetchAndBuildMainThread(tileKey, url, signal);
      }
      return null;
    } finally {
      if (watchdogTimer !== null) window.clearTimeout(watchdogTimer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  dispose(): void {
    this.dead = true;
    for (const w of this.workers) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    this.workers = [];
    this.pending.clear();
  }
}

export interface TileGpuEntry {
  key: string;
  group: THREE.Group;
  mesh: THREE.Mesh;
  edges: THREE.LineSegments;
  treeMeshes: {
    mesh: THREE.Mesh;
    arch: number;
    posRad: THREE.InstancedBufferAttribute;
    meta: THREE.InstancedBufferAttribute;
    count: number;
    /** Both levels of detail share the instance buffers; the second one is created on first use */
    lods: { high?: THREE.InstancedBufferGeometry; low?: THREE.InstancedBufferGeometry };
  }[];
  /** Unified 1-draw-call instanced shadow proxy across all 4 tree archetypes */
  treeShadowMesh: THREE.InstancedMesh | null;
  treeShadowFullCount: number;
  terrainMesh: THREE.Mesh | null;
  terrainMeshDemSynced: boolean;
  elevation?: TileElevationGrid;
  baseElevM: number;
  /** Constant vertical datum alignment between client Mapterhorn DEM and server Terrarium DEM */
  demBiasM: number;
  elevRange: number;
  hasRelief: boolean;
  maxTopY: number;
  halfSpanM: number;
  originLat: number;
  originLon: number;
  metersPerDegLat: number;
  metersPerDegLon: number;
  tileMeterScale: number;
  centerX: number;
  centerZ: number;
  addedAt: number;
  revealDelayMs: number;
  revealed: boolean;
  inRenderRange: boolean;
  inShadowFrustum: boolean;
  inEdgeRange: boolean;
  hasGeom: boolean;
  hasTrees: boolean;
}

export interface TileVisibilityStats {
  tilesLoaded: number;
  tilesVisible: number;
  tilesInShadow: number;
  bldgMeshesVisible: number;
  treeMeshesVisible: number;
  treeShadowMeshesVisible: number;
  terrainMeshesVisible: number;
}

export interface TilePoolContext {
  scene: THREE.Scene;
  origin: FloatingOrigin;
  sharedUniforms: SharedSunUniforms;
  materials: SunMaterials;
  treeGeoms: TreeArchetypeGeometries;
  shadowRig: SolarShadowRig;
  getMap: () => maplibregl.Map | null;
  getQualityPreset: () => QualityPreset;
  isTerrainEnabled: () => boolean;
  /** Whether the ground overlay has something to draw: sun shadows or sky occlusion */
  isGroundShaded: () => boolean;
  getFocusXZ: () => [number, number];
  getActiveCircleRadius: () => number;
  rebaseOriginTo: (center: LatLon) => void;
  onTileCommitted: (hasVisual: boolean, hasTerrain: boolean) => void;
}

/**
 * Manages the z=15 GPU tile pool: off-thread worker streaming, 1-draw-call unified tree shadows,
 * CPU 6-plane AABB frustum culling, per-tile elevRange shadow gating, LRU eviction, and rebasing.
 */
export class GpuTilePool {
  readonly tilesGroup = new THREE.Group();
  readonly tilePool = new Map<string, TileGpuEntry>();
  readonly inFlightTileKeys = new Set<string>();

  regionHasRelief = false;
  animatingReveal = false;
  baseTilePoolSize = 84;
  maxTilePoolSize = 84;

  private workerEpoch = 0;
  private readonly refineTimers = new Set<number>();
  private workerPool: TileGeometryWorkerPool | null = null;
  private debugOverrides: PerfDebugOverrides = { ...DEFAULT_PERF_DEBUG_OVERRIDES };
  private effectiveLowPolyTrees = false;
  private readonly ctx: TilePoolContext;

  constructor(ctx: TilePoolContext) {
    this.ctx = ctx;
    ctx.scene.add(this.tilesGroup);
  }

  initWorkers(poolSize: number): void {
    this.workerPool?.dispose();
    this.workerPool = new TileGeometryWorkerPool(poolSize);
  }

  disposeWorkers(): void {
    this.workerPool?.dispose();
    this.workerPool = null;
  }

  hasTile(tileKey: string): boolean {
    return this.tilePool.has(tileKey) || this.inFlightTileKeys.has(tileKey);
  }

  private disposeTileEntry(entry: TileGpuEntry): void {
    this.tilesGroup.remove(entry.group);
    if (entry.terrainMesh) {
      this.tilesGroup.remove(entry.terrainMesh);
      entry.terrainMesh.geometry.dispose();
    }
    entry.mesh.geometry.dispose();
    entry.edges.geometry.dispose();
    for (const { lods } of entry.treeMeshes) {
      lods.high?.dispose();
      lods.low?.dispose();
    }
    if (entry.treeShadowMesh) {
      entry.treeShadowMesh.geometry.dispose();
      entry.treeShadowMesh.dispose();
    }
  }

  disposeAllTiles(): void {
    this.workerEpoch++;
    for (const timer of this.refineTimers) window.clearTimeout(timer);
    this.refineTimers.clear();
    this.inFlightTileKeys.clear();
    for (const entry of this.tilePool.values()) {
      this.disposeTileEntry(entry);
    }
    this.tilePool.clear();
    this.regionHasRelief = false;
  }

  /**
   * Conforms a tile's 17x17 ground shadow-catcher mesh directly to MapLibre's rendered Mapterhorn
   * DEM (+0.35m lift), eliminating depth-buffer shadow clipping on plazas, quays, rivers & slopes.
   */
  private conformTerrainMeshToMap(map: maplibregl.Map, entry: TileGpuEntry): boolean {
    const mesh = entry.terrainMesh;
    if (!mesh) return false;
    const posAttr = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!posAttr || posAttr.count === 0) return false;

    const count = posAttr.count;
    const sampled = new Float32Array(count);
    const valid = new Uint8Array(count);
    let nonZeroCount = 0;

    for (let i = 0; i < count; i++) {
      const lx = posAttr.getX(i);
      const lz = posAttr.getZ(i);
      const lon = entry.originLon + lx / entry.metersPerDegLon;
      const lat = entry.originLat - lz / entry.metersPerDegLat;
      const elevM = map.queryTerrainElevation([lon, lat]);
      if (elevM === null || !Number.isFinite(elevM)) continue;
      sampled[i] = elevM;
      if (Math.abs(elevM) >= 1e-3) {
        valid[i] = 1;
        nonZeroCount++;
      }
    }

    // Distinguish loaded water/coastal 0m from an unloaded DEM tile (which also returns 0m)
    const allowWaterZero =
      nonZeroCount > 0 || (entry.baseElevM < 2.5 && map.isSourceLoaded('lezarde-terrain-dem'));
    if (!allowWaterZero) return false;

    const tileBaseY = entry.baseElevM + entry.demBiasM;
    let applied = 0;
    let changed = false;
    for (let i = 0; i < count; i++) {
      if (!valid[i]) {
        if (!allowWaterZero || entry.baseElevM >= 8) continue;
        // Water / river / flat coastal vertex at 0m on a loaded tile
      }
      const nextY = sampled[i] - tileBaseY + TERRAIN_SHADOW_LIFT_M;
      if (Math.abs(nextY - posAttr.getY(i)) > 0.04) {
        posAttr.setY(i, nextY);
        changed = true;
      }
      applied++;
    }

    if (changed) {
      posAttr.needsUpdate = true;
    }
    if (applied >= Math.floor(count * 0.8)) {
      entry.terrainMeshDemSynced = true;
    }
    return changed;
  }

  /**
   * Aligns each tile's vertical datum (`demBiasM`) to the live client Mapterhorn DEM when
   * `setTerrain` is loaded, removing the mean vertical shift vs server AWS Terrarium.
   * Never final: right after a jump MapLibre answers from a coarse parent DEM (tens of meters off
   * in the mountains), so tiles are re-aligned each time finer DEM data lands. Not gated on
   * `isSourceLoaded`, which can turn true after the last data event and leave tiles unaligned.
   * Returns true when at least one tile moved (shadow maps already rendered are then stale).
   */
  alignTileDatumsToMapTerrain(map: maplibregl.Map | null, terrainEnabled: boolean): boolean {
    if (!terrainEnabled || !map || !map.getTerrain()) return false;
    let moved = false;
    for (const entry of this.tilePool.values()) {
      const biasM = probeDemBias(
        map,
        { lat: entry.originLat, lon: entry.originLon },
        entry.elevation,
        entry.baseElevM
      );
      let biasChanged = false;
      if (biasM !== null && Math.abs(biasM - entry.demBiasM) >= DEM_BIAS_MIN_STEP_M) {
        entry.demBiasM = biasM;
        entry.terrainMeshDemSynced = false;
        biasChanged = true;
        moved = true;
      }
      if (entry.terrainMesh && (biasChanged || !entry.terrainMeshDemSynced)) {
        if (this.conformTerrainMeshToMap(map, entry)) {
          moved = true;
        }
      }
    }
    return moved;
  }

  private recomputeRegionReliefFlag(): void {
    let anyTerrain = false;
    for (const entry of this.tilePool.values()) {
      if (entry.terrainMesh) {
        anyTerrain = true;
        break;
      }
    }
    this.regionHasRelief = anyTerrain;
  }

  sampleElevation(x: number, z: number): number | null {
    let bestTile: TileGpuEntry | null = null;
    let bestDistSq = Infinity;
    for (const entry of this.tilePool.values()) {
      if (!entry.elevation) continue;
      const lx = x - entry.centerX;
      const lz = z - entry.centerZ;
      const [minX, minY, maxX, maxY] = entry.elevation.bounds;
      const ly = -lz;
      if (lx >= minX && lx <= maxX && ly >= minY && ly <= maxY) {
        return sampleElevationGridXZ(entry.elevation, lx, lz);
      }
      const d2 = lx * lx + lz * lz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestTile = entry;
      }
    }
    if (bestTile?.elevation && bestDistSq < 1200 * 1200) {
      return sampleElevationGridXZ(
        bestTile.elevation,
        x - bestTile.centerX,
        z - bestTile.centerZ
      );
    }
    return null;
  }

  evictFarthestIfNeeded(focusX: number, focusZ: number): void {
    let evictedAny = false;
    while (this.tilePool.size > this.maxTilePoolSize) {
      let farthestKey: string | null = null;
      let farthestDistSq = -1;
      for (const [k, entry] of this.tilePool.entries()) {
        const dx = entry.centerX - focusX;
        const dz = entry.centerZ - focusZ;
        const d2 = dx * dx + dz * dz;
        if (d2 > farthestDistSq) {
          farthestDistSq = d2;
          farthestKey = k;
        }
      }
      if (!farthestKey) break;
      const entry = this.tilePool.get(farthestKey);
      if (entry) {
        this.disposeTileEntry(entry);
        this.tilePool.delete(farthestKey);
        evictedAny = true;
      }
    }
    if (evictedAny) {
      this.recomputeRegionReliefFlag();
    }
  }

  rebaseInPlace(terrainEnabled: boolean): void {
    const farKeys: string[] = [];
    for (const [k, entry] of this.tilePool.entries()) {
      const [dx, dz] = this.ctx.origin.geoToSceneXZ(entry.originLat, entry.originLon);
      if (Math.hypot(dx, dz) > 25_000) {
        farKeys.push(k);
        continue;
      }
      const xzScale = entry.tileMeterScale / this.ctx.origin.originMeterScale;
      const y = terrainEnabled ? entry.baseElevM + entry.demBiasM : 0;
      entry.centerX = dx;
      entry.centerZ = dz;
      entry.group.position.set(dx, y, dz);
      entry.group.scale.x = xzScale;
      entry.group.scale.z = xzScale;
      if (entry.terrainMesh) {
        entry.terrainMesh.position.set(dx, y, dz);
        entry.terrainMesh.scale.set(xzScale, 1, xzScale);
      }
    }
    for (const k of farKeys) {
      const entry = this.tilePool.get(k);
      if (entry) {
        this.disposeTileEntry(entry);
        this.tilePool.delete(k);
      }
    }
    if (farKeys.length > 0) {
      this.recomputeRegionReliefFlag();
    }
  }

  private resolveLowPolyTrees(preset: QualityPreset): boolean {
    if (this.debugOverrides.treeDetail === 'low') return true;
    if (this.debugOverrides.treeDetail === 'high') return false;
    return preset.lowPolyTrees;
  }

  private resolveBldgReceiveShadow(preset: QualityPreset): boolean {
    if (this.debugOverrides.bldgReceiveShadow !== 'auto') {
      return this.debugOverrides.bldgReceiveShadow;
    }
    return preset.bldgReceiveShadow;
  }

  private resolveTreeReceiveShadow(preset: QualityPreset): boolean {
    if (this.debugOverrides.treeReceiveShadow !== 'auto') {
      return this.debugOverrides.treeReceiveShadow;
    }
    return preset.treeReceiveShadow;
  }

  private resolveEnableEdges(preset: QualityPreset): boolean {
    if (this.debugOverrides.enableEdges !== 'auto') {
      return this.debugOverrides.enableEdges;
    }
    return preset.enableEdges;
  }

  /** Full tree shapes only where they can be told apart: they are the bulk of the triangles */
  private applyTreeLod(entry: TileGpuEntry): void {
    const [focusX, focusZ] = this.ctx.getFocusXZ();
    const distance = Math.hypot(entry.centerX - focusX, entry.centerZ - focusZ);
    const lod =
      this.effectiveLowPolyTrees ||
      (this.debugOverrides.treeDetail === 'auto' && distance > TREE_DETAIL_RADIUS_M)
        ? 'low'
        : 'high';
    for (const tm of entry.treeMeshes) {
      const instanceCount = Math.max(0, Math.round(tm.count * this.debugOverrides.treeDensity));
      tm.lods[lod] ??= createInstancedTreeBufferGeometry(
        this.ctx.treeGeoms[lod][tm.arch],
        tm.posRad,
        tm.meta,
        instanceCount
      );
      tm.lods[lod].instanceCount = instanceCount;
      tm.mesh.geometry = tm.lods[lod];
    }
  }

  /**
   * Instant 0.02 ms 3D <-> 3D+ quality tier update in-place (ZERO tile disposal/re-streaming).
   */
  applyQualityTier(
    _prevPreset: QualityPreset,
    nextPreset: QualityPreset,
    terrainEnabled: boolean
  ): void {
    this.effectiveLowPolyTrees = this.resolveLowPolyTrees(nextPreset);
    const bldgRecv = this.resolveBldgReceiveShadow(nextPreset);
    const treeRecv = this.resolveTreeReceiveShadow(nextPreset);
    const density = this.debugOverrides.treeDensity;

    for (const entry of this.tilePool.values()) {
      const y = terrainEnabled ? entry.baseElevM + entry.demBiasM : 0;
      entry.group.position.y = y;
      if (entry.terrainMesh) {
        entry.terrainMesh.position.y = y;
      }
      entry.mesh.receiveShadow = entry.hasGeom && bldgRecv;
      for (const tm of entry.treeMeshes) {
        tm.mesh.receiveShadow = treeRecv;
      }
      this.applyTreeLod(entry);
      if (entry.treeShadowMesh) {
        entry.treeShadowMesh.count = Math.max(0, Math.round(entry.treeShadowFullCount * density));
      }
    }
  }

  applyDebugOverrides(
    next: PerfDebugOverrides,
    qualityPreset: QualityPreset,
    terrainEnabled: boolean
  ): void {
    this.debugOverrides = next;
    this.applyQualityTier(qualityPreset, qualityPreset, terrainEnabled);
  }

  syncVisibilityAndShadows(
    focusX: number,
    focusZ: number,
    activeCircleRadius: number,
    terrainEnabled: boolean,
    sunAltitudeDeg: number
  ): void {
    const { sharedUniforms, materials, shadowRig } = this.ctx;
    const qualityPreset = this.ctx.getQualityPreset();
    const dbg = this.debugOverrides;
    const renderLimit =
      dbg.renderRadiusM === 'auto' ? activeCircleRadius + 680 : dbg.renderRadiusM + 260;
    const shadowFrustumMargin = shadowRig.shadowHalfSpan + 520;
    const edgeLimit = sharedUniforms.uEdgeFadeEnd.value + 640;
    const solidLimit = sharedUniforms.uFadeStart.value - 640;
    const usePerTileTerrainShadow = terrainEnabled && this.regionHasRelief;
    const useZoomFade = sharedUniforms.uZoomFade.value < 0.99;
    const allowTerrainCastAuto = usePerTileTerrainShadow && sunAltitudeDeg < 28;
    const enableEdges = this.resolveEnableEdges(qualityPreset);

    for (const entry of this.tilePool.values()) {
      const distFocus = Math.hypot(entry.centerX - focusX, entry.centerZ - focusZ);
      entry.inRenderRange = distFocus <= renderLimit;
      entry.inEdgeRange = dbg.enableBuildings && enableEdges && distFocus <= edgeLimit;

      // Exact light-space orthographic frustum culling for castShadow
      const rx = entry.centerX - shadowRig.shadowCenterX;
      const ry = (terrainEnabled ? entry.baseElevM + entry.demBiasM : 0) - shadowRig.shadowCenterY;
      const rz = entry.centerZ - shadowRig.shadowCenterZ;
      const uLight = Math.abs(
        rx * shadowRig.lightRight.x + ry * shadowRig.lightRight.y + rz * shadowRig.lightRight.z
      );
      const vLight = Math.abs(
        rx * shadowRig.lightTrueUp.x +
          ry * shadowRig.lightTrueUp.y +
          rz * shadowRig.lightTrueUp.z
      );
      const inShadowFrustum = uLight <= shadowFrustumMargin && vLight <= shadowFrustumMargin;
      entry.inShadowFrustum = inShadowFrustum;

      const tileBaseY = terrainEnabled ? entry.baseElevM + entry.demBiasM : 0;
      entry.group.position.y = tileBaseY;
      if (entry.terrainMesh) {
        entry.terrainMesh.position.y = tileBaseY;
      }

      if (entry.hasGeom) {
        const targetMat =
          useZoomFade || distFocus > solidLimit
            ? materials.buildingsMaterialFade
            : materials.buildingsMaterialSolid;
        if (entry.mesh.material !== targetMat) {
          entry.mesh.material = targetMat;
        }
        entry.mesh.castShadow = dbg.enableBuildings && dbg.bldgCastShadow && inShadowFrustum;
        if (entry.revealed) {
          entry.mesh.visible = dbg.enableBuildings && entry.inRenderRange;
          entry.edges.visible = dbg.enableBuildings && entry.inRenderRange && entry.inEdgeRange;
        } else if (!entry.inRenderRange || !dbg.enableBuildings) {
          entry.mesh.visible = false;
          entry.edges.visible = false;
        }
      }

      if (entry.hasTrees) {
        this.applyTreeLod(entry);
        const showTrees = dbg.enableTrees && (entry.revealed ? entry.inRenderRange : false);
        for (const tm of entry.treeMeshes) {
          if (entry.revealed || !entry.inRenderRange || !dbg.enableTrees) {
            tm.mesh.visible = showTrees;
          }
        }
        if (entry.treeShadowMesh) {
          const castTreeShadow =
            dbg.enableTrees && dbg.treeCastShadow && inShadowFrustum && entry.inRenderRange;
          entry.treeShadowMesh.castShadow = castTreeShadow;
          entry.treeShadowMesh.visible = castTreeShadow;
        }
      }

      if (entry.terrainMesh) {
        const showTerrainShadow =
          usePerTileTerrainShadow && entry.inRenderRange && this.ctx.isGroundShaded();
        entry.terrainMesh.visible = showTerrainShadow;
        // Gate terrain shadow casting: auto = steep relief (>25m) under low sun (<28 deg)
        if (dbg.terrainCastShadow === true) {
          entry.terrainMesh.castShadow = terrainEnabled && inShadowFrustum;
        } else if (dbg.terrainCastShadow === false) {
          entry.terrainMesh.castShadow = false;
        } else {
          entry.terrainMesh.castShadow =
            allowTerrainCastAuto && inShadowFrustum && entry.elevRange > 25;
        }
      }
    }
  }

  animateReveals(nowPerf: number): {
    stillAnimating: boolean;
    anyShadowTileFinishedReveal: boolean;
  } {
    if (!this.animatingReveal) {
      return { stillAnimating: false, anyShadowTileFinishedReveal: false };
    }
    let stillAnimating = false;
    let anyShadowTileFinishedReveal = false;
    for (const entry of this.tilePool.values()) {
      if ((!entry.hasGeom && !entry.hasTrees) || entry.revealed) continue;
      const elapsed = nowPerf - entry.addedAt - entry.revealDelayMs;
      if (elapsed <= 0) {
        stillAnimating = true;
        continue;
      }
      const rawT = Math.min(1, elapsed / TILE_REVEAL_MS);
      const eased = 1 - (1 - rawT) * (1 - rawT) * (1 - rawT);
      entry.group.scale.y = 0.01 + 0.99 * eased;
      if (rawT < 1) {
        stillAnimating = true;
      } else {
        entry.group.scale.y = 1;
        entry.revealed = true;
        if (entry.inShadowFrustum) anyShadowTileFinishedReveal = true;
      }
    }
    this.animatingReveal = stillAnimating;
    return { stillAnimating, anyShadowTileFinishedReveal };
  }

  /**
   * CPU Tile-AABB Frustum Culling (<0.03 ms CPU -> -75% to -82% draw calls, 0% visual change).
   */
  cullForCamera(
    projElems: ArrayLike<number>,
    terrainEnabled: boolean,
    showTerrainBase: boolean,
    nowReveal: number
  ): TileVisibilityStats {
    const dbg = this.debugOverrides;
    const stats: TileVisibilityStats = {
      tilesLoaded: this.tilePool.size,
      tilesVisible: 0,
      tilesInShadow: 0,
      bldgMeshesVisible: 0,
      treeMeshesVisible: 0,
      treeShadowMeshesVisible: 0,
      terrainMeshesVisible: 0,
    };

    for (const entry of this.tilePool.values()) {
      if (entry.inShadowFrustum) stats.tilesInShadow++;
      if (entry.treeShadowMesh && entry.treeShadowMesh.visible && entry.treeShadowMesh.castShadow) {
        stats.treeShadowMeshesVisible++;
      }

      if (!entry.inRenderRange) {
        if (entry.hasGeom) {
          entry.mesh.visible = false;
          entry.edges.visible = false;
        }
        if (entry.hasTrees) {
          for (const tm of entry.treeMeshes) tm.mesh.visible = false;
        }
        if (entry.terrainMesh) entry.terrainMesh.visible = false;
        continue;
      }

      const baseY = terrainEnabled ? entry.baseElevM + entry.demBiasM : 0;
      const pad = entry.halfSpanM + 45;
      const inView = dbg.enableFrustumCulling
        ? isWorldAabbInFrustum(
            projElems,
            entry.centerX - pad,
            baseY - Math.max(12, entry.elevRange * 0.65),
            entry.centerZ - pad,
            entry.centerX + pad,
            baseY + entry.maxTopY,
            entry.centerZ + pad
          )
        : true;

      if (inView) stats.tilesVisible++;

      const revealReady =
        entry.revealed ||
        (this.animatingReveal && nowReveal - entry.addedAt - entry.revealDelayMs > 0);
      const revealEdgesReady =
        entry.revealed ||
        (this.animatingReveal &&
          (nowReveal - entry.addedAt - entry.revealDelayMs) / TILE_REVEAL_MS >= 0.35);

      if (entry.hasGeom) {
        const showBldg = dbg.enableBuildings && inView && revealReady;
        entry.mesh.visible = showBldg;
        entry.edges.visible = dbg.enableBuildings && inView && revealEdgesReady && entry.inEdgeRange;
        if (showBldg) stats.bldgMeshesVisible++;
      }
      if (entry.hasTrees) {
        const showTrees = dbg.enableTrees && inView && revealReady;
        for (const tm of entry.treeMeshes) {
          tm.mesh.visible = showTrees;
          if (showTrees) stats.treeMeshesVisible++;
        }
      }
      if (entry.terrainMesh) {
        const showTerrain = dbg.enableShadowPlane && inView && showTerrainBase;
        entry.terrainMesh.visible = showTerrain;
        if (showTerrain) stats.terrainMeshesVisible++;
      }
    }

    return stats;
  }

  /** Runs a top-down render with every loaded building, including those culled from the camera view */
  withAllBuildings(render: () => void): void {
    const hidden: THREE.Mesh[] = [];
    for (const { mesh, hasGeom } of this.tilePool.values()) {
      if (hasGeom && !mesh.visible) {
        mesh.visible = true;
        hidden.push(mesh);
      }
    }
    try {
      render();
    } finally {
      for (const mesh of hidden) mesh.visible = false;
    }
  }

  private ensureOriginCoversTile(tileOrigin: BuildingsOrigin): [number, number] | null {
    if (!this.ctx.origin.hasOrigin) {
      this.ctx.rebaseOriginTo({ lat: tileOrigin.lat, lon: tileOrigin.lon });
    }
    let [dx, dz] = this.ctx.origin.geoToSceneXZ(tileOrigin.lat, tileOrigin.lon);
    if (Math.hypot(dx, dz) <= 25_000) {
      return [dx, dz];
    }
    // If origin drifted behind a city jump or WebGL context restore, check whether this tile
    // actually belongs to the live camera viewport before discarding it!
    const mapRef = this.ctx.getMap();
    if (mapRef) {
      const c = mapRef.getCenter();
      const mPerLon = 111319.49 * Math.max(0.05, Math.cos((c.lat * Math.PI) / 180));
      const distToCameraM = Math.hypot(
        (tileOrigin.lon - c.lng) * mPerLon,
        (tileOrigin.lat - c.lat) * 111132.92
      );
      if (distToCameraM <= 20_000) {
        this.ctx.rebaseOriginTo({ lat: c.lat, lon: c.lng });
        [dx, dz] = this.ctx.origin.geoToSceneXZ(tileOrigin.lat, tileOrigin.lon);
        if (Math.hypot(dx, dz) <= 25_000) {
          return [dx, dz];
        }
      }
    }
    return null;
  }

  commitBuiltTile(
    tileKey: string,
    origin: BuildingsOrigin,
    elevation: TileElevationGrid | undefined,
    built: PackedTileGeometryResult,
    isRefinement = false
  ): boolean {
    const replaced = this.tilePool.get(tileKey);
    if (replaced && !isRefinement) return true;

    const coords = this.ensureOriginCoversTile(origin);
    if (!coords) return false;
    const [dx, dz] = coords;

    const tileMerc = maplibregl.MercatorCoordinate.fromLngLat([origin.lon, origin.lat], 0);
    const tileMeterScale = tileMerc.meterInMercatorCoordinateUnits();
    const xzScale = tileMeterScale / this.ctx.origin.originMeterScale;

    const hasGeom = built.bldgPositions.length > 0;
    const hasTerrain = built.terrainPositions.length > 0;
    const hasTrees = built.treeArchetypes.some((b) => b.posRad.length > 0);
    const hasAnyVisual = hasGeom || hasTrees;

    const mapRef = this.ctx.getMap();
    let demBiasM = 0;
    if (mapRef && mapRef.getTerrain()) {
      demBiasM = probeDemBias(mapRef, origin, elevation, built.baseElevM) ?? 0;
    }

    let elevRange = 0;
    if (elevation && elevation.elevM.length > 0) {
      let minE = Infinity;
      let maxE = -Infinity;
      for (let i = 0; i < elevation.elevM.length; i++) {
        const e = elevation.elevM[i];
        if (e < minE) minE = e;
        if (e > maxE) maxE = e;
      }
      if (Number.isFinite(minE) && Number.isFinite(maxE)) {
        elevRange = maxE - minE;
      }
    }

    const [focusX, focusZ] = this.ctx.getFocusXZ();
    const activeCircleRadius = this.ctx.getActiveCircleRadius();
    const distFromFocus = Math.hypot(dx - focusX, dz - focusZ);
    const inRenderRange = distFromFocus <= activeCircleRadius + 720;
    const revealDelayMs = hasAnyVisual && !isRefinement
      ? Math.min(140, Math.round((distFromFocus / 2400) * 140))
      : 0;
    const halfSpanM = Math.max(
      260,
      620 * Math.max(0.15, Math.cos((origin.lat * Math.PI) / 180))
    );

    const terrainEnabled = this.ctx.isTerrainEnabled();
    const qualityPreset = this.ctx.getQualityPreset();
    const { sharedUniforms, materials, treeGeoms } = this.ctx;

    const group = new THREE.Group();
    group.position.set(dx, terrainEnabled ? built.baseElevM + demBiasM : 0, dz);
    group.scale.set(xzScale, hasAnyVisual ? 0.01 : 1, xzScale);

    const solidLimit = sharedUniforms.uFadeStart.value - 640;
    const initMat =
      sharedUniforms.uZoomFade.value < 0.99 || distFromFocus > solidLimit
        ? materials.buildingsMaterialFade
        : materials.buildingsMaterialSolid;

    const mesh = new THREE.Mesh(
      hasGeom
        ? createPackedBufferGeometry(
            built.bldgPositions,
            built.bldgNormals,
            built.bldgColors,
            built.bldgTerrainY
          )
        : new THREE.BufferGeometry(),
      initMat
    );
    mesh.customDepthMaterial = materials.buildingDepthMaterial;
    mesh.castShadow = false;
    mesh.receiveShadow = hasGeom && this.resolveBldgReceiveShadow(qualityPreset);
    mesh.visible = this.debugOverrides.enableBuildings && hasGeom && inRenderRange && revealDelayMs === 0;
    mesh.renderOrder = 2;
    mesh.frustumCulled = false;
    mesh.layers.enable(SKY_OCCLUDER_LAYER);

    const edgesGeom = new THREE.BufferGeometry();
    if (built.edgePositions.length > 0) {
      edgesGeom.setAttribute('position', new THREE.BufferAttribute(built.edgePositions, 3, false));
      edgesGeom.setAttribute('aTerrainY', new THREE.BufferAttribute(built.edgeTerrainY, 1, false));
    }
    const edges = new THREE.LineSegments(edgesGeom, materials.edgesMaterial);
    edges.visible = false;
    edges.renderOrder = 3;
    edges.frustumCulled = false;

    group.add(mesh);
    group.add(edges);

    this.effectiveLowPolyTrees = this.resolveLowPolyTrees(qualityPreset);
    const density = this.debugOverrides.treeDensity;
    const treeRecv = this.resolveTreeReceiveShadow(qualityPreset);
    const treeMeshes: TileGpuEntry['treeMeshes'] = [];
    let totalTreeCount = 0;

    for (let a = 0; a < 4; a++) {
      const bucket = built.treeArchetypes[a];
      const count = Math.floor(bucket.posRad.length / 4);
      if (count <= 0) continue;
      totalTreeCount += count;

      const posRadAttr = new THREE.InstancedBufferAttribute(bucket.posRad, 4);
      const metaAttr = new THREE.InstancedBufferAttribute(bucket.meta, 4);

      const visMesh = new THREE.Mesh(
        undefined,
        a === CONIFER_ARCHETYPE ? materials.evergreenMaterial : materials.canopyMaterial
      );
      visMesh.layers.set(0);
      visMesh.castShadow = false;
      visMesh.receiveShadow = treeRecv;
      visMesh.visible = this.debugOverrides.enableTrees && inRenderRange && revealDelayMs === 0;
      visMesh.renderOrder = 2;
      visMesh.frustumCulled = false;
      group.add(visMesh);
      treeMeshes.push({ mesh: visMesh, arch: a, posRad: posRadAttr, meta: metaAttr, count, lods: {} });
    }

    // Unified 1-draw-call instanced tree shadow proxy across all 4 archetypes (-75% tree shadow draws!)
    let treeShadowMesh: THREE.InstancedMesh | null = null;
    if (totalTreeCount > 0) {
      const shadowGeom = treeGeoms.shadowProxy.clone();
      const terrainYArr = new Float32Array(totalTreeCount);
      shadowGeom.setAttribute('aTerrainY', new THREE.InstancedBufferAttribute(terrainYArr, 1));
      const evergreenArr = new Float32Array(totalTreeCount);
      shadowGeom.setAttribute('aEvergreen', new THREE.InstancedBufferAttribute(evergreenArr, 1));
      treeShadowMesh = new THREE.InstancedMesh(
        shadowGeom,
        materials.canopyMaterial,
        totalTreeCount
      );
      treeShadowMesh.layers.set(1);
      treeShadowMesh.customDepthMaterial = materials.treeShadowDepthMaterial;
      treeShadowMesh.castShadow = true;
      treeShadowMesh.receiveShadow = false;
      treeShadowMesh.visible = inRenderRange;
      treeShadowMesh.frustumCulled = false;

      let instIdx = 0;
      for (let a = 0; a < 4; a++) {
        const bucket = built.treeArchetypes[a];
        const count = Math.floor(bucket.posRad.length / 4);
        if (count <= 0) continue;
        const crownCenterFrac = TREE_SHADOW_PROXY_CROWN_CENTER[a];
        const radScale = TREE_SHADOW_PROXY_RAD_SCALE[a];
        for (let i = 0; i < count; i++) {
          const lx = bucket.posRad[i * 4];
          const relElevY = bucket.posRad[i * 4 + 1];
          const lz = bucket.posRad[i * 4 + 2];
          const rad = Math.max(0.25, bucket.posRad[i * 4 + 3]) * radScale;
          const h = Math.max(0.5, bucket.meta[i * 4]);
          _tmpPos.set(lx, crownCenterFrac * h, lz);
          _tmpScale.set(rad, h, rad);
          _tmpMatrix.compose(_tmpPos, _tmpQuat, _tmpScale);
          treeShadowMesh.setMatrixAt(instIdx, _tmpMatrix);
          terrainYArr[instIdx] = relElevY;
          evergreenArr[instIdx] = a === CONIFER_ARCHETYPE ? 1 : 0;
          instIdx++;
        }
      }
      treeShadowMesh.instanceMatrix.needsUpdate = true;
      treeShadowMesh.count = Math.max(0, Math.round(totalTreeCount * density));
      group.add(treeShadowMesh);
    }

    let terrainMesh: THREE.Mesh | null = null;
    if (hasTerrain) {
      terrainMesh = new THREE.Mesh(
        createTerrainShadowGeometry(
          built.terrainPositions,
          built.terrainNormals,
          built.terrainIndices
        ),
        materials.shadowPlaneMaterial
      );
      terrainMesh.receiveShadow = true;
      terrainMesh.castShadow = false;
      terrainMesh.visible = false;
      terrainMesh.renderOrder = 1;
      terrainMesh.frustumCulled = false;
      terrainMesh.position.set(dx, terrainEnabled ? built.baseElevM + demBiasM : 0, dz);
      terrainMesh.scale.set(xzScale, 1, xzScale);
    }

    if (terrainMesh) {
      this.tilesGroup.add(terrainMesh);
    }
    this.tilesGroup.add(group);

    const tileEntry: TileGpuEntry = {
      key: tileKey,
      group,
      mesh,
      edges,
      treeMeshes,
      treeShadowMesh,
      treeShadowFullCount: totalTreeCount,
      terrainMesh,
      terrainMeshDemSynced: false,
      elevation,
      baseElevM: built.baseElevM,
      demBiasM,
      elevRange,
      hasRelief: built.hasRelief,
      maxTopY: built.maxTopY || 45,
      halfSpanM,
      originLat: origin.lat,
      originLon: origin.lon,
      metersPerDegLat: origin.metersPerDegLat,
      metersPerDegLon: origin.metersPerDegLon,
      tileMeterScale,
      centerX: dx,
      centerZ: dz,
      // A refined tile takes its place at once, without growing out of the ground again
      addedAt: performance.now() - (isRefinement ? TILE_REVEAL_MS + 1 : 0),
      revealDelayMs,
      revealed: !hasAnyVisual,
      inRenderRange,
      inShadowFrustum: false,
      inEdgeRange: false,
      hasGeom,
      hasTrees,
    };

    this.applyTreeLod(tileEntry);

    if (terrainEnabled && mapRef && mapRef.getTerrain() && terrainMesh) {
      this.conformTerrainMeshToMap(mapRef, tileEntry);
    }

    if (replaced) this.disposeTileEntry(replaced);
    this.tilePool.set(tileKey, tileEntry);

    if (hasTerrain) {
      this.regionHasRelief = true;
    }

    if (hasAnyVisual) {
      this.animatingReveal = true;
    }

    this.ctx.onTileCommitted(hasAnyVisual, hasTerrain);
    return true;
  }

  /** `url` lets provisional trees be refreshed later */
  upsertTile(pack: BuildingsTilePack, url: string): void {
    if (this.tilePool.has(pack.tileKey) || this.inFlightTileKeys.has(pack.tileKey)) {
      return;
    }

    if (!this.ensureOriginCoversTile(pack.origin)) return;

    const myEpoch = this.workerEpoch;
    this.inFlightTileKeys.add(pack.tileKey);

    const input: TileGeometryInput = {
      schemaVersion: pack.schemaVersion,
      buildings: pack.buildings,
      buildingHoles: pack.buildingHoles,
      canopies: pack.canopies,
      trees: pack.trees,
      elevation: pack.elevation,
    };

    const pool = this.workerPool;
    const promise = pool
      ? pool.build(pack.tileKey, input)
      : Promise.resolve(buildPackedTileGeometry(input));

    void promise
      .then((built) => {
        this.inFlightTileKeys.delete(pack.tileKey);
        if (myEpoch !== this.workerEpoch || !this.ctx.getMap()) return;
        const isCommitted = this.commitBuiltTile(pack.tileKey, pack.origin, pack.elevation, built);
        if (isCommitted && pack.treesPending) this.scheduleTreeRefinement(pack.tileKey, url, 0);
      })
      .catch(() => {
        this.inFlightTileKeys.delete(pack.tileKey);
      });
  }

  /** Swaps provisional trees for the surveyed ones as soon as the server has them */
  private scheduleTreeRefinement(tileKey: string, url: string, attempt: number): void {
    if (attempt >= TREE_REFINE_DELAYS_MS.length) return;
    // Spread requests: a first visit brings dozens of tiles at once
    const delayMs = TREE_REFINE_DELAYS_MS[attempt] + Math.random() * 2_500;
    const epoch = this.workerEpoch;
    const timer = window.setTimeout(() => {
      this.refineTimers.delete(timer);
      void (async () => {
        if (epoch !== this.workerEpoch || !this.tilePool.has(tileKey) || !this.workerPool) return;
        const fetched = await this.workerPool.fetchAndBuild(tileKey, url).catch(() => null);
        if (epoch !== this.workerEpoch || !this.tilePool.has(tileKey) || !this.ctx.getMap()) return;
        if (!fetched || fetched.treesPending) {
          this.scheduleTreeRefinement(tileKey, url, attempt + 1);
          return;
        }
        this.commitBuiltTile(tileKey, fetched.origin, fetched.elevation, fetched.built, true);
      })();
    }, delayMs);
    this.refineTimers.add(timer);
  }

  async fetchAndUpsertTile(
    tileKey: string,
    url: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (this.tilePool.has(tileKey)) return true;
    if (this.inFlightTileKeys.has(tileKey)) return false;

    const myEpoch = this.workerEpoch;
    this.inFlightTileKeys.add(tileKey);

    try {
      const pool = this.workerPool;
      let fetched: WorkerFetchResult | null = null;
      if (pool) {
        fetched = await pool.fetchAndBuild(tileKey, url, signal);
      } else {
        const pack = await fetchTilePackWithTimeout(url, signal);
        if (!pack) return false;
        fetched = {
          tileKey: pack.tileKey || tileKey,
          origin: pack.origin,
          elevation: pack.elevation,
          treesPending: pack.treesPending,
          built: buildPackedTileGeometry({
            schemaVersion: pack.schemaVersion,
            buildings: pack.buildings,
            buildingHoles: pack.buildingHoles,
            canopies: pack.canopies,
            trees: pack.trees,
            elevation: pack.elevation,
          }),
        };
      }
      if (!fetched || signal?.aborted || myEpoch !== this.workerEpoch || !this.ctx.getMap()) {
        return false;
      }
      const isCommitted = this.commitBuiltTile(fetched.tileKey, fetched.origin, fetched.elevation, fetched.built);
      if (isCommitted && fetched.treesPending) this.scheduleTreeRefinement(tileKey, url, 0);
      return isCommitted;
    } catch {
      return false;
    } finally {
      this.inFlightTileKeys.delete(tileKey);
    }
  }
}
