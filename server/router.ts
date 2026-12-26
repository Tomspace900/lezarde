import type {
  DatasetMeta,
  RouteLoop,
  RouteMode,
  RouteSegment,
  SolarWeatherState,
  StopCategory,
  SunnySide,
  SunPosition,
  SunPreference,
} from '../shared/types.js';
import { DEFAULT_LOOP_DURATION_MIN } from '../shared/loopDuration.js';
import { evaluateOpeningHours, type OpenStatus } from './openingHours.js';
import type { RawWood, ShadowEngine } from './shadows.js';
import { getDateHourInTimeZone, getSunPosition } from './sun.js';
import { contextualWalkTitles } from './walkTitles.js';

const EVENT_LOOP_SLICE_MS = 8;

export class RouteAbortedError extends Error {
  constructor() {
    super('Route computation aborted');
    this.name = 'RouteAbortedError';
  }
}

async function yieldToEventLoop(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new RouteAbortedError();
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (signal?.aborted) throw new RouteAbortedError();
}

// Serialize CPU-bound route searches so concurrent /api/routes requests don't stack
// synchronous slices and starve other API endpoints.
let routeComputeTail: Promise<void> = Promise.resolve();
async function withRouteComputeSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new RouteAbortedError();
  const prev = routeComputeTail;
  let release!: () => void;
  routeComputeTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await prev;
    if (signal?.aborted) throw new RouteAbortedError();
    return await task();
  } finally {
    release();
  }
}

export interface RawWay {
  id: number;
  hw: string;
  name: string | null;
  area?: number;
  nodes: number[];
}

export interface RawSpot {
  id: string;
  name: string | null;
  type: 'plaza' | 'park' | 'quai' | 'forest';
  lat: number;
  lon: number;
  xy: [number, number];
  radius: number;
  curated?: boolean;
  /** Simplified closed outer ring in local meters for exact point-in-polygon matching */
  poly?: [number, number][];
  polyBbox?: [number, number, number, number];
  /** Optional interior hole rings (ponds, buildings) */
  holes?: [number, number][][];
}

export interface RawStop {
  id: string | number;
  category: Exclude<StopCategory, 'none'>;
  name: string;
  lat: number;
  lon: number;
  xy: [number, number];
  outdoor: boolean;
  cuisine: string | null;
  hours: string | null;
}

export interface RawWaterPoly {
  b: [number, number, number, number];
  r: [number, number][];
  islands?: [number, number][][];
}

export interface NetworkDataset {
  meta: DatasetMeta;
  nodes: Record<string, [number, number, number, number]>;
  ways: RawWay[];
  plazas: RawSpot[];
  parks: RawSpot[];
  stops?: RawStop[];
  woods?: RawWood[];
  waters?: RawWaterPoly[];
}

interface CoreNode {
  idx: number;
  /** Connected street network this node belongs to */
  comp: number;
  osmId: number;
  x: number;
  y: number;
  lon: number;
  lat: number;
  isTwoCore: boolean;
  isParkNode: boolean;
}

interface EdgeSample {
  x: number;
  y: number;
  tx: number;
  ty: number;
}

interface CoreEdge {
  id: number;
  u: number;
  v: number;
  pts: [number, number, number, number][];
  len: number;
  hw: string;
  name: string | null;
  pleasantness: number;
  spotTag: string | null;
  isWaterfront: boolean;
  isPlazaEdge: boolean;
  isForestEdge: boolean;
  isParkEdge: boolean;
  isBusy: boolean;
  isTertiary: boolean;
  maxGrade: number;
  midX: number;
  midY: number;
  samples: EdgeSample[];
}

interface AdjItem {
  to: number;
  eid: number;
  dir: 1 | -1;
}

interface AnchoredSpot extends RawSpot {
  name: string;
  isNamed: boolean;
  nodeIdx: number;
  interiorNodes: number[];
}

interface EvaluatedSpot extends AnchoredSpot {
  distFromStart: number;
  sunPct: number;
  /** Geometric sun ratio [0..1] (NOT multiplied by sunshineFactor) for unbiased scoring */
  rawSunRatio: number;
  angle: number;
}

interface AnchoredStop extends RawStop {
  nodeIdx: number;
}

interface EvaluatedStop extends AnchoredStop {
  distFromStart: number;
  sunPct: number;
  /** Geometric sun ratio [0..1] (NOT multiplied by sunshineFactor) for unbiased scoring */
  rawSunRatio: number;
  angle: number;
  openStatus: OpenStatus;
  detourMeters?: number;
}

interface CandidateAnchor {
  nodeIdx: number;
  name: string | null;
  kind: string;
  rawSunRatio: number;
  dist: number;
  angle: number;
  score: number;
  q?: number;
  parkId?: string;
}

type RouteArchetype =
  | 'primary'
  | 'sun'
  | 'cool'
  | 'green'
  | 'waterfront'
  | 'flat'
  | 'wind-sheltered'
  | 'direct'
  | 'stop'
  | 'filler';

interface ScoredLoop {
  edgeSeq: number[];
  nodeSeq: number[];
  edgeSet: Set<number>;
  totalLen: number;
  durationMin: number;
  elevationGainM: number;
  sunPct: number;
  avgSun: number;
  avgPleasant: number;
  busyRatio: number;
  overlapRatio: number;
  distAccuracy: number;
  compactness: number;
  pleasantPct: number;
  greenRatio: number;
  forestRatio: number;
  waterfrontRatio: number;
  greenPct: number;
  waterfrontPct: number;
  sunOutsideGreenPct: number;
  windExposureRatio: number;
  shelteredFromWind: boolean;
  busyPct: number;
  overlapPct: number;
  passedSpots: EvaluatedSpot[];
  spotImmersionMap?: Map<string, number>;
  highlights: string[];
  stop: (EvaluatedStop & { detourMeters: number }) | null;
  segments: RouteSegment[];
  totalScore: number;
  isOutAndBack?: boolean;
  slotRole?: RouteArchetype;
}

interface EdgeSunMap {
  /** Sunniest walkable sidewalk transmission [0..1] */
  sunRatio: Float32Array;
  /** Shadiest walkable sidewalk transmission [0..1] */
  shadeSunRatio: Float32Array;
  edgeSampleBits: (Uint8Array | undefined)[];
  edgeShadeBits: (Uint8Array | undefined)[];
  edgeSampleSides: (Uint8Array | undefined)[];
}

interface LoopFilterOpts {
  lengthWindow: readonly [number, number];
  maxOverlap: number;
  maxGreenOverlap: number;
  minCompactness: number;
}

const WALK_SPEED_MPS = 4500 / 3600;

/** Smaller networks, relative to the largest one, are kept if they have enough nodes or a park */
const MIN_COMPONENT_SHARE = 0.08;
const MIN_COMPONENT_NODES = 15;

/** Accepted loop length, relative to the target */
const LENGTH_WINDOW = [0.72, 1.32] as const;
const LOOSE_LENGTH_WINDOW = [0.42, 1.65] as const;
/** Short walks always accept this much around the target: « ~ 10 min » covers 5 to 15 min */
const LENGTH_TOLERANCE_MIN = 5;

const NODE_GRID_CELL = 50;

const HIGHWAY_PLEASANTNESS: Record<string, number> = {
  pedestrian: 0.94,
  living_street: 0.9,
  footway: 0.84,
  path: 0.84,
  track: 0.88,
  steps: 0.72,
  residential: 0.76,
  unclassified: 0.66,
  cycleway: 0.62,
  service: 0.45,
  tertiary: 0.34,
  secondary: 0.16,
  primary: 0.1,
};

const BUSY_HIGHWAYS = new Set(['primary', 'secondary']);
/** Only pedestrian-friendly ways can be tagged as inside a park/garden (`inGreenery`) */
const PEDESTRIAN_PARK_HWS = new Set([
  'footway',
  'path',
  'pedestrian',
  'track',
  'steps',
  'living_street',
]);

const STOP_META: Record<Exclude<StopCategory, 'none'>, { label: string }> = {
  cafe: { label: 'Café' },
  restaurant: { label: 'Restaurant' },
  bakery: { label: 'Boulangerie' },
  bar: { label: 'Bar' },
  park: { label: 'Parc' },
};

const WATERFRONT_PATTERN =
  /^(quai |berges |promenade |esplanade |passeio |ribeira |lungomare |malecón |paseo marítimo |chemin de halage|bords? de |rive |voie sur berge|towpath|canal |marina|jetée|digue)|\b(waterfront|embankment|riverside|seafront|lakeside|front de mer|corniche|chemin de halage|towpath)\b/i;

const PLAZA_PATTERN =
  /^(place |esplanade |square |plaza |praça |praca |piazza |platz )|\b(square|plaza|piazza|platz|praça)\b/i;

const PARK_NAME_PATTERN =
  /^(jardin |parc |parque |jardim |giardino |park |garden )|\b(park|garden|jardin|parc|parque|jardim|giardino)\b/i;

class MinHeap {
  private items: { node: number; priority: number }[] = [];

  get size(): number {
    return this.items.length;
  }

  push(node: number, priority: number): void {
    const arr = this.items;
    arr.push({ node, priority });
    let i = arr.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (arr[p].priority <= arr[i].priority) break;
      const tmp = arr[p];
      arr[p] = arr[i];
      arr[i] = tmp;
      i = p;
    }
  }

  pop(): { node: number; priority: number } | null {
    const arr = this.items;
    if (arr.length === 0) return null;
    const top = arr[0];
    const last = arr.pop()!;
    if (arr.length > 0) {
      arr[0] = last;
      let i = 0;
      const n = arr.length;
      while (true) {
        let smallest = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < n && arr[l].priority < arr[smallest].priority) smallest = l;
        if (r < n && arr[r].priority < arr[smallest].priority) smallest = r;
        if (smallest === i) break;
        const tmp = arr[i];
        arr[i] = arr[smallest];
        arr[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

interface TempWeights {
  sunScoreMult: number;
  natureScoreMult: number;
  sunCostMult: number;
}

const WATERFRONT_DIST_M = 35;
const WATER_GRID_CELL = 50;

function getTempWeights(
  feelsLike: number,
  effectivePreference: 'sun' | 'shade',
  hasDirectSun = true
): TempWeights {
  // Without direct sun (overcast/rain/night), nature & waterfront are always top priorities
  if (!hasDirectSun) {
    return { sunScoreMult: 1.0, natureScoreMult: 1.35, sunCostMult: 1.0 };
  }
  if (effectivePreference === 'shade') {
    return { sunScoreMult: 1.05, natureScoreMult: 1.25, sunCostMult: 1.05 };
  }
  if (feelsLike <= 12) {
    // Cold sunny day (e.g. winter 5 °C): prioritize direct sun exposure at rank #1
    return { sunScoreMult: 1.32, natureScoreMult: 0.72, sunCostMult: 1.28 };
  }
  if (feelsLike >= 25) {
    // Warm day: balance shade/greenery gently higher
    return { sunScoreMult: 0.98, natureScoreMult: 1.2, sunCostMult: 0.95 };
  }
  // Mild spring/autumn day (13..24 °C): balanced sun & parks
  return { sunScoreMult: 1.0, natureScoreMult: 1.0, sunCostMult: 1.0 };
}

function pointInSpot(x: number, y: number, sp: RawSpot): boolean {
  if (sp.poly && sp.polyBbox) {
    const [minX, minY, maxX, maxY] = sp.polyBbox;
    if (x < minX || x > maxX || y < minY || y > maxY) return false;
    if (!pointInRing(x, y, sp.poly)) return false;
    if (sp.holes) {
      for (let i = 0; i < sp.holes.length; i++) {
        if (pointInRing(x, y, sp.holes[i])) return false;
      }
    }
    return true;
  }
  // Strict fallback without +18 m inflation
  return Math.hypot(x - sp.xy[0], y - sp.xy[1]) <= sp.radius * 0.85;
}

export class WalkRouter {
  readonly meta: DatasetMeta;
  private readonly shadowEngine: ShadowEngine;
  private readonly parkPolys: RawSpot[] = [];
  private readonly plazaPolys: RawSpot[] = [];
  private readonly waterPolys: RawWaterPoly[] = [];
  private readonly waterGrid = new Map<number, number[]>();
  private readonly spots: RawSpot[] = [];
  private readonly rawStops: RawStop[];
  private nodes: CoreNode[] = [];
  private edges: CoreEdge[] = [];
  private adj: AdjItem[][] = [];
  private nodeGrid = new Map<number, number[]>();
  private anchoredSpots: AnchoredSpot[] = [];
  private anchoredStops: AnchoredStop[] = [];
  private readonly sunCache = new Map<string, EdgeSunMap>();

  constructor(networkData: NetworkDataset, shadowEngine: ShadowEngine) {
    this.meta = networkData.meta;
    this.shadowEngine = shadowEngine;
    this.rawStops = networkData.stops ?? [];

    // Keep ALL park/forest polygons for accurate geometry tagging (never let a plaza overwrite a park)
    this.parkPolys = networkData.parks ?? [];
    this.plazaPolys = networkData.plazas ?? [];
    this.waterPolys = networkData.waters ?? [];

    // Index water polygon bboxes padded by WATERFRONT_DIST_M for fast geometric shoreline detection
    for (let idx = 0; idx < this.waterPolys.length; idx++) {
      const w = this.waterPolys[idx];
      const cx0 = Math.floor((w.b[0] - WATERFRONT_DIST_M) / WATER_GRID_CELL);
      const cx1 = Math.floor((w.b[2] + WATERFRONT_DIST_M) / WATER_GRID_CELL);
      const cy0 = Math.floor((w.b[1] - WATERFRONT_DIST_M) / WATER_GRID_CELL);
      const cy1 = Math.floor((w.b[3] + WATERFRONT_DIST_M) / WATER_GRID_CELL);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          const key = (cx + 10000) * 20000 + (cy + 10000);
          let arr = this.waterGrid.get(key);
          if (!arr) {
            arr = [];
            this.waterGrid.set(key, arr);
          }
          arr.push(idx);
        }
      }
    }

    const seenSpotName = new Set<string>();
    for (const s of [...this.parkPolys, ...this.plazaPolys]) {
      if (s.name) {
        const k = `${s.type}:${s.name.toLowerCase().trim()}`;
        if (seenSpotName.has(k)) continue;
        seenSpotName.add(k);
      }
      this.spots.push(s);
    }

    this.buildGraph(networkData.nodes, networkData.ways);
  }

  toLocal(lon: number, lat: number): [number, number] {
    const { center, metersPerDegLon, metersPerDegLat } = this.meta;
    return [(lon - center.lon) * metersPerDegLon, (lat - center.lat) * metersPerDegLat];
  }

  private buildGraph(rawNodes: Record<string, [number, number, number, number]>, rawWays: RawWay[]): void {
    const nodeRefCount = new Map<number, number>();
    for (const w of rawWays) {
      for (let i = 0; i < w.nodes.length; i++) {
        const nid = w.nodes[i];
        if (!rawNodes[nid]) continue;
        nodeRefCount.set(nid, (nodeRefCount.get(nid) ?? 0) + (i === 0 || i === w.nodes.length - 1 ? 2 : 1));
      }
    }

    const rawAdj = new Map<number, number[]>();
    const rawEdges: CoreEdge[] = [];

    const addEdge = (
      u: number,
      v: number,
      pts: [number, number, number, number][],
      hw: string,
      name: string | null,
      isArea: boolean
    ) => {
      if (u === v && pts.length < 4) return;
      let len = 0;
      for (let i = 1; i < pts.length; i++) {
        len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      }
      if (len < 1.5) return;

      const samples = this.precomputeSamples(pts, len);
      const midSample = samples[Math.floor(samples.length / 2)];
      const { pleasantness, spotTag, isWaterfront, isPlazaEdge, isForestEdge, isParkEdge } =
        this.computeBasePleasantness(hw, name, isArea, samples);

      let maxGrade = 0;
      if (this.shadowEngine.hasRelief && this.shadowEngine.elevation && len >= 10) {
        const elev = this.shadowEngine.elevation;
        let prevZ = elev.sampleXY(pts[0][0], pts[0][1]);
        for (let k = 0; k < samples.length; k++) {
          const z = elev.sampleXY(samples[k].x, samples[k].y);
          const segD = Math.max(15, len / samples.length);
          const g = Math.abs(z - prevZ) / segD;
          if (g > maxGrade) maxGrade = g;
          prevZ = z;
        }
      }

      const id = rawEdges.length;
      rawEdges.push({
        id,
        u,
        v,
        pts,
        len,
        hw,
        name,
        pleasantness,
        spotTag,
        isWaterfront,
        isPlazaEdge,
        isForestEdge,
        isParkEdge,
        isBusy: BUSY_HIGHWAYS.has(hw) && !isWaterfront && !isPlazaEdge,
        isTertiary: hw === 'tertiary' && !isWaterfront && !isPlazaEdge,
        maxGrade,
        midX: midSample.x,
        midY: midSample.y,
        samples,
      });
      const au = rawAdj.get(u) ?? [];
      au.push(id);
      rawAdj.set(u, au);
      if (v !== u) {
        const av = rawAdj.get(v) ?? [];
        av.push(id);
        rawAdj.set(v, av);
      }
    };

    for (const w of rawWays) {
      const nodes = w.nodes.filter((nid) => Boolean(rawNodes[nid]));
      if (nodes.length < 2) continue;

      let segStart = 0;
      for (let i = 1; i < nodes.length; i++) {
        const isLast = i === nodes.length - 1;
        const isJunction = (nodeRefCount.get(nodes[i]) ?? 0) >= 2;
        if (isLast || isJunction) {
          const sliceIds = nodes.slice(segStart, i + 1);
          const pts = sliceIds.map((nid) => rawNodes[nid]);
          addEdge(sliceIds[0], sliceIds[sliceIds.length - 1], pts, w.hw, w.name, w.area === 1);
          segStart = i;
        }
      }
    }

    // Connected components: preserve every meaningful network (including smaller parks/islands)
    const visited = new Set<number>();
    const components: number[][] = [];
    for (const startId of rawAdj.keys()) {
      if (visited.has(startId)) continue;
      const comp: number[] = [];
      const queue = [startId];
      visited.add(startId);
      while (queue.length > 0) {
        const cur = queue.pop()!;
        comp.push(cur);
        for (const eid of rawAdj.get(cur) ?? []) {
          const e = rawEdges[eid];
          const nxt = e.u === cur ? e.v : e.u;
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      components.push(comp);
    }

    const largest = components.reduce((max, c) => Math.max(max, c.length), 0);
    const compOf = new Map<number, number>();
    components.forEach((nids, comp) => {
      if (nids.length < Math.min(MIN_COMPONENT_NODES, largest) && nids.length < largest * MIN_COMPONENT_SHARE) {
        return;
      }
      if (nids.length < largest * MIN_COMPONENT_SHARE && nids.length < MIN_COMPONENT_NODES) return;
      for (const nid of nids) compOf.set(nid, comp);
    });

    // Compute 2-core membership as a FLAG (never delete dead ends / cul-de-sacs / park spurs!)
    const deg = new Map<number, number>();
    for (const e of rawEdges) {
      if (!compOf.has(e.u) || !compOf.has(e.v)) continue;
      if (e.u === e.v) {
        deg.set(e.u, (deg.get(e.u) ?? 0) + 2);
      } else {
        deg.set(e.u, (deg.get(e.u) ?? 0) + 1);
        deg.set(e.v, (deg.get(e.v) ?? 0) + 1);
      }
    }
    const coreDeg = new Map(deg);
    const pruneQueue: number[] = [];
    for (const [nid, d] of coreDeg.entries()) {
      if (d <= 1) pruneQueue.push(nid);
    }
    const nonTwoCore = new Set<number>();
    while (pruneQueue.length > 0) {
      const nid = pruneQueue.pop()!;
      if (nonTwoCore.has(nid)) continue;
      nonTwoCore.add(nid);
      for (const eid of rawAdj.get(nid) ?? []) {
        const e = rawEdges[eid];
        if (!compOf.has(e.u) || !compOf.has(e.v) || e.u === e.v) continue;
        const other = e.u === nid ? e.v : e.u;
        const nd = (coreDeg.get(other) ?? 0) - 1;
        coreDeg.set(other, nd);
        if (nd <= 1 && !nonTwoCore.has(other)) pruneQueue.push(other);
      }
    }

    const coreNodes: CoreNode[] = [];
    const osmToIdx = new Map<number, number>();
    for (const [nid, comp] of compOf) {
      if ((deg.get(nid) ?? 0) === 0) continue;
      const idx = coreNodes.length;
      osmToIdx.set(nid, idx);
      const c = rawNodes[nid];
      coreNodes.push({
        idx,
        comp,
        osmId: nid,
        x: c[0],
        y: c[1],
        lon: c[2],
        lat: c[3],
        isTwoCore: !nonTwoCore.has(nid) && (coreDeg.get(nid) ?? 0) >= 2,
        isParkNode: false,
      });
    }

    const coreEdges: CoreEdge[] = [];
    const adj: AdjItem[][] = Array.from({ length: coreNodes.length }, () => []);
    for (const e of rawEdges) {
      if (!compOf.has(e.u) || !compOf.has(e.v)) continue;
      const u = osmToIdx.get(e.u);
      const v = osmToIdx.get(e.v);
      if (u === undefined || v === undefined) continue;
      const eid = coreEdges.length;
      coreEdges.push({ ...e, id: eid, u, v });
      adj[u].push({ to: v, eid, dir: 1 });
      if (u !== v) {
        adj[v].push({ to: u, eid, dir: -1 });
      }
      if (e.isParkEdge || e.isForestEdge) {
        coreNodes[u].isParkNode = true;
        coreNodes[v].isParkNode = true;
      }
    }

    this.nodes = coreNodes;
    this.edges = coreEdges;
    this.adj = adj;
    this.nodeGrid.clear();
    for (let i = 0; i < coreNodes.length; i++) {
      const n = coreNodes[i];
      const cx = Math.floor(n.x / NODE_GRID_CELL);
      const cy = Math.floor(n.y / NODE_GRID_CELL);
      const key = (cx + 10000) * 20000 + (cy + 10000);
      let arr = this.nodeGrid.get(key);
      if (!arr) {
        arr = [];
        this.nodeGrid.set(key, arr);
      }
      arr.push(i);
    }
    this.weldNearbyComponents(14);
    this.anchoredSpots = this.anchorSpots();
    this.anchoredStops = this.anchorStops();

    console.log(
      `[Router] Graph ready: ${coreNodes.length} nodes (${coreNodes.filter((n) => n.isTwoCore).length} 2-core), ` +
        `${coreEdges.length} edges, ${this.anchoredSpots.length} spots, ${this.anchoredStops.length} stops.`
    );
  }

  /**
   * Welds adjacent disconnected components (e.g. an Overpass tile bordering an OpenFreeMap
   * fallback tile whose node IDs don't match) with short footway seam bridges (<= maxDistM).
   */
  private weldNearbyComponents(maxDistM = 14): void {
    const compSizes = new Map<number, number>();
    for (const n of this.nodes) {
      compSizes.set(n.comp, (compSizes.get(n.comp) ?? 0) + 1);
    }
    if (compSizes.size <= 1) return;

    const maxD2 = maxDistM * maxDistM;
    const bridgesByPair = new Map<string, [number, number][]>();
    const compParent = new Map<number, number>();
    for (const c of compSizes.keys()) compParent.set(c, c);
    const findRoot = (c: number): number => {
      let r = c;
      while (compParent.get(r) !== r) r = compParent.get(r)!;
      let cur = c;
      while (cur !== r) {
        const nxt = compParent.get(cur)!;
        compParent.set(cur, r);
        cur = nxt;
      }
      return r;
    };

    const sortedComps = [...compSizes.entries()].sort((a, b) => a[1] - b[1]);
    for (const [smallComp] of sortedComps) {
      for (let i = 0; i < this.nodes.length; i++) {
        const a = this.nodes[i];
        if (a.comp !== smallComp) continue;
        const cx0 = Math.floor(a.x / NODE_GRID_CELL);
        const cy0 = Math.floor(a.y / NODE_GRID_CELL);
        let bestB = -1;
        let bestD2 = maxD2;
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const bucket = this.nodeGrid.get((cx0 + dx + 10000) * 20000 + (cy0 + dy + 10000));
            if (!bucket) continue;
            for (let k = 0; k < bucket.length; k++) {
              const j = bucket[k];
              const b = this.nodes[j];
              if (b.comp === a.comp) continue;
              const d2 = (b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y);
              if (d2 <= bestD2) {
                bestD2 = d2;
                bestB = j;
              }
            }
          }
        }
        if (bestB === -1) continue;
        const b = this.nodes[bestB];
        const pairKey = a.comp < b.comp ? `${a.comp}:${b.comp}` : `${b.comp}:${a.comp}`;
        let list = bridgesByPair.get(pairKey);
        if (!list) {
          list = [];
          bridgesByPair.set(pairKey, list);
        }
        if (list.length >= 8) continue;
        const farEnough = list.every(([pIdx]) => {
          const p = this.nodes[pIdx];
          return Math.hypot(a.x - p.x, a.y - p.y) >= 80;
        });
        if (!farEnough) continue;

        list.push([i, bestB]);
        const len = Math.max(1.5, Math.sqrt(bestD2));
        const eid = this.edges.length;
        const pts: [number, number, number, number][] = [
          [a.x, a.y, a.lon, a.lat],
          [b.x, b.y, b.lon, b.lat],
        ];
        const midX = (a.x + b.x) * 0.5;
        const midY = (a.y + b.y) * 0.5;
        this.edges.push({
          id: eid,
          u: i,
          v: bestB,
          pts,
          len,
          hw: 'footway',
          name: null,
          pleasantness: 0.78,
          spotTag: null,
          isWaterfront: false,
          isPlazaEdge: false,
          isForestEdge: false,
          isParkEdge: a.isParkNode && b.isParkNode,
          isBusy: false,
          isTertiary: false,
          maxGrade: 0,
          midX,
          midY,
          samples: [{ x: midX, y: midY, tx: (b.x - a.x) / len, ty: (b.y - a.y) / len }],
        });
        this.adj[i].push({ to: bestB, eid, dir: 1 });
        this.adj[bestB].push({ to: i, eid, dir: -1 });
        const ra = findRoot(a.comp);
        const rb = findRoot(b.comp);
        if (ra !== rb) compParent.set(ra, rb);
      }
    }

    if (bridgesByPair.size === 0) return;
    for (const n of this.nodes) {
      n.comp = findRoot(n.comp);
    }
  }

  private precomputeSamples(pts: [number, number, number, number][], len: number): EdgeSample[] {
    const count = Math.max(1, Math.min(32, Math.ceil(len / 15)));
    const samples: EdgeSample[] = [];
    for (let s = 0; s < count; s++) {
      const targetD = ((s + 0.5) / count) * len;
      let acc = 0;
      for (let i = 1; i < pts.length; i++) {
        const dx = pts[i][0] - pts[i - 1][0];
        const dy = pts[i][1] - pts[i - 1][1];
        const segLen = Math.hypot(dx, dy);
        if (acc + segLen >= targetD || i === pts.length - 1) {
          const t = segLen > 1e-6 ? Math.max(0, Math.min(1, (targetD - acc) / segLen)) : 0.5;
          const inv = segLen > 1e-6 ? 1 / segLen : 1;
          samples.push({
            x: pts[i - 1][0] + dx * t,
            y: pts[i - 1][1] + dy * t,
            tx: dx * inv,
            ty: dy * inv,
          });
          break;
        }
        acc += segLen;
      }
    }
    return samples;
  }

  private computeBasePleasantness(
    hw: string,
    name: string | null,
    isArea: boolean,
    samples: EdgeSample[]
  ): {
    pleasantness: number;
    spotTag: string | null;
    isWaterfront: boolean;
    isPlazaEdge: boolean;
    isForestEdge: boolean;
    isParkEdge: boolean;
  } {
    let score = HIGHWAY_PLEASANTNESS[hw] ?? 0.55;
    let spotTag: string | null = null;
    let isWaterfront = false;
    let isPlazaEdge = false;
    let isForestEdge = hw === 'track';
    let isParkEdge = false;
    const isPedestrianWay = PEDESTRIAN_PARK_HWS.has(hw);
    const isMotorMajor = BUSY_HIGHWAYS.has(hw) || hw === 'tertiary';
    const lname = (name ?? '').toLowerCase();

    if (WATERFRONT_PATTERN.test(lname) && !isMotorMajor) {
      score = Math.max(score, 0.98);
      isWaterfront = true;
      spotTag = name || 'Bord de l’eau';
    }

    // Geometric shoreline proximity (works on unnamed park paths & riverbanks alongside parks!)
    if (!isWaterfront && !isMotorMajor && this.waterPolys.length > 0) {
      let waterHits = 0;
      for (let k = 0; k < samples.length; k++) {
        if (this.isPointNearWater(samples[k].x, samples[k].y, WATERFRONT_DIST_M)) waterHits++;
      }
      if (waterHits > 0 && waterHits / samples.length >= 0.4) {
        isWaterfront = true;
        score = Math.max(score, 0.96);
      }
    }

    if (PLAZA_PATTERN.test(lname) && isPedestrianWay) {
      score = Math.max(score, 0.96);
      isPlazaEdge = true;
      spotTag = name;
    }

    if (PARK_NAME_PATTERN.test(lname) && isPedestrianWay) {
      score = Math.max(score, 0.97);
      isParkEdge = true;
      spotTag = name;
    }

    if (isArea && hw === 'pedestrian') {
      score = Math.max(score, 0.96);
      isPlazaEdge = true;
    }

    // Check woods on multiple samples (never promote motor streets!)
    if (isPedestrianWay) {
      let woodHits = 0;
      let woodName: string | null = null;
      for (let k = 0; k < samples.length; k++) {
        const w = this.shadowEngine.isInsideWood(samples[k].x, samples[k].y);
        if (w) {
          woodHits++;
          if (!woodName && w.name) woodName = w.name;
        }
      }
      if (woodHits > 0 && woodHits * 2 >= samples.length) {
        isForestEdge = true;
        score = Math.max(score, 0.95);
        if (!spotTag && woodName) spotTag = woodName;
      }
    }

    // Strict geometric point-in-polygon park detection ONLY on pedestrian ways
    if (isPedestrianWay) {
      for (let i = 0; i < this.parkPolys.length; i++) {
        const sp = this.parkPolys[i];
        let hits = 0;
        for (let k = 0; k < samples.length; k++) {
          if (pointInSpot(samples[k].x, samples[k].y, sp)) hits++;
        }
        if (hits > 0 && hits * 2 >= samples.length) {
          if (sp.type === 'forest') isForestEdge = true;
          else isParkEdge = true;
          score = Math.max(score, 0.97);
          if (!spotTag && sp.name) spotTag = sp.name;
          break;
        }
      }

      // Check plazas separately (never masks park detection above!)
      for (let i = 0; i < this.plazaPolys.length; i++) {
        const sp = this.plazaPolys[i];
        if (!sp.poly) continue;
        let hits = 0;
        for (let k = 0; k < samples.length; k++) {
          if (pointInSpot(samples[k].x, samples[k].y, sp)) hits++;
        }
        if (hits > 0 && hits * 2 >= samples.length) {
          isPlazaEdge = true;
          score = Math.max(score, 0.96);
          if (!spotTag && sp.name) spotTag = sp.name;
          break;
        }
      }
    }

    return { pleasantness: score, spotTag, isWaterfront, isPlazaEdge, isForestEdge, isParkEdge };
  }

  private isPointNearWater(x: number, y: number, maxDistM: number): boolean {
    const cx = Math.floor(x / WATER_GRID_CELL);
    const cy = Math.floor(y / WATER_GRID_CELL);
    const bucket = this.waterGrid.get((cx + 10000) * 20000 + (cy + 10000));
    if (!bucket) return false;
    const maxD2 = maxDistM * maxDistM;
    for (let i = 0; i < bucket.length; i++) {
      const w = this.waterPolys[bucket[i]];
      if (x < w.b[0] - maxDistM || x > w.b[2] + maxDistM || y < w.b[1] - maxDistM || y > w.b[3] + maxDistM) {
        continue;
      }
      if (pointToRingDistanceSq(x, y, w.r) <= maxD2) return true;
      if (w.islands) {
        for (let hi = 0; hi < w.islands.length; hi++) {
          if (pointToRingDistanceSq(x, y, w.islands[hi]) <= maxD2) return true;
        }
      }
    }
    return false;
  }

  /** Finds up to 3 well-spaced nodes strictly inside a park (incident to park/forest edges). */
  private findInteriorParkNodes(sp: RawSpot): number[] {
    const inside: number[] = [];
    const searchR = sp.polyBbox
      ? Math.max(
          Math.abs(sp.polyBbox[2] - sp.polyBbox[0]),
          Math.abs(sp.polyBbox[3] - sp.polyBbox[1])
        ) * 0.65 + 25
      : sp.radius + 20;
    const cx0 = Math.floor(sp.xy[0] / NODE_GRID_CELL);
    const cy0 = Math.floor(sp.xy[1] / NODE_GRID_CELL);
    const cellR = Math.ceil(searchR / NODE_GRID_CELL);

    for (let dx = -cellR; dx <= cellR; dx++) {
      for (let dy = -cellR; dy <= cellR; dy++) {
        const bucket = this.nodeGrid.get((cx0 + dx + 10000) * 20000 + (cy0 + dy + 10000));
        if (!bucket) continue;
        for (const idx of bucket) {
          const n = this.nodes[idx];
          if (!n.isParkNode) continue;
          if (pointInSpot(n.x, n.y, sp)) inside.push(idx);
        }
      }
    }
    if (inside.length === 0) return [];

    // Pick up to 3 spatially dispersed interior nodes (prioritizing 2-core junctions inside the park)
    const ranked = inside.sort((a, b) => {
      const na = this.nodes[a];
      const nb = this.nodes[b];
      if (na.isTwoCore !== nb.isTwoCore) return na.isTwoCore ? -1 : 1;
      const da = this.adj[a].length;
      const db = this.adj[b].length;
      return db - da;
    });

    const chosen: number[] = [ranked[0]];
    const minSep = Math.max(45, Math.min(180, sp.radius * 0.55));
    for (let pass = 0; pass < 2; pass++) {
      const minD = pass === 0 ? minSep : minSep * 0.5;
      for (const idx of ranked) {
        if (chosen.length >= 3) break;
        const n = this.nodes[idx];
        const farEnough = chosen.every((cIdx) => {
          const cn = this.nodes[cIdx];
          return Math.hypot(n.x - cn.x, n.y - cn.y) >= minD;
        });
        if (farEnough) chosen.push(idx);
      }
    }
    return chosen;
  }

  private anchorSpots(): AnchoredSpot[] {
    const all: RawSpot[] = this.spots
      .filter((s) => s.radius >= 16 && (s.name || s.type === 'park' || s.type === 'forest'))
      .sort((a, b) => {
        const namedA = a.name ? 1 : 0;
        const namedB = b.name ? 1 : 0;
        if (namedA !== namedB) return namedB - namedA;
        return b.radius - a.radius;
      });

    const seen = new Set<string>();
    const result: AnchoredSpot[] = [];
    for (const s of all) {
      if (s.name) {
        const k = `${s.type}:${s.name.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
        if (seen.has(k)) continue;
        seen.add(k);
      }

      if (s.type === 'park' || s.type === 'forest') {
        const interiorNodes = this.findInteriorParkNodes(s);
        // Only anchor parks that actually contain navigable pedestrian footpaths inside them
        if (interiorNodes.length >= (s.name ? 1 : 3)) {
          result.push({
            ...s,
            name: s.name ?? (s.type === 'forest' ? 'Bois' : 'Parc'),
            isNamed: Boolean(s.name),
            nodeIdx: interiorNodes[0],
            interiorNodes,
          });
        }
        continue;
      }

      if (!s.name) continue;
      const snapRadius = Math.max(90, Math.min(200, Math.round(s.radius * 0.9)));
      const nodeIdx = this.findNearestNode(s.xy[0], s.xy[1], snapRadius);
      if (nodeIdx === -1) continue;
      result.push({ ...s, name: s.name, isNamed: true, nodeIdx, interiorNodes: [nodeIdx] });
    }
    return result;
  }

  /** Finds interior park/forest nodes closest to the start point (vital for giant forests whose centroid is far). */
  private findAccessibleParkNodesNear(
    sp: RawSpot,
    startX: number,
    startY: number,
    requiredComp: number,
    minDist: number,
    maxDist: number
  ): number[] {
    const minX = (sp.polyBbox ? sp.polyBbox[0] : sp.xy[0] - sp.radius) - 10;
    const maxX = (sp.polyBbox ? sp.polyBbox[2] : sp.xy[0] + sp.radius) + 10;
    const minY = (sp.polyBbox ? sp.polyBbox[1] : sp.xy[1] - sp.radius) - 10;
    const maxY = (sp.polyBbox ? sp.polyBbox[3] : sp.xy[1] + sp.radius) + 10;

    // Quick bbox distance check from start
    const clampedX = Math.max(minX, Math.min(startX, maxX));
    const clampedY = Math.max(minY, Math.min(startY, maxY));
    if (Math.hypot(clampedX - startX, clampedY - startY) > maxDist) return [];

    // Intersect park bbox with reachable search box around start
    const sMinX = Math.max(minX, startX - maxDist);
    const sMaxX = Math.min(maxX, startX + maxDist);
    const sMinY = Math.max(minY, startY - maxDist);
    const sMaxY = Math.min(maxY, startY + maxDist);
    const cx0 = Math.floor(sMinX / NODE_GRID_CELL);
    const cx1 = Math.floor(sMaxX / NODE_GRID_CELL);
    const cy0 = Math.floor(sMinY / NODE_GRID_CELL);
    const cy1 = Math.floor(sMaxY / NODE_GRID_CELL);

    const candidates: { idx: number; dist: number; twoCore: boolean; deg: number }[] = [];
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const bucket = this.nodeGrid.get((cx + 10000) * 20000 + (cy + 10000));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const idx = bucket[i];
          const n = this.nodes[idx];
          if (n.comp !== requiredComp || !n.isParkNode) continue;
          const d = Math.hypot(n.x - startX, n.y - startY);
          if (d < minDist || d > maxDist) continue;
          if (!pointInSpot(n.x, n.y, sp)) continue;
          candidates.push({ idx, dist: d, twoCore: n.isTwoCore, deg: this.adj[idx].length });
        }
      }
    }
    if (candidates.length === 0) return [];

    // Pick up to 3 spatially dispersed reachable interior nodes, preferring deeper/better-connected ones
    candidates.sort((a, b) => {
      if (a.twoCore !== b.twoCore) return a.twoCore ? -1 : 1;
      const targetBand = maxDist * 0.65;
      const da = Math.abs(a.dist - targetBand);
      const db = Math.abs(b.dist - targetBand);
      return da - db || b.deg - a.deg;
    });
    const chosen: number[] = [candidates[0].idx];
    for (const c of candidates) {
      if (chosen.length >= 3) break;
      const cn = this.nodes[c.idx];
      if (chosen.every((prevIdx) => Math.hypot(cn.x - this.nodes[prevIdx].x, cn.y - this.nodes[prevIdx].y) >= 120)) {
        chosen.push(c.idx);
      }
    }
    return chosen;
  }

  private anchorStops(): AnchoredStop[] {
    const out: AnchoredStop[] = [];
    for (const st of this.rawStops) {
      if (!st.name || st.name.length < 2) continue;
      const nodeIdx = this.findNearestNode(st.xy[0], st.xy[1], 75);
      if (nodeIdx === -1) continue;
      out.push({ ...st, nodeIdx });
    }
    for (const sp of this.anchoredSpots) {
      if (sp.type === 'park') {
        out.push({
          id: sp.id,
          category: 'park',
          name: sp.name,
          lat: sp.lat,
          lon: sp.lon,
          xy: sp.xy,
          outdoor: true,
          cuisine: null,
          hours: null,
          nodeIdx: sp.nodeIdx,
        });
      }
    }
    return out;
  }

  findNearestNode(
    x: number,
    y: number,
    maxDist = 650,
    preferTwoCore = false,
    requiredComp?: number
  ): number {
    const cx0 = Math.floor(x / NODE_GRID_CELL);
    const cy0 = Math.floor(y / NODE_GRID_CELL);
    const maxCells = Math.ceil(maxDist / NODE_GRID_CELL) + 1;
    let best = -1;
    let bestD2 = maxDist * maxDist;
    let bestCore = -1;
    let bestCoreD2 = Math.min(85, maxDist) ** 2;

    for (let r = 0; r <= maxCells; r++) {
      const minRingDist = Math.max(0, (r - 1) * NODE_GRID_CELL);
      if (minRingDist * minRingDist >= bestD2) break;

      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
          const bucket = this.nodeGrid.get((cx0 + dx + 10000) * 20000 + (cy0 + dy + 10000));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const idx = bucket[i];
            const n = this.nodes[idx];
            if (requiredComp !== undefined && n.comp !== requiredComp) continue;
            const d2 = (n.x - x) * (n.x - x) + (n.y - y) * (n.y - y);
            if (d2 < bestD2) {
              bestD2 = d2;
              best = idx;
            }
            if (preferTwoCore && n.isTwoCore && d2 < bestCoreD2) {
              bestCoreD2 = d2;
              bestCore = idx;
            }
          }
        }
      }
    }
    return preferTwoCore && bestCore !== -1 ? bestCore : best;
  }

  private evaluateSingleEdgeSun(
    e: CoreEdge,
    sun: SunPosition,
    month1to12: number
  ): { ratio: number; shadeRatio: number; bits: Uint8Array; shadeBits: Uint8Array; sides: Uint8Array } {
    const bits = new Uint8Array(e.samples.length);
    const shadeBits = new Uint8Array(e.samples.length);
    const sides = new Uint8Array(e.samples.length);
    let sunSum = 0;
    let shadeSum = 0;
    const isNarrowTrail = e.hw === 'footway' || e.hw === 'path' || e.hw === 'track' || e.hw === 'steps';
    const hwWidth = e.isPlazaEdge || e.isWaterfront ? 5.5 : e.hw === 'pedestrian' ? 4.0 : isNarrowTrail ? 1.5 : 3.2;

    for (let k = 0; k < e.samples.length; k++) {
      const pt = e.samples[k];
      const res = this.shadowEngine.evaluateStreetPointSun(pt.x, pt.y, pt.tx, pt.ty, sun, hwWidth, month1to12);
      sunSum += res.transmission;
      shadeSum += res.shadeTransmission;
      if (res.inSun) bits[k] = 1;
      if (res.shadeTransmission >= 0.5) shadeBits[k] = 1;
      sides[k] = encodeSunnySide(res.sunnySide);
    }
    return {
      ratio: sunSum / e.samples.length,
      shadeRatio: shadeSum / e.samples.length,
      bits,
      shadeBits,
      sides,
    };
  }

  private async evaluateEdgeSun(
    startNode: CoreNode,
    radius: number,
    sun: SunPosition,
    hasDirectSun: boolean,
    month1to12: number,
    signal?: AbortSignal
  ): Promise<EdgeSunMap> {
    const useSun = sun.isDay && hasDirectSun;
    if (!useSun) {
      const sunRatio = new Float32Array(this.edges.length);
      sunRatio.fill(-1);
      const shadeSunRatio = new Float32Array(this.edges.length);
      shadeSunRatio.fill(-1);
      const edgeSampleBits: (Uint8Array | undefined)[] = new Array(this.edges.length);
      const edgeShadeBits: (Uint8Array | undefined)[] = new Array(this.edges.length);
      const edgeSampleSides: (Uint8Array | undefined)[] = new Array(this.edges.length);
      const r2 = (radius + 150) ** 2;
      const sx = startNode.x;
      const sy = startNode.y;
      for (let i = 0; i < this.edges.length; i++) {
        const e = this.edges[i];
        const d2 = (e.midX - sx) * (e.midX - sx) + (e.midY - sy) * (e.midY - sy);
        if (d2 <= r2) {
          sunRatio[i] = 0;
          shadeSunRatio[i] = 0;
        }
      }
      return { sunRatio, shadeSunRatio, edgeSampleBits, edgeShadeBits, edgeSampleSides };
    }

    const bucketX = Math.round(startNode.x / 150);
    const bucketY = Math.round(startNode.y / 150);
    const bucketR = Math.ceil(radius / 250);
    const key = `${month1to12}_${Math.round(sun.altitudeDeg * 4)}_${Math.round(sun.azimuthDeg * 2)}_${bucketX}_${bucketY}_${bucketR}`;
    const cached = this.sunCache.get(key);
    if (cached) return cached;

    const sunRatio = new Float32Array(this.edges.length);
    sunRatio.fill(-1);
    const shadeSunRatio = new Float32Array(this.edges.length);
    shadeSunRatio.fill(-1);
    const edgeSampleBits: (Uint8Array | undefined)[] = new Array(this.edges.length);
    const edgeShadeBits: (Uint8Array | undefined)[] = new Array(this.edges.length);
    const edgeSampleSides: (Uint8Array | undefined)[] = new Array(this.edges.length);

    const evalR = bucketR * 250 + 150;
    const r2 = evalR * evalR;
    const sx = bucketX * 150;
    const sy = bucketY * 150;

    let lastYield = performance.now();
    for (let i = 0; i < this.edges.length; i++) {
      if ((i & 255) === 0 && performance.now() - lastYield >= EVENT_LOOP_SLICE_MS) {
        await yieldToEventLoop(signal);
        lastYield = performance.now();
      }
      const e = this.edges[i];
      const d2 = (e.midX - sx) * (e.midX - sx) + (e.midY - sy) * (e.midY - sy);
      if (d2 > r2) continue;
      const res = this.evaluateSingleEdgeSun(e, sun, month1to12);
      sunRatio[i] = res.ratio;
      shadeSunRatio[i] = res.shadeRatio;
      edgeSampleBits[i] = res.bits;
      edgeShadeBits[i] = res.shadeBits;
      edgeSampleSides[i] = res.sides;
    }

    const result: EdgeSunMap = { sunRatio, shadeSunRatio, edgeSampleBits, edgeShadeBits, edgeSampleSides };
    if (this.sunCache.size > 28) {
      const firstKey = this.sunCache.keys().next().value;
      if (firstKey) this.sunCache.delete(firstKey);
    }
    this.sunCache.set(key, result);
    return result;
  }

  private computeEdgeBaseCost(
    e: CoreEdge,
    sr: number,
    opts: {
      hasDirectSun: boolean;
      effectivePreference: 'sun' | 'shade';
      sunWeight: number;
      calmWeight: number;
      busyMult: number;
      isRain: boolean;
      isColdWindy: boolean;
      windDirDeg?: number;
      waterfrontBonus: number;
      plazaBonus: number;
      greenBonus?: number;
      forestMult?: number;
      flatMode?: boolean;
      windShelterMode?: boolean;
    }
  ): number {
    const shadeOrSunPen = !opts.hasDirectSun
      ? 1
      : opts.effectivePreference === 'shade'
        ? 1 + sr * opts.sunWeight
        : 1 + (1 - sr) * opts.sunWeight;

    const pleasantPen = 1 + (1 - e.pleasantness) * opts.calmWeight;
    const busyExtra = e.isBusy ? opts.busyMult : e.isTertiary ? 1.35 : 1.0;

    let envMult = 1.0;
    const isGreenEdge = e.isForestEdge || e.isParkEdge;
    const greenMult = opts.greenBonus ?? (opts.effectivePreference === 'shade' ? 0.56 : 0.72);
    if (e.isWaterfront && isGreenEdge) {
      // Combine riverside + park bonus cleanly instead of discarding either attribute
      if (opts.isRain) envMult = Math.min(1.08, greenMult * 1.15);
      else if (opts.isColdWindy) envMult = Math.max(greenMult, 1.05 + 0.15 * computeWindAlignment(e, opts.windDirDeg));
      else envMult = Math.max(0.4, greenMult * 0.88);
    } else if (e.isWaterfront) {
      if (opts.isRain) {
        envMult = 1.18;
      } else if (opts.isColdWindy) {
        envMult = 1.32 + 0.25 * computeWindAlignment(e, opts.windDirDeg);
      } else if (opts.effectivePreference === 'shade' && opts.hasDirectSun && sr > 0.6) {
        envMult = 1.16;
      } else {
        envMult = opts.waterfrontBonus;
      }
    } else if (isGreenEdge) {
      envMult = greenMult;
    } else if (e.isPlazaEdge) {
      if (opts.isRain) envMult = 0.88;
      else if (opts.effectivePreference === 'shade' && opts.hasDirectSun && sr > 0.6) envMult = 1.18;
      else envMult = opts.plazaBonus;
    }

    if (opts.forestMult !== undefined && e.isForestEdge) {
      envMult *= opts.forestMult;
    }

    if (opts.windShelterMode) {
      if (e.isWaterfront && !e.isForestEdge) {
        envMult *= 2.2;
      } else if (e.isPlazaEdge) {
        envMult *= 1.45;
      } else if (e.isForestEdge) {
        envMult *= 0.55;
      } else {
        const align = computeWindAlignment(e, opts.windDirDeg);
        envMult *= (1 + 0.85 * align) * (align < 0.35 && !e.isBusy ? 0.78 : 1);
      }
    }

    const isGreenOrSteps = e.isParkEdge || e.isForestEdge || e.hw === 'steps';
    let slopeMult = isGreenOrSteps
      ? e.maxGrade > 0.16
        ? Math.min(1.55, 1 + (e.maxGrade - 0.16) * 2.5)
        : 1
      : e.maxGrade > 0.14
        ? Math.min(1.85, 1 + (e.maxGrade - 0.14) * 3.5)
        : 1;

    if (opts.flatMode) {
      slopeMult = e.maxGrade > 0.025 ? Math.min(4.5, 1 + (e.maxGrade - 0.025) * 35) : 1;
      if (e.hw === 'steps') slopeMult *= 2.8;
    }

    return e.len * shadeOrSunPen * pleasantPen * busyExtra * envMult * slopeMult;
  }

  private computeElevationGain(xyPoly: [number, number][]): number {
    if (!this.shadowEngine.hasRelief || !this.shadowEngine.elevation || xyPoly.length < 2) return 0;
    const elev = this.shadowEngine.elevation;
    let lastAnchorZ = elev.sampleXY(xyPoly[0][0], xyPoly[0][1]);
    let gain = 0;
    for (let i = 1; i < xyPoly.length; i++) {
      const z = elev.sampleXY(xyPoly[i][0], xyPoly[i][1]);
      const diff = z - lastAnchorZ;
      if (diff >= 1.5) {
        gain += diff;
        lastAnchorZ = z;
      } else if (diff <= -1.5) {
        lastAnchorZ = z;
      }
    }
    return Math.round(gain);
  }

  private appendEdgeToSegments(
    segments: RouteSegment[],
    edge: CoreEdge,
    forward: boolean,
    bits: Uint8Array | undefined,
    sides: Uint8Array | undefined,
    hasDirectSun: boolean
  ): void {
    const pts = forward ? edge.pts : [...edge.pts].reverse();
    const numSamples = bits ? bits.length : 1;
    const inGreenery = edge.isParkEdge || edge.isForestEdge;
    const invTotal = edge.len > 1e-6 ? 1 / edge.len : 1;
    let accLen = 0;

    for (let p = 1; p < pts.length; p++) {
      const segLen = Math.hypot(pts[p][0] - pts[p - 1][0], pts[p][1] - pts[p - 1][1]);
      const midFrac = Math.max(0, Math.min(0.9999, (accLen + segLen * 0.5) * invTotal));
      accLen += segLen;
      const sIdx = Math.min(numSamples - 1, Math.floor((forward ? midFrac : 1 - midFrac) * numSamples));
      const inSun = hasDirectSun && bits ? bits[sIdx] === 1 : false;
      const rawSide = hasDirectSun && sides ? decodeSunnySide(sides[sIdx], forward) : 'none';
      const streetName = edge.name;
      const c0: [number, number] = [pts[p - 1][2], pts[p - 1][3]];
      const c1: [number, number] = [pts[p][2], pts[p][3]];

      const lastSeg = segments[segments.length - 1];
      if (
        lastSeg &&
        lastSeg.inSun === inSun &&
        Boolean(lastSeg.inGreenery) === inGreenery &&
        lastSeg.sunnySide === rawSide &&
        (lastSeg.streetName ?? null) === (streetName ?? null)
      ) {
        lastSeg.coords.push(c1);
      } else {
        segments.push({ inSun, inGreenery, sunnySide: rawSide, streetName, coords: [c0, c1] });
      }
    }
  }

  private async rescoreWithTemporalSun<T extends ScoredLoop>(
    candidates: T[],
    startDate: Date,
    month1to12: number,
    hasDirectSun: boolean,
    weather: SolarWeatherState,
    effectivePreference: 'sun' | 'shade',
    sunPriority: number,
    isLoopMode: boolean,
    activeStopType: Exclude<StopCategory, 'none'> | null,
    baseDirectLen = 0,
    signal?: AbortSignal
  ): Promise<T[]> {
    if (!hasDirectSun || candidates.length === 0) return candidates;
    const sunByBucket = new Map<number, SunPosition>();
    const edgeBucketMemo = new Map<
      string,
      { ratio: number; shadeRatio: number; bits: Uint8Array; shadeBits: Uint8Array; sides: Uint8Array }
    >();

    const getSunForBucket = (b: number): SunPosition => {
      let s = sunByBucket.get(b);
      if (!s) {
        const dt = new Date(startDate.getTime() + b * 900_000);
        s = getSunPosition(dt, this.meta.center.lat, this.meta.center.lon);
        sunByBucket.set(b, s);
      }
      return s;
    };

    const sunshineFactor = weather.sunshineFactor;
    const sunScale = hasDirectSun
      ? weather.feelsLike <= 12 && effectivePreference === 'sun'
        ? Math.max(0.78, 0.35 + 0.65 * sunshineFactor)
        : 0.35 + 0.65 * sunshineFactor
      : 0;
    const isRain = weather.skyCondition === 'rain';
    const isColdWindy = weather.wind >= 22 && weather.feelsLike < 14;
    const tw = getTempWeights(weather.feelsLike, effectivePreference, hasDirectSun);

    const rescored: T[] = [];
    let lastYield = performance.now();
    for (const cand of candidates) {
      if (performance.now() - lastYield >= EVENT_LOOP_SLICE_MS) {
        await yieldToEventLoop(signal);
        lastYield = performance.now();
      }
      let cumDist = 0;
      let sunLen = 0;
      let nonGreenSunLen = 0;
      const segments: RouteSegment[] = [];

      for (let i = 0; i < cand.edgeSeq.length; i++) {
        const eid = cand.edgeSeq[i];
        const edge = this.edges[eid];
        const forward = edge.u === cand.nodeSeq[i];
        const midDist = cumDist + edge.len * 0.5;
        const bucket = Math.floor(midDist / WALK_SPEED_MPS / 900);
        const bucketSun = getSunForBucket(bucket);

        let ev: { ratio: number; shadeRatio: number; bits: Uint8Array; shadeBits: Uint8Array; sides: Uint8Array };
        if (!bucketSun.isDay) {
          ev = {
            ratio: 0,
            shadeRatio: 0,
            bits: new Uint8Array(edge.samples.length),
            shadeBits: new Uint8Array(edge.samples.length),
            sides: new Uint8Array(edge.samples.length),
          };
        } else {
          const mKey = `${eid}_${bucket}`;
          const memo = edgeBucketMemo.get(mKey);
          if (memo) {
            ev = memo;
          } else {
            ev = this.evaluateSingleEdgeSun(edge, bucketSun, month1to12);
            edgeBucketMemo.set(mKey, ev);
          }
        }

        const effectiveRatio = effectivePreference === 'shade' ? ev.shadeRatio : ev.ratio;
        const effectiveBits = effectivePreference === 'shade' ? ev.shadeBits : ev.bits;
        sunLen += edge.len * effectiveRatio;
        if (!(edge.isParkEdge || edge.isForestEdge)) {
          nonGreenSunLen += edge.len * effectiveRatio;
        }
        cumDist += edge.len;
        this.appendEdgeToSegments(segments, edge, forward, effectiveBits, ev.sides, bucketSun.isDay);
      }

      const avgSun = cand.totalLen > 0 ? sunLen / cand.totalLen : 0;
      const sunPct = hasDirectSun ? Math.round(avgSun * 100) : 0;
      const sunOutsideGreenPct =
        hasDirectSun && cand.totalLen > 0
          ? Math.max(
              0,
              Math.min(sunPct, 100 - cand.greenPct, Math.round((nonGreenSunLen / cand.totalLen) * 100))
            )
          : 0;
      const prefRatio = effectivePreference === 'shade' ? 1 - avgSun : avgSun;

      let totalScore: number;
      if (isLoopMode) {
        const sunTerm = prefRatio * (1.2 + sunPriority * 2.2) * sunScale * tw.sunScoreMult;
        const pleasantTerm = cand.avgPleasant * (2.0 - sunPriority * 0.45);
        const natureTerm =
          (Math.min(0.85, cand.greenRatio) *
            (effectivePreference === 'shade' ? 1.15 : hasDirectSun ? 0.85 : 1.05) +
            (!isRain && !isColdWindy
              ? Math.min(0.55, cand.waterfrontRatio) * (effectivePreference === 'shade' ? 0.45 : 0.58)
              : 0)) *
          tw.natureScoreMult;
        const spotBonus = computeImmersionSpotBonus(cand.passedSpots, cand.spotImmersionMap, isRain || isColdWindy);
        const shapeTerm = Math.min(0.65, cand.compactness) * 0.65;
        const stopSunRatio = cand.stop
          ? effectivePreference === 'shade'
            ? 1 - cand.stop.rawSunRatio
            : cand.stop.rawSunRatio
          : 0;
        const stopOpenBoost = cand.stop?.openStatus === 'open' ? 0.35 : 0;
        const stopBonus = activeStopType
          ? cand.stop
            ? 0.75 + stopSunRatio * 0.45 + stopOpenBoost
            : -0.9
          : 0;
        const outAndBackPen = cand.isOutAndBack ? 1.6 : 0;
        totalScore =
          sunTerm +
          pleasantTerm +
          natureTerm +
          spotBonus +
          shapeTerm +
          cand.distAccuracy * 0.35 +
          stopBonus -
          cand.busyRatio * 2.2 -
          cand.overlapRatio * (cand.greenRatio >= 0.3 ? 1.5 : 2.6) -
          outAndBackPen;
      } else {
        const detourPenalty = Math.max(0, cand.totalLen / Math.max(1, baseDirectLen) - 1) * 1.3;
        const natureTerm =
          (Math.min(0.55, cand.greenRatio) * (effectivePreference === 'shade' ? 0.85 : 0.52) +
            (!isRain && !isColdWindy ? Math.min(0.4, cand.waterfrontRatio) * 0.38 : 0)) *
          tw.natureScoreMult;
        const stopSunRatio = cand.stop
          ? effectivePreference === 'shade'
            ? 1 - cand.stop.rawSunRatio
            : cand.stop.rawSunRatio
          : 0;
        const stopOpenBoost = cand.stop?.openStatus === 'open' ? 0.35 : 0;
        const stopBonus = activeStopType ? (cand.stop ? 0.8 + stopSunRatio * 0.4 + stopOpenBoost : -0.6) : 0;
        totalScore =
          prefRatio * (1.5 + sunPriority * 2.0) * sunScale * tw.sunScoreMult +
          cand.avgPleasant * 1.6 +
          natureTerm +
          stopBonus -
          detourPenalty -
          cand.busyRatio * 1.8;
      }

      rescored.push({
        ...cand,
        avgSun,
        sunPct,
        sunOutsideGreenPct,
        segments,
        totalScore,
      });
    }
    return rescored;
  }

  private dijkstra(
    src: number,
    dst: number,
    edgeCost: Float64Array,
    usedEdgeSet: Set<number> | null,
    nodePenalty: Float32Array | null,
    maxCost = Infinity,
    allowReuseMult = 18
  ): { edgeSeq: number[]; nodeSeq: number[]; cost: number } | null {
    const N = this.nodes.length;
    const dist = new Float64Array(N);
    dist.fill(Infinity);
    const prevNode = new Int32Array(N);
    prevNode.fill(-1);
    const prevEdge = new Int32Array(N);
    prevEdge.fill(-1);

    dist[src] = 0;
    const heap = new MinHeap();
    heap.push(src, 0);

    while (heap.size > 0) {
      const top = heap.pop()!;
      const u = top.node;
      if (top.priority > dist[u]) continue;
      if (u === dst || top.priority > maxCost) break;

      const peid = prevEdge[u];
      const prevEdgeObj = peid >= 0 ? this.edges[peid] : null;
      const neighbors = this.adj[u];
      for (let i = 0; i < neighbors.length; i++) {
        const { to: v, eid } = neighbors[i];
        if (eid === peid || v === u) continue;
        const base = edgeCost[eid];
        if (base >= 1e9) continue;

        let step = base;
        // Soft fixed turn penalty on city streets to avoid unnecessary grid staircasing
        if (prevEdgeObj) {
          const curEdge = this.edges[eid];
          if (!curEdge.isParkEdge && !curEdge.isForestEdge && curEdge.name !== prevEdgeObj.name) {
            step += 6;
          }
        }
        if (usedEdgeSet && usedEdgeSet.has(eid)) step *= allowReuseMult;
        if (nodePenalty && nodePenalty[v] > 1 && v !== dst) step *= nodePenalty[v];

        const nd = top.priority + step;
        if (nd < dist[v]) {
          dist[v] = nd;
          prevNode[v] = u;
          prevEdge[v] = eid;
          heap.push(v, nd);
        }
      }
    }

    if (dist[dst] === Infinity) return null;

    const edgeSeq: number[] = [];
    const nodeSeq: number[] = [dst];
    let cur = dst;
    while (cur !== src) {
      const pe = prevEdge[cur];
      const pn = prevNode[cur];
      if (pe === -1 || pn === -1) return null;
      edgeSeq.push(pe);
      nodeSeq.push(pn);
      cur = pn;
    }
    edgeSeq.reverse();
    nodeSeq.reverse();
    return { edgeSeq, nodeSeq, cost: dist[dst] };
  }

  async generateLoops(params: {
    startLon: number;
    startLat: number;
    durationMin?: number;
    sun: SunPosition;
    weather: SolarWeatherState;
    sunPriority?: number;
    stopType?: StopCategory;
    preference?: SunPreference;
    startDate?: Date;
    timeZone?: string;
    signal?: AbortSignal;
  }): Promise<{
    error?: string;
    elapsedMs: number;
    start: { lon: number; lat: number };
    targetDist: number;
    evaluatedCount: number;
    validCount: number;
    effectivePreference: 'sun' | 'shade';
    loops: RouteLoop[];
  }> {
    return withRouteComputeSlot(async () => {
      const t0 = performance.now();
      const {
        startLon,
        startLat,
        durationMin = DEFAULT_LOOP_DURATION_MIN,
        sun,
        weather,
        sunPriority = 0.65,
        stopType = 'none',
        preference = 'auto',
        startDate = new Date(),
        timeZone = 'UTC',
        signal,
      } = params;

      const hasDirectSun = sun.isDay && weather.hasDirectSun;
      const effectivePreference: 'sun' | 'shade' =
        preference === 'shade'
          ? 'shade'
          : preference === 'sun'
            ? 'sun'
            : weather.feelsLike >= 28 && hasDirectSun
              ? 'shade'
              : 'sun';
      const isRain = weather.skyCondition === 'rain';
      const isColdWindy = weather.wind >= 22 && weather.feelsLike < 14;
      const month1to12 = Number(getDateHourInTimeZone(startDate, timeZone).dateStr.slice(5, 7)) || (startDate.getUTCMonth() + 1);
      const sunshineFactor = hasDirectSun ? weather.sunshineFactor : 0;
      const sunScale = hasDirectSun
        ? weather.feelsLike <= 12 && effectivePreference === 'sun'
          ? Math.max(0.78, 0.35 + 0.65 * sunshineFactor)
          : 0.35 + 0.65 * sunshineFactor
        : 0;
      const tw = getTempWeights(weather.feelsLike, effectivePreference, hasDirectSun);

      const [sx, sy] = this.toLocal(startLon, startLat);
      const startIdx = this.findNearestNode(sx, sy, 650, true);

      if (startIdx === -1) {
        return {
          error: 'Aucun réseau piéton trouvé autour de ce point de départ.',
          elapsedMs: Math.round(performance.now() - t0),
          start: { lon: startLon, lat: startLat },
          targetDist: 0,
          evaluatedCount: 0,
          validCount: 0,
          effectivePreference,
          loops: [],
        };
      }

      const startNode = this.nodes[startIdx];
      const targetDist = Math.max(700, Math.min(5200, durationMin * 60 * WALK_SPEED_MPS));
      const searchRadius = Math.min(2800, Math.max(1050, targetDist * 0.68));

      const sunMap = await this.evaluateEdgeSun(
        startNode,
        searchRadius,
        sun,
        hasDirectSun,
        month1to12,
        signal
      );
      const activeSunRatio = effectivePreference === 'shade' ? sunMap.shadeSunRatio : sunMap.sunRatio;

      const edgeCost = new Float64Array(this.edges.length);
      const sunWeight = hasDirectSun ? (0.7 + sunPriority * 2.1) * sunScale * tw.sunCostMult : 0;
      const calmWeight = hasDirectSun ? (1.9 - sunPriority * 0.55 * sunScale) * 2.2 : 2.1 * 2.2;

      for (let i = 0; i < this.edges.length; i++) {
        const e = this.edges[i];
        const sr = activeSunRatio[i];
        if (sr < 0) {
          edgeCost[i] = 1e10;
          continue;
        }
        edgeCost[i] = this.computeEdgeBaseCost(e, sr, {
          hasDirectSun,
          effectivePreference,
          sunWeight,
          calmWeight,
          busyMult: 2.4,
          isRain,
          isColdWindy,
          windDirDeg: weather.windDirDeg,
          waterfrontBonus: 0.68,
          plazaBonus: 0.78,
        });
      }

      const natureEdgeCost = new Float64Array(this.edges.length);
      for (let i = 0; i < this.edges.length; i++) {
        const sr = activeSunRatio[i];
        if (sr < 0) {
          natureEdgeCost[i] = 1e10;
          continue;
        }
        natureEdgeCost[i] = this.computeEdgeBaseCost(this.edges[i], sr, {
          hasDirectSun,
          effectivePreference,
          sunWeight: sunWeight * 0.38,
          calmWeight,
          busyMult: 2.6,
          isRain,
          isColdWindy,
          windDirDeg: weather.windDirDeg,
          waterfrontBonus: 0.52,
          plazaBonus: 0.8,
          greenBonus: 0.42,
        });
      }

      const evaluatedSpots: EvaluatedSpot[] = [];
      for (const sp of this.anchoredSpots) {
        if (this.nodes[sp.nodeIdx].comp !== startNode.comp) continue;
        const dist = Math.hypot(sp.xy[0] - startNode.x, sp.xy[1] - startNode.y);
        if (dist > searchRadius) continue;
        const rawSun = hasDirectSun
          ? this.shadowEngine.evaluateSpotSun(sp.xy[0], sp.xy[1], sp.radius, sun, month1to12)
          : 0;
        evaluatedSpots.push({
          ...sp,
          distFromStart: Math.round(dist),
          sunPct: hasDirectSun ? Math.round(rawSun * 100) : 0,
          rawSunRatio: rawSun,
          angle: Math.atan2(sp.xy[1] - startNode.y, sp.xy[0] - startNode.x),
        });
      }

      const activeStopType: Exclude<StopCategory, 'none'> | null =
        stopType !== 'none' && stopType in STOP_META ? stopType : null;
      const rawEvaluatedStops: EvaluatedStop[] = [];
      if (activeStopType) {
        for (const st of this.anchoredStops) {
          if (st.category !== activeStopType || this.nodes[st.nodeIdx].comp !== startNode.comp) continue;
          const dist = Math.hypot(st.xy[0] - startNode.x, st.xy[1] - startNode.y);
          if (dist > searchRadius * 0.92) continue;
          const radius = st.category === 'park' ? 32 : 10;
          const rawSun = hasDirectSun
            ? this.shadowEngine.evaluateSpotSun(st.xy[0], st.xy[1], radius, sun, month1to12)
            : 0;
          // Estimate arrival slightly above straight-line distance (~1.35x path factor)
          const arrivalDate = new Date(startDate.getTime() + ((dist * 1.35) / WALK_SPEED_MPS) * 1000);
          const openStatus =
            st.category === 'park' && !st.hours ? 'unknown' : evaluateOpeningHours(st.hours, arrivalDate, timeZone);
          rawEvaluatedStops.push({
            ...st,
            distFromStart: Math.round(dist),
            sunPct: hasDirectSun ? Math.round(rawSun * 100) : 0,
            rawSunRatio: rawSun,
            angle: Math.atan2(st.xy[1] - startNode.y, st.xy[0] - startNode.x),
            openStatus,
          });
        }
      }
      const nonClosedStops = rawEvaluatedStops.filter((s) => s.openStatus !== 'closed');
      const evaluatedStops = nonClosedStops.length > 0 ? nonClosedStops : rawEvaluatedStops;

      const minAnchorDist = Math.max(140, targetDist * 0.14);
      const minScenicDist = Math.max(85, targetDist * 0.08);
      const maxAnchorDist = Math.min(searchRadius * 0.9, targetDist * 0.45);

      // Dynamically anchor large parks & forests (whose centroid may be far, e.g. 2.5 km away)
      // using the interior footpath nodes closest to the user's starting point!
      const seenEvalSpotKey = new Set(
        evaluatedSpots.filter((s) => s.isNamed).map((s) => `${s.type}:${normalizeSpotKey(s.name)}`)
      );
      const dynamicParkSpots: RawSpot[] = [
        ...this.parkPolys.filter((p) => p.name),
        ...this.shadowEngine.woods
          .filter((w) => w.name)
          .map((w) => ({
            id: `dw_${w.id}`,
            name: w.name,
            type: 'forest' as const,
            lat: this.meta.center.lat + ((w.b[1] + w.b[3]) * 0.5) / this.meta.metersPerDegLat,
            lon: this.meta.center.lon + ((w.b[0] + w.b[2]) * 0.5) / this.meta.metersPerDegLon,
            xy: [(w.b[0] + w.b[2]) * 0.5, (w.b[1] + w.b[3]) * 0.5] as [number, number],
            radius: Math.round(Math.hypot(w.b[2] - w.b[0], w.b[3] - w.b[1]) * 0.5),
            poly: w.r,
            polyBbox: w.b,
            holes: w.holes,
          })),
      ];
      for (const sp of dynamicParkSpots) {
        if (!sp.name) continue;
        const normKey = `${sp.type}:${normalizeSpotKey(sp.name)}`;
        if (seenEvalSpotKey.has(normKey)) {
          // Still refresh interiorNodes for already-present large parks (> 200 m radius)
          if (sp.radius >= 200) {
            const existing = evaluatedSpots.find(
              (es) => es.isNamed && es.type === sp.type && normalizeSpotKey(es.name) === normalizeSpotKey(sp.name!)
            );
            if (existing) {
              const nearNodes = this.findAccessibleParkNodesNear(
                sp,
                startNode.x,
                startNode.y,
                startNode.comp,
                minScenicDist,
                maxAnchorDist
              );
              if (nearNodes.length > 0) {
                existing.interiorNodes = nearNodes;
                existing.nodeIdx = nearNodes[0];
                const nn = this.nodes[nearNodes[0]];
                existing.distFromStart = Math.round(Math.hypot(nn.x - startNode.x, nn.y - startNode.y));
                existing.angle = Math.atan2(nn.y - startNode.y, nn.x - startNode.x);
              }
            }
          }
          continue;
        }
        const nearNodes = this.findAccessibleParkNodesNear(
          sp,
          startNode.x,
          startNode.y,
          startNode.comp,
          minScenicDist,
          maxAnchorDist
        );
        if (nearNodes.length === 0) continue;
        seenEvalSpotKey.add(normKey);
        const nn = this.nodes[nearNodes[0]];
        const rawSun = hasDirectSun
          ? this.shadowEngine.evaluateSpotSun(nn.x, nn.y, Math.min(sp.radius, 80), sun, month1to12)
          : 0;
        evaluatedSpots.push({
          ...sp,
          name: sp.name,
          isNamed: true,
          nodeIdx: nearNodes[0],
          interiorNodes: nearNodes,
          xy: [nn.x, nn.y],
          distFromStart: Math.round(Math.hypot(nn.x - startNode.x, nn.y - startNode.y)),
          sunPct: hasDirectSun ? Math.round(rawSun * 100) : 0,
          rawSunRatio: rawSun,
          angle: Math.atan2(nn.y - startNode.y, nn.x - startNode.x),
        });
      }

      // Build balanced anchor pool with explicit category quotas (never evicts stops or compass sectors!)
      const seenAnchorNode = new Set<number>();
      const parkAnchors: CandidateAnchor[] = [];
      const stopAnchors: CandidateAnchor[] = [];
      const spotAnchors: CandidateAnchor[] = [];
      const sectorAnchors: CandidateAnchor[] = [];

      const scoreSpotAnchor = (s: EvaluatedSpot): number => {
        const prefRatio = effectivePreference === 'shade' ? 1 - s.rawSunRatio : s.rawSunRatio;
        const isGreen = s.type === 'park' || s.type === 'forest';
        const sizeBonus = Math.min(0.75, Math.log2(Math.max(1, s.radius / 22)) * 0.22);
        const greenWeight = isGreen
          ? (effectivePreference === 'shade' ? 0.55 : 0.35) +
            sizeBonus +
            (s.type === 'forest' ? 0.18 : 0) +
            (s.isNamed ? 0.25 : 0) +
            (s.type === 'park' && activeStopType === 'park' ? 0.45 : 0)
          : 0;
        const quaiWeight =
          s.type === 'quai'
            ? isRain || isColdWindy
              ? -0.3
              : effectivePreference === 'shade'
                ? 0.16
                : 0.3
            : 0;
        return (
          (s.curated ? 0.25 : 0) +
          (hasDirectSun ? prefRatio * (0.45 + 0.4 * sunPriority) : 0) +
          greenWeight +
          quaiWeight +
          (s.type === 'plaza' ? 0.12 : 0)
        );
      };

      const nearbyParks = evaluatedSpots
        .filter(
          (s) =>
            (s.type === 'park' || s.type === 'forest') &&
            s.distFromStart <= maxAnchorDist * 1.1
        )
        .sort((a, b) => scoreSpotAnchor(b) - scoreSpotAnchor(a));

      for (const p of nearbyParks) {
        if (parkAnchors.length >= 8) break;
        const nIdx = p.interiorNodes[0];
        if (nIdx === startIdx || seenAnchorNode.has(nIdx)) continue;
        const pn = this.nodes[nIdx];
        const d = Math.hypot(pn.x - startNode.x, pn.y - startNode.y);
        if (d < minScenicDist && p.interiorNodes.length < 2) continue;
        seenAnchorNode.add(nIdx);
        parkAnchors.push({
          nodeIdx: nIdx,
          name: p.isNamed ? p.name : null,
          kind: p.type,
          rawSunRatio: p.rawSunRatio,
          dist: d,
          angle: Math.atan2(pn.y - startNode.y, pn.x - startNode.x),
          score: 1.2 + scoreSpotAnchor(p),
          parkId: p.id,
        });
      }

      if (activeStopType) {
        const stopCands = evaluatedStops
          .filter((st) => st.distFromStart >= Math.min(80, minAnchorDist) && st.distFromStart <= maxAnchorDist)
          .sort((a, b) => {
            const outA = isRain || isColdWindy ? (a.outdoor ? -0.15 : 0.2) : a.outdoor ? 0.28 : 0;
            const outB = isRain || isColdWindy ? (b.outdoor ? -0.15 : 0.2) : b.outdoor ? 0.28 : 0;
            const openA = a.openStatus === 'open' ? 0.35 : 0;
            const openB = b.openStatus === 'open' ? 0.35 : 0;
            const prefA = effectivePreference === 'shade' ? 1 - a.rawSunRatio : a.rawSunRatio;
            const prefB = effectivePreference === 'shade' ? 1 - b.rawSunRatio : b.rawSunRatio;
            return (hasDirectSun ? prefB : 0) + outB + openB - ((hasDirectSun ? prefA : 0) + outA + openA);
          });
        for (const st of stopCands.slice(0, 6)) {
          if (st.nodeIdx === startIdx || seenAnchorNode.has(st.nodeIdx)) continue;
          seenAnchorNode.add(st.nodeIdx);
          const prefSun = effectivePreference === 'shade' ? 1 - st.rawSunRatio : st.rawSunRatio;
          stopAnchors.push({
            nodeIdx: st.nodeIdx,
            name: st.name,
            kind: st.category,
            rawSunRatio: st.rawSunRatio,
            dist: st.distFromStart,
            angle: st.angle,
            score: 1.45 + (hasDirectSun ? prefSun : 0) + (st.openStatus === 'open' ? 0.35 : 0),
          });
        }
      }

      const plazaCands = evaluatedSpots
        .filter(
          (s) =>
            s.type !== 'park' &&
            s.type !== 'forest' &&
            s.distFromStart >= minAnchorDist &&
            s.distFromStart <= maxAnchorDist
        )
        .sort((a, b) => scoreSpotAnchor(b) - scoreSpotAnchor(a));
      for (const s of plazaCands.slice(0, 6)) {
        if (s.nodeIdx === startIdx || seenAnchorNode.has(s.nodeIdx)) continue;
        seenAnchorNode.add(s.nodeIdx);
        spotAnchors.push({
          nodeIdx: s.nodeIdx,
          name: s.name,
          kind: s.type,
          rawSunRatio: s.rawSunRatio,
          dist: s.distFromStart,
          angle: s.angle,
          score: 1.0 + scoreSpotAnchor(s),
        });
      }

      // Always collect best compass sector junctions across 2 rings for reliable directional coverage
      const sectors: (CandidateAnchor | null)[] = Array.from({ length: 8 }, () => null);
      for (let i = 0; i < this.nodes.length; i++) {
        const n = this.nodes[i];
        if (n.comp !== startNode.comp || i === startIdx) continue;
        const dist = Math.hypot(n.x - startNode.x, n.y - startNode.y);
        if (dist < targetDist * 0.17 || dist > targetDist * 0.42) continue;
        const adjList = this.adj[i];
        let sunSum = 0;
        let plSum = 0;
        let cnt = 0;
        for (const a of adjList) {
          if (activeSunRatio[a.eid] < 0) continue;
          sunSum += activeSunRatio[a.eid];
          plSum += this.edges[a.eid].pleasantness;
          cnt++;
        }
        if (cnt === 0) continue;
        const avgSun = sunSum / cnt;
        const prefSun = effectivePreference === 'shade' ? 1 - avgSun : avgSun;
        const avgPl = plSum / cnt;
        const q = (hasDirectSun ? prefSun * (0.5 + 0.5 * sunPriority) * sunScale : 0) + avgPl * 0.65 + (n.isTwoCore ? 0.15 : 0);
        const angle = Math.atan2(n.y - startNode.y, n.x - startNode.x);
        const sec = Math.floor(((angle + Math.PI) / (2 * Math.PI)) * 8) % 8;
        const existing = sectors[sec];
        if (!existing || q > (existing.q ?? -1)) {
          sectors[sec] = { nodeIdx: i, name: null, kind: 'junction', rawSunRatio: avgSun, dist, angle, score: q, q };
        }
      }
      for (const s of sectors) {
        if (s && !seenAnchorNode.has(s.nodeIdx)) {
          seenAnchorNode.add(s.nodeIdx);
          sectorAnchors.push(s);
        }
      }

      const anchors: CandidateAnchor[] = [...parkAnchors, ...stopAnchors, ...spotAnchors, ...sectorAnchors];

      const rawCandidates: { edgeSeq: number[]; nodeSeq: number[]; isOutAndBack?: boolean }[] = [];
      let lastLoopYield = performance.now();

      // 0. Closed circular edges (e.g., single-gate circular park path) attached directly to start
      for (const a of this.adj[startIdx]) {
        const edge = this.edges[a.eid];
        if (edge.u === edge.v && activeSunRatio[a.eid] >= 0) {
          rawCandidates.push({ edgeSeq: [a.eid], nodeSeq: [startIdx, startIdx] });
        }
      }

      // 1. Triangle loops across balanced anchors
      const pairAttempts: { A: CandidateAnchor; B: CandidateAnchor; priority: number }[] = [];
      for (let i = 0; i < anchors.length; i++) {
        for (let j = i + 1; j < anchors.length; j++) {
          const A = anchors[i];
          const B = anchors[j];
          let dAng = Math.abs(A.angle - B.angle);
          if (dAng > Math.PI) dAng = 2 * Math.PI - dAng;
          if (dAng < 0.5 || dAng > 2.15) continue;
          const abDist = Math.hypot(
            this.nodes[A.nodeIdx].x - this.nodes[B.nodeIdx].x,
            this.nodes[A.nodeIdx].y - this.nodes[B.nodeIdx].y
          );
          const triPerim = A.dist + abDist + B.dist;
          if (triPerim < targetDist * 0.44 || triPerim > targetDist * 1.04) continue;
          pairAttempts.push({
            A,
            B,
            priority: A.score + B.score - Math.abs(triPerim * 1.25 - targetDist) / targetDist,
          });
        }
      }
      pairAttempts.sort((x, y) => y.priority - x.priority);

      for (const { A, B } of pairAttempts.slice(0, 22)) {
        if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
          await yieldToEventLoop(signal);
          lastLoopYield = performance.now();
        }
        const loop = this.buildTriangleLoop(startIdx, A.nodeIdx, B.nodeIdx, edgeCost);
        if (loop) rawCandidates.push(loop);
      }

      // 2. Oval loops guaranteeing stops, parks, and diverse compass directions
      const ovalPool = [...parkAnchors.slice(0, 4), ...stopAnchors.slice(0, 4), ...spotAnchors.slice(0, 3), ...sectorAnchors.slice(0, 5)];
      for (const A of ovalPool) {
        if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
          await yieldToEventLoop(signal);
          lastLoopYield = performance.now();
        }
        if (A.dist * 2.5 < targetDist * 0.52 || A.dist * 1.9 > targetDist * 1.48) continue;
        const loop = this.buildOvalLoop(startIdx, A.nodeIdx, edgeCost);
        if (loop) rawCandidates.push(loop);
      }

      // 3. Deep park interior loops ("raquette profonde"): walk to park -> large loop INSIDE park -> walk back
      // Diversify angular sectors so small squares in one direction don't crowd out major parks
      const parkInteriorCost = new Float64Array(this.edges.length);
      for (let i = 0; i < this.edges.length; i++) {
        const e = this.edges[i];
        const sr = activeSunRatio[i];
        if (sr < 0) {
          parkInteriorCost[i] = 1e10;
          continue;
        }
        parkInteriorCost[i] =
          natureEdgeCost[i] * (e.isParkEdge || e.isForestEdge ? 0.28 : 3.2);
      }

      const lollipopParks: EvaluatedSpot[] = [];
      const seenLollipopSector = new Set<number>();
      for (const park of nearbyParks) {
        if (lollipopParks.length >= 7) break;
        const sec = Math.floor(((park.angle + Math.PI) / (2 * Math.PI)) * 6) % 6;
        if (lollipopParks.length < 4 || !seenLollipopSector.has(sec) || park.radius >= 180) {
          lollipopParks.push(park);
          seenLollipopSector.add(sec);
        }
      }
      for (const park of lollipopParks) {
        if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
          await yieldToEventLoop(signal);
          lastLoopYield = performance.now();
        }
        if (park.radius >= 90 && park.poly) {
          const cluster = this.findParkInteriorCluster(park, startNode.x, startNode.y, startNode.comp, maxAnchorDist);
          if (cluster.length >= 2) {
            const deepLoop = this.buildDeepParkLoop(
              startIdx,
              cluster,
              targetDist,
              natureEdgeCost,
              parkInteriorCost,
              edgeCost
            );
            if (deepLoop) rawCandidates.push(deepLoop);
          }
        }
        const pNodes = park.interiorNodes.filter((nIdx) => nIdx !== startIdx && this.nodes[nIdx].comp === startNode.comp);
        if (pNodes.length >= 2) {
          const loop = this.buildParkLollipopLoop(startIdx, pNodes[0], pNodes[1], natureEdgeCost, edgeCost);
          if (loop) rawCandidates.push(loop);
        } else if (pNodes.length === 1) {
          const loop = this.buildOvalLoop(startIdx, pNodes[0], natureEdgeCost, 6);
          if (loop) rawCandidates.push(loop);
        }
      }

      // 3b. On long walks (>= 45 min), pair neighboring major parks & forests (e.g. hilltop park + forest)
      if (durationMin >= 45 && nearbyParks.length >= 2) {
        const majorParks = nearbyParks.filter((p) => p.isNamed && p.radius >= 100).slice(0, 5);
        for (let i = 0; i < majorParks.length; i++) {
          for (let j = i + 1; j < majorParks.length; j++) {
            const pA = majorParks[i];
            const pB = majorParks[j];
            const aIdx = pA.interiorNodes[0];
            const bIdx = pB.interiorNodes[0];
            if (aIdx === startIdx || bIdx === startIdx || aIdx === bIdx) continue;
            const nA = this.nodes[aIdx];
            const nB = this.nodes[bIdx];
            const dAB = Math.hypot(nA.x - nB.x, nA.y - nB.y);
            if (dAB < 160 || dAB > targetDist * 0.45) continue;
            if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
              await yieldToEventLoop(signal);
              lastLoopYield = performance.now();
            }
            const loop = this.buildTriangleLoop(startIdx, aIdx, bIdx, natureEdgeCost);
            if (loop) rawCandidates.push(loop);
          }
        }
      }

      // 4. Open-urban Sun champion (or Shade champion) pass when direct sun is available
      if (hasDirectSun) {
        const isShadePref = effectivePreference === 'shade';
        const sunBoostCost = new Float64Array(this.edges.length);
        for (let i = 0; i < this.edges.length; i++) {
          const sr = activeSunRatio[i];
          if (sr < 0) {
            sunBoostCost[i] = 1e10;
            continue;
          }
          sunBoostCost[i] = this.computeEdgeBaseCost(this.edges[i], sr, {
            hasDirectSun,
            effectivePreference,
            sunWeight: Math.max(isShadePref ? 3.0 : 3.2, sunWeight * (isShadePref ? 1.65 : 1.85)),
            calmWeight: calmWeight * (isShadePref ? 0.78 : 0.72),
            busyMult: isShadePref ? 2.3 : 2.4,
            isRain,
            isColdWindy,
            windDirDeg: weather.windDirDeg,
            waterfrontBonus: isShadePref ? (sr > 0.55 ? 1.22 : 0.78) : isColdWindy ? 1.35 : 0.68,
            plazaBonus: isShadePref ? 1.25 : 0.65,
            greenBonus: isShadePref ? 0.45 : 1.05,
            forestMult: isShadePref ? undefined : 1.28,
          });
        }
        const sunAnchorPool = isShadePref
          ? anchors
          : anchors.filter((a) => a.kind !== 'forest');
        const sunSorted = [...(sunAnchorPool.length > 0 ? sunAnchorPool : anchors)].sort((a, b) => {
          const pa = isShadePref ? 1 - a.rawSunRatio : a.rawSunRatio;
          const pb = isShadePref ? 1 - b.rawSunRatio : b.rawSunRatio;
          return pb - pa;
        });
        let sunAttempts = 0;
        for (const A of sunSorted) {
          if (sunAttempts >= 4) break;
          if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
            await yieldToEventLoop(signal);
            lastLoopYield = performance.now();
          }
          if (A.dist * 2.5 < targetDist * 0.55 || A.dist * 1.9 > targetDist * 1.45) continue;
          const loop = this.buildOvalLoop(startIdx, A.nodeIdx, sunBoostCost);
          if (loop) {
            rawCandidates.push(loop);
            sunAttempts++;
          }
        }
      }

      // 5. Dedicated geometric waterfront pass (works on unnamed shorelines too!)
      if (!isRain && !isColdWindy && weather.wind < 25) {
        const wfNodes: { idx: number; dist: number; angle: number }[] = [];
        const seenWfNode = new Set<number>();
        for (let i = 0; i < this.edges.length; i++) {
          const e = this.edges[i];
          if (!e.isWaterfront || activeSunRatio[i] < 0) continue;
          for (const nIdx of [e.u, e.v]) {
            if (seenWfNode.has(nIdx) || nIdx === startIdx || this.nodes[nIdx].comp !== startNode.comp) continue;
            seenWfNode.add(nIdx);
            const n = this.nodes[nIdx];
            const dist = Math.hypot(n.x - startNode.x, n.y - startNode.y);
            if (dist >= minScenicDist && dist <= maxAnchorDist) {
              wfNodes.push({ idx: nIdx, dist, angle: Math.atan2(n.y - startNode.y, n.x - startNode.x) });
            }
          }
        }
        if (wfNodes.length >= 2) {
          const waterfrontCost = new Float64Array(this.edges.length);
          for (let i = 0; i < this.edges.length; i++) {
            const sr = activeSunRatio[i];
            if (sr < 0) {
              waterfrontCost[i] = 1e10;
              continue;
            }
            waterfrontCost[i] = this.computeEdgeBaseCost(this.edges[i], sr, {
              hasDirectSun,
              effectivePreference,
              sunWeight: sunWeight * 0.65,
              calmWeight,
              busyMult: 2.5,
              isRain,
              isColdWindy,
              windDirDeg: weather.windDirDeg,
              waterfrontBonus: 0.35,
              plazaBonus: 0.8,
              greenBonus: 0.72,
            });
          }
          const pickedWf: typeof wfNodes = [];
          wfNodes.sort((a, b) => Math.abs(a.dist - targetDist * 0.28) - Math.abs(b.dist - targetDist * 0.28));
          for (const w of wfNodes) {
            if (pickedWf.length >= 3) break;
            if (pickedWf.some((p) => Math.hypot(this.nodes[p.idx].x - this.nodes[w.idx].x, this.nodes[p.idx].y - this.nodes[w.idx].y) < 160)) continue;
            pickedWf.push(w);
          }
          for (const w of pickedWf) {
            if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
              await yieldToEventLoop(signal);
              lastLoopYield = performance.now();
            }
            const loop = this.buildOvalLoop(startIdx, w.idx, waterfrontCost, 6);
            if (loop) rawCandidates.push(loop);
          }
          if (pickedWf.length >= 2) {
            const tri = this.buildTriangleLoop(startIdx, pickedWf[0].idx, pickedWf[1].idx, waterfrontCost);
            if (tri) rawCandidates.push(tri);
          }
        }
      }

      // 6. Wind-sheltered pass when windy (>= 20 km/h, or >= 28 km/h in hot shade mode)
      const windThreshold = effectivePreference === 'shade' ? 28 : 20;
      if (weather.wind >= windThreshold) {
        const windShelterCost = new Float64Array(this.edges.length);
        for (let i = 0; i < this.edges.length; i++) {
          const sr = activeSunRatio[i];
          if (sr < 0) {
            windShelterCost[i] = 1e10;
            continue;
          }
          windShelterCost[i] = this.computeEdgeBaseCost(this.edges[i], sr, {
            hasDirectSun,
            effectivePreference,
            sunWeight: sunWeight * 0.75,
            calmWeight,
            busyMult: 2.5,
            isRain,
            isColdWindy,
            windDirDeg: weather.windDirDeg,
            waterfrontBonus: 1.4,
            plazaBonus: 1.15,
            windShelterMode: true,
          });
        }
        const shelteredAnchors = [...anchors]
          .filter((a) => a.kind !== 'quai')
          .slice(0, 4);
        for (const A of shelteredAnchors) {
          if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
            await yieldToEventLoop(signal);
            lastLoopYield = performance.now();
          }
          const loop = this.buildOvalLoop(startIdx, A.nodeIdx, windShelterCost);
          if (loop) rawCandidates.push(loop);
        }
      }

      // 7. Flat / low-relief pass ONLY when local terrain is genuinely hilly
      if (this.shadowEngine.hasRelief && this.shadowEngine.elevation) {
        let localEdgeCount = 0;
        let steepEdgeCount = 0;
        for (let i = 0; i < this.edges.length; i++) {
          if (activeSunRatio[i] < 0) continue;
          localEdgeCount++;
          if (this.edges[i].maxGrade >= 0.045) steepEdgeCount++;
        }
        if (localEdgeCount > 0 && steepEdgeCount / localEdgeCount >= 0.06) {
          const elev = this.shadowEngine.elevation;
          const startZ = elev.sampleXY(startNode.x, startNode.y);
          const flatEdgeCost = new Float64Array(this.edges.length);
          for (let i = 0; i < this.edges.length; i++) {
            const sr = activeSunRatio[i];
            if (sr < 0) {
              flatEdgeCost[i] = 1e10;
              continue;
            }
            flatEdgeCost[i] = this.computeEdgeBaseCost(this.edges[i], sr, {
              hasDirectSun,
              effectivePreference,
              sunWeight: sunWeight * 0.7,
              calmWeight,
              busyMult: 2.3,
              isRain,
              isColdWindy,
              windDirDeg: weather.windDirDeg,
              waterfrontBonus: 0.65,
              plazaBonus: 0.8,
              flatMode: true,
            });
          }
          const flatAnchors = [...anchors]
            .map((a) => {
              const n = this.nodes[a.nodeIdx];
              return { a, dz: Math.abs(elev.sampleXY(n.x, n.y) - startZ) };
            })
            .filter((x) => x.dz <= 8)
            .sort((x, y) => x.dz - y.dz || y.a.score - x.a.score)
            .slice(0, 4);
          for (const { a } of flatAnchors) {
            if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
              await yieldToEventLoop(signal);
              lastLoopYield = performance.now();
            }
            const loop = this.buildOvalLoop(startIdx, a.nodeIdx, flatEdgeCost);
            if (loop) rawCandidates.push(loop);
          }
        }
      }

      // Helper to evaluate a batch of candidates with given filter constraints
      const evalBatch = async (
        batch: { edgeSeq: number[]; nodeSeq: number[]; isOutAndBack?: boolean }[],
        opts: LoopFilterOpts
      ): Promise<ScoredLoop[]> => {
        const out: ScoredLoop[] = [];
        for (const cand of batch) {
          if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
            await yieldToEventLoop(signal);
            lastLoopYield = performance.now();
          }
          const ev = this.evaluateCandidateLoop(
            cand,
            startIdx,
            targetDist,
            opts,
            sunMap,
            evaluatedSpots,
            evaluatedStops,
            sunPriority,
            activeStopType,
            weather,
            hasDirectSun,
            effectivePreference
          );
          if (ev) out.push(ev);
        }
        return out;
      };

      const tolerance = LENGTH_TOLERANCE_MIN / durationMin;
      const tier1Opts: LoopFilterOpts = {
        lengthWindow: [Math.min(LENGTH_WINDOW[0], 1 - tolerance), Math.max(LENGTH_WINDOW[1], 1 + tolerance)],
        maxOverlap: 0.14,
        maxGreenOverlap: 0.35,
        minCompactness: 0.1,
      };
      const tier2Opts: LoopFilterOpts = {
        lengthWindow: LOOSE_LENGTH_WINDOW,
        maxOverlap: 0.48,
        maxGreenOverlap: 0.52,
        minCompactness: 0.03,
      };

      // Tier 1 evaluation
      let scoredLoops = await evalBatch(rawCandidates, tier1Opts);

      // Tier 2 fallback: widen length/overlap & probe 8 compass rays at multiple radii if < 3 distinct loops
      const countDistinct = (list: ScoredLoop[], thresh = 0.55) => {
        const picked: ScoredLoop[] = [];
        for (const item of list) {
          if (!picked.some((p) => computeEdgeJaccard(item.edgeSet, p.edgeSet, this.edges) > thresh)) {
            picked.push(item);
          }
        }
        return picked.length;
      };

      if (countDistinct(scoredLoops, 0.52) < 3) {
        const extraCandidates: { edgeSeq: number[]; nodeSeq: number[] }[] = [];
        const probeRadii = [0.18, 0.3, 0.45];
        for (const rFrac of probeRadii) {
          const rDist = targetDist * rFrac;
          for (let sec = 0; sec < 8; sec++) {
            const ang = (sec * Math.PI) / 4;
            const px = startNode.x + Math.cos(ang) * rDist;
            const py = startNode.y + Math.sin(ang) * rDist;
            const nIdx = this.findNearestNode(px, py, Math.max(120, rDist * 0.45), false, startNode.comp);
            if (nIdx === -1 || nIdx === startIdx) continue;
            const loop = this.buildOvalLoop(startIdx, nIdx, edgeCost, 4);
            if (loop) extraCandidates.push(loop);
          }
        }
        rawCandidates.push(...extraCandidates);
        const relaxedAll = await evalBatch(rawCandidates, tier2Opts);
        // Merge, avoiding exact edgeSeq duplicates
        const existingKeys = new Set(scoredLoops.map((l) => l.edgeSeq.join(',')));
        for (const l of relaxedAll) {
          const k = l.edgeSeq.join(',');
          if (!existingKeys.has(k)) {
            existingKeys.add(k);
            scoredLoops.push(l);
          }
        }
      }

      // Tier 3 ultimate fallback (coastal/rural/cul-de-sac): clean out-and-back walks so we never show 0 or 1 route
      if (countDistinct(scoredLoops, 0.65) < 3) {
        const oabTargetHalf = targetDist * 0.5;
        const oabCandidates: { edgeSeq: number[]; nodeSeq: number[]; isOutAndBack: boolean }[] = [];
        const seenDest = new Set<number>();

        // Prefer scenic destinations first, then farthest reachable nodes on 8 compass sectors
        const oabTargets: number[] = [];
        for (const a of [...parkAnchors, ...stopAnchors, ...spotAnchors, ...sectorAnchors]) {
          if (a.nodeIdx !== startIdx && !seenDest.has(a.nodeIdx)) {
            seenDest.add(a.nodeIdx);
            oabTargets.push(a.nodeIdx);
          }
        }
        for (let sec = 0; sec < 8; sec++) {
          const ang = (sec * Math.PI) / 4;
          const nIdx = this.findNearestNode(
            startNode.x + Math.cos(ang) * oabTargetHalf,
            startNode.y + Math.sin(ang) * oabTargetHalf,
            Math.max(200, oabTargetHalf * 0.6),
            false,
            startNode.comp
          );
          if (nIdx !== -1 && nIdx !== startIdx && !seenDest.has(nIdx)) {
            seenDest.add(nIdx);
            oabTargets.push(nIdx);
          }
        }

        for (const dst of oabTargets.slice(0, 10)) {
          const leg = this.dijkstra(startIdx, dst, edgeCost, null, null);
          if (!leg || leg.edgeSeq.length === 0) continue;
          const revEdges = [...leg.edgeSeq].reverse();
          const revNodes = [...leg.nodeSeq].reverse().slice(1);
          oabCandidates.push({
            edgeSeq: [...leg.edgeSeq, ...revEdges],
            nodeSeq: [...leg.nodeSeq, ...revNodes],
            isOutAndBack: true,
          });
        }

        const oabOpts: LoopFilterOpts = {
          lengthWindow: [0.3, 2.5],
          maxOverlap: 1.01,
          maxGreenOverlap: 1.01,
          minCompactness: 0,
        };
        const oabScored = await evalBatch(oabCandidates, oabOpts);
        scoredLoops.push(...oabScored);
      }

      scoredLoops.sort((a, b) => b.totalScore - a.totalScore);

      let rankedLoops = scoredLoops;
      if (hasDirectSun && scoredLoops.length > 0) {
        const reEvalPool: ScoredLoop[] = [];
        const addToPool = (cand: ScoredLoop | undefined) => {
          if (cand && !reEvalPool.includes(cand)) reEvalPool.push(cand);
        };
        for (const c of scoredLoops.slice(0, 10)) addToPool(c);
        const greenTop = scoredLoops
          .filter((c) => c.greenRatio >= 0.16)
          .sort((a, b) => b.greenRatio - a.greenRatio || b.totalScore - a.totalScore);
        for (const c of greenTop.slice(0, 3)) addToPool(c);
        const sunTop = [...scoredLoops].sort((a, b) => {
          const pa = effectivePreference === 'shade' ? 1 - a.avgSun : a.avgSun;
          const pb = effectivePreference === 'shade' ? 1 - b.avgSun : b.avgSun;
          return pb - pa || b.totalScore - a.totalScore;
        });
        for (const c of sunTop.slice(0, 3)) addToPool(c);
        if (effectivePreference === 'sun') {
          const urbanSunTop = scoredLoops
            .filter((c) => c.greenRatio <= 0.28)
            .sort((a, b) => b.avgSun - a.avgSun || b.totalScore - a.totalScore);
          for (const c of urbanSunTop.slice(0, 2)) addToPool(c);
        }
        if (!isRain && !isColdWindy && weather.wind < 25) {
          const waterTop = scoredLoops
            .filter((c) => c.waterfrontRatio >= 0.15)
            .sort((a, b) => b.waterfrontRatio - a.waterfrontRatio || b.totalScore - a.totalScore);
          for (const c of waterTop.slice(0, 2)) addToPool(c);
        }
        if (this.shadowEngine.hasRelief) {
          const flatTop = [...scoredLoops].sort(
            (a, b) => a.elevationGainM - b.elevationGainM || b.totalScore - a.totalScore
          );
          for (const c of flatTop.slice(0, 2)) addToPool(c);
        }
        if (weather.wind >= windThreshold) {
          const windTop = [...scoredLoops].sort(
            (a, b) => a.windExposureRatio - b.windExposureRatio || b.totalScore - a.totalScore
          );
          for (const c of windTop.slice(0, 2)) addToPool(c);
        }
        if (activeStopType) {
          const stopTop = scoredLoops.filter((c) => c.stop !== null).slice(0, 2);
          for (const c of stopTop) addToPool(c);
        }

        const poolToReEval = reEvalPool.slice(0, 26);
        const topReEval = await this.rescoreWithTemporalSun(
          poolToReEval,
          startDate,
          month1to12,
          hasDirectSun,
          weather,
          effectivePreference,
          sunPriority,
          true,
          activeStopType,
          0,
          signal
        );
        const reEvalSet = new Set(poolToReEval);
        const rest = scoredLoops.filter((c) => !reEvalSet.has(c));
        rankedLoops = [...topReEval, ...rest].sort((a, b) => b.totalScore - a.totalScore);
      }

      const selected = selectRoutesByArchetype(rankedLoops, this.edges, {
        mode: 'loop',
        hasDirectSun,
        effectivePreference,
        weather,
        isRain,
        isColdWindy,
        hasRelief: this.shadowEngine.hasRelief,
        hasActiveStop: activeStopType !== null,
      });

      const badges = resolveRouteBadges(selected, {
        mode: 'loop',
        hasDirectSun,
        effectivePreference,
        weather,
        isRain,
        isColdWindy,
      });

      const { dateStr, hour } = getDateHourInTimeZone(startDate, timeZone);
      const fallbackTitles = contextualWalkTitles({
        dateStr,
        hour,
        isDay: sun.isDay,
        hasDirectSun,
        skyCondition: weather.skyCondition,
        preference: effectivePreference,
      });
      const usedTitles = new Set<string>();
      const formattedLoops = selected.map((l, idx) => {
        const formatted = this.formatLoopForClient(
          l,
          idx,
          startNode,
          usedTitles,
          fallbackTitles,
          weather,
          hasDirectSun,
          effectivePreference,
          badges[idx]
        );
        usedTitles.add(formatted.title);
        return formatted;
      });

      return {
        elapsedMs: Math.round(performance.now() - t0),
        start: { lon: startNode.lon, lat: startNode.lat },
        targetDist: Math.round(targetDist),
        evaluatedCount: rawCandidates.length,
        validCount: scoredLoops.length,
        effectivePreference,
        loops: formattedLoops,
      };
    }, params.signal);
  }

  /** Metric corridor penalty (~45 m radius, softened inside parks to encourage park loops). */
  private markCorridorPenalty(
    nodeSeq: number[],
    startIdx: number,
    keepCleanNodes: Set<number>,
    radiusM = 45
  ): Float32Array {
    const penalty = new Float32Array(this.nodes.length);
    penalty.fill(1);
    const startN = this.nodes[startIdx];
    const cellR = Math.ceil(radiusM / NODE_GRID_CELL);
    const r2 = radiusM * radiusM;

    for (let i = 0; i < nodeSeq.length; i += 2) {
      const nid = nodeSeq[i];
      if (keepCleanNodes.has(nid)) continue;
      const p = this.nodes[nid];
      if (Math.hypot(p.x - startN.x, p.y - startN.y) < 55) continue;

      const cx0 = Math.floor(p.x / NODE_GRID_CELL);
      const cy0 = Math.floor(p.y / NODE_GRID_CELL);
      for (let dx = -cellR; dx <= cellR; dx++) {
        for (let dy = -cellR; dy <= cellR; dy++) {
          const bucket = this.nodeGrid.get((cx0 + dx + 10000) * 20000 + (cy0 + dy + 10000));
          if (!bucket) continue;
          for (let j = 0; j < bucket.length; j++) {
            const idx = bucket[j];
            if (keepCleanNodes.has(idx)) continue;
            const q = this.nodes[idx];
            const d2 = (q.x - p.x) * (q.x - p.x) + (q.y - p.y) * (q.y - p.y);
            if (d2 > r2) continue;
            const mult = q.isParkNode ? 1.25 : d2 < 25 ? 2.8 : 1.9;
            if (mult > penalty[idx]) penalty[idx] = mult;
          }
        }
      }
    }
    return penalty;
  }

  private buildTriangleLoop(startIdx: number, aIdx: number, bIdx: number, edgeCost: Float64Array) {
    const leg1 = this.dijkstra(startIdx, aIdx, edgeCost, null, null);
    if (!leg1) return null;

    const used = new Set(leg1.edgeSeq);
    const pen1 = this.markCorridorPenalty(leg1.nodeSeq, startIdx, new Set([startIdx, aIdx, bIdx]));
    const leg2 = this.dijkstra(aIdx, bIdx, edgeCost, used, pen1);
    if (!leg2) return null;

    for (const eid of leg2.edgeSeq) used.add(eid);
    const pen2 = this.markCorridorPenalty([...leg1.nodeSeq, ...leg2.nodeSeq], startIdx, new Set([startIdx, bIdx]));
    const leg3 = this.dijkstra(bIdx, startIdx, edgeCost, used, pen2);
    if (!leg3) return null;

    return this.cleanSpurs(
      [...leg1.edgeSeq, ...leg2.edgeSeq, ...leg3.edgeSeq],
      [...leg1.nodeSeq, ...leg2.nodeSeq.slice(1), ...leg3.nodeSeq.slice(1)]
    );
  }

  private buildOvalLoop(startIdx: number, aIdx: number, edgeCost: Float64Array, reuseMult = 18) {
    const leg1 = this.dijkstra(startIdx, aIdx, edgeCost, null, null);
    if (!leg1) return null;

    const used = new Set(leg1.edgeSeq);
    const pen1 = this.markCorridorPenalty(leg1.nodeSeq, startIdx, new Set([startIdx, aIdx]));
    const leg2 = this.dijkstra(aIdx, startIdx, edgeCost, used, pen1, Infinity, reuseMult);
    if (!leg2) return null;

    return this.cleanSpurs(
      [...leg1.edgeSeq, ...leg2.edgeSeq],
      [...leg1.nodeSeq, ...leg2.nodeSeq.slice(1)]
    );
  }

  /** Collects up to 24 reachable interior park nodes ordered from closest entry gate outward. */
  private findParkInteriorCluster(
    sp: RawSpot,
    startX: number,
    startY: number,
    requiredComp: number,
    maxDist: number
  ): number[] {
    const minX = (sp.polyBbox ? sp.polyBbox[0] : sp.xy[0] - sp.radius) - 5;
    const maxX = (sp.polyBbox ? sp.polyBbox[2] : sp.xy[0] + sp.radius) + 5;
    const minY = (sp.polyBbox ? sp.polyBbox[1] : sp.xy[1] - sp.radius) - 5;
    const maxY = (sp.polyBbox ? sp.polyBbox[3] : sp.xy[1] + sp.radius) + 5;
    const sMinX = Math.max(minX, startX - maxDist);
    const sMaxX = Math.min(maxX, startX + maxDist);
    const sMinY = Math.max(minY, startY - maxDist);
    const sMaxY = Math.min(maxY, startY + maxDist);
    const cx0 = Math.floor(sMinX / NODE_GRID_CELL);
    const cx1 = Math.floor(sMaxX / NODE_GRID_CELL);
    const cy0 = Math.floor(sMinY / NODE_GRID_CELL);
    const cy1 = Math.floor(sMaxY / NODE_GRID_CELL);

    const hits: { idx: number; dist: number; twoCore: boolean }[] = [];
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const bucket = this.nodeGrid.get((cx + 10000) * 20000 + (cy + 10000));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const idx = bucket[i];
          const n = this.nodes[idx];
          if (n.comp !== requiredComp || !n.isParkNode) continue;
          const d = Math.hypot(n.x - startX, n.y - startY);
          if (d > maxDist) continue;
          if (!pointInSpot(n.x, n.y, sp)) continue;
          hits.push({ idx, dist: d, twoCore: n.isTwoCore });
        }
      }
    }
    if (hits.length === 0) return [];
    hits.sort((a, b) => (a.twoCore === b.twoCore ? a.dist - b.dist : a.twoCore ? -1 : 1));
    const stride = hits.length > 24 ? Math.ceil(hits.length / 24) : 1;
    const out: number[] = [hits[0].idx];
    for (let i = stride; i < hits.length && out.length < 24; i += stride) {
      if (hits[i].idx !== hits[0].idx) out.push(hits[i].idx);
    }
    return out;
  }

  /**
   * Builds a deep interior loop inside a large park: approach entry gate -> spend most remaining
   * budget looping broadly inside the park -> return to start.
   */
  private buildDeepParkLoop(
    startIdx: number,
    cluster: number[],
    targetDist: number,
    approachCost: Float64Array,
    parkInteriorCost: Float64Array,
    returnCost: Float64Array
  ) {
    const startN = this.nodes[startIdx];
    const entryIdx = cluster.find((idx) => idx !== startIdx);
    if (entryIdx === undefined) return null;
    const entryN = this.nodes[entryIdx];
    const entryDist = Math.hypot(entryN.x - startN.x, entryN.y - startN.y);
    const remainingBudget = targetDist - 2 * entryDist;
    if (remainingBudget < 280) return null;

    const targetDeepDist = Math.max(150, Math.min(remainingBudget * 0.48, remainingBudget * 0.34));
    let deepIdx = -1;
    let bestDeepErr = Infinity;
    for (const idx of cluster) {
      if (idx === entryIdx || idx === startIdx) continue;
      const n = this.nodes[idx];
      const d = Math.hypot(n.x - entryN.x, n.y - entryN.y);
      if (d < 130) continue;
      const err = Math.abs(d - targetDeepDist);
      if (err < bestDeepErr) {
        bestDeepErr = err;
        deepIdx = idx;
      }
    }
    if (deepIdx === -1) return null;
    const deepN = this.nodes[deepIdx];
    const ax = deepN.x - entryN.x;
    const ay = deepN.y - entryN.y;
    const axisLen = Math.hypot(ax, ay) || 1;

    let sideIdx = -1;
    let bestPerp = 65;
    for (const idx of cluster) {
      if (idx === entryIdx || idx === deepIdx || idx === startIdx) continue;
      const n = this.nodes[idx];
      const perp = Math.abs((n.x - entryN.x) * -ay + (n.y - entryN.y) * ax) / axisLen;
      if (perp > bestPerp) {
        bestPerp = perp;
        sideIdx = idx;
      }
    }

    const legApproach = this.dijkstra(startIdx, entryIdx, approachCost, null, null);
    if (!legApproach) return null;

    const used = new Set(legApproach.edgeSeq);
    if (sideIdx !== -1) {
      const legIn1 = this.dijkstra(entryIdx, deepIdx, parkInteriorCost, used, null, Infinity, 6);
      if (!legIn1) return null;
      for (const eid of legIn1.edgeSeq) used.add(eid);
      const legIn2 = this.dijkstra(deepIdx, sideIdx, parkInteriorCost, used, null, Infinity, 6);
      if (!legIn2) return null;
      for (const eid of legIn2.edgeSeq) used.add(eid);
      const penIn = this.markCorridorPenalty([...legIn1.nodeSeq, ...legIn2.nodeSeq], startIdx, new Set([startIdx, sideIdx]), 25);
      const legBack = this.dijkstra(sideIdx, startIdx, returnCost, used, penIn, Infinity, 4.5);
      if (!legBack) return null;
      return this.cleanSpurs(
        [...legApproach.edgeSeq, ...legIn1.edgeSeq, ...legIn2.edgeSeq, ...legBack.edgeSeq],
        [...legApproach.nodeSeq, ...legIn1.nodeSeq.slice(1), ...legIn2.nodeSeq.slice(1), ...legBack.nodeSeq.slice(1)],
        4,
        true
      );
    }

    const legIn = this.dijkstra(entryIdx, deepIdx, parkInteriorCost, used, null, Infinity, 6);
    if (!legIn) return null;
    for (const eid of legIn.edgeSeq) used.add(eid);
    const penIn = this.markCorridorPenalty(legIn.nodeSeq, startIdx, new Set([startIdx, deepIdx]), 25);
    const legBack = this.dijkstra(deepIdx, startIdx, returnCost, used, penIn, Infinity, 4.5);
    if (!legBack) return null;
    return this.cleanSpurs(
      [...legApproach.edgeSeq, ...legIn.edgeSeq, ...legBack.edgeSeq],
      [...legApproach.nodeSeq, ...legIn.nodeSeq.slice(1), ...legBack.nodeSeq.slice(1)],
      4,
      true
    );
  }

  /**
   * Builds a park lollipop ("raquette") loop: approach park interior -> loop across park -> return.
   * Allows a controlled stem reuse so nearby parks get an interior walk even on short durations.
   */
  private buildParkLollipopLoop(
    startIdx: number,
    p1Idx: number,
    p2Idx: number,
    natureCost: Float64Array,
    streetCost: Float64Array
  ) {
    const leg1 = this.dijkstra(startIdx, p1Idx, natureCost, null, null);
    if (!leg1) return null;

    const used1 = new Set(leg1.edgeSeq);
    const legPark = this.dijkstra(p1Idx, p2Idx, natureCost, used1, null, Infinity, 6);
    if (!legPark) return null;

    const usedAll = new Set([...leg1.edgeSeq, ...legPark.edgeSeq]);
    const penPark = this.markCorridorPenalty(legPark.nodeSeq, startIdx, new Set([startIdx, p2Idx]), 28);
    // Return allows modest reuse of approach stem (x4.5) when only one gate exists
    const legBack = this.dijkstra(p2Idx, startIdx, streetCost, usedAll, penPark, Infinity, 4.5);
    if (!legBack) return null;

    return this.cleanSpurs(
      [...leg1.edgeSeq, ...legPark.edgeSeq, ...legBack.edgeSeq],
      [...leg1.nodeSeq, ...legPark.nodeSeq.slice(1), ...legBack.nodeSeq.slice(1)],
      4,
      true
    );
  }

  private cleanSpurs(
    edges: number[],
    nodes: number[],
    minEdges = 4,
    preserveInteriorReversal = false
  ): { edgeSeq: number[]; nodeSeq: number[] } | null {
    const e = [...edges];
    const n = [...nodes];
    if (!preserveInteriorReversal) {
      let changed = true;
      while (changed && e.length >= 2) {
        changed = false;
        for (let i = 0; i < e.length - 1; i++) {
          if (e[i] === e[i + 1]) {
            e.splice(i, 2);
            n.splice(i + 1, 2);
            changed = true;
            break;
          }
        }
      }
      // Trim wrap-around spur at start/end
      while (e.length >= 2 && e[0] === e[e.length - 1]) {
        e.shift();
        e.pop();
        n.shift();
        n.pop();
      }
    }
    return e.length < minEdges ? null : { edgeSeq: e, nodeSeq: n };
  }

  private evaluateCandidateLoop(
    cand: { edgeSeq: number[]; nodeSeq: number[]; isOutAndBack?: boolean },
    startIdx: number,
    targetDist: number,
    filterOpts: LoopFilterOpts,
    sunMap: EdgeSunMap,
    evaluatedSpots: EvaluatedSpot[],
    evaluatedStops: EvaluatedStop[],
    sunPriority: number,
    activeStopType: Exclude<StopCategory, 'none'> | null,
    weather: SolarWeatherState,
    hasDirectSun: boolean,
    effectivePreference: 'sun' | 'shade'
  ): ScoredLoop | null {
    const isRain = weather.skyCondition === 'rain';
    const isColdWindy = weather.wind >= 22 && weather.feelsLike < 14;
    const sunshineFactor = hasDirectSun ? weather.sunshineFactor : 0;
    const sunScale = hasDirectSun
      ? weather.feelsLike <= 12 && effectivePreference === 'sun'
        ? Math.max(0.78, 0.35 + 0.65 * sunshineFactor)
        : 0.35 + 0.65 * sunshineFactor
      : 0;
    const tw = getTempWeights(weather.feelsLike, effectivePreference, hasDirectSun);
    const activeSunRatio = effectivePreference === 'shade' ? sunMap.shadeSunRatio : sunMap.sunRatio;
    const activeBits = effectivePreference === 'shade' ? sunMap.edgeShadeBits : sunMap.edgeSampleBits;

    const { edgeSeq, nodeSeq, isOutAndBack = false } = cand;
    let totalLen = 0;
    let sunLen = 0;
    let nonGreenSunLen = 0;
    let greenLen = 0;
    let forestLen = 0;
    let waterfrontLen = 0;
    let pleasantLen = 0;
    let busyLen = 0;
    let windExpLen = 0;
    let repeatedLen = 0;
    const edgeCounts = new Map<number, number>();
    const startN = this.nodes[startIdx];

    const xyPoly: [number, number][] = [];
    const segments: RouteSegment[] = [];
    const highlightSet = new Set<string>();

    for (let i = 0; i < edgeSeq.length; i++) {
      const eid = edgeSeq[i];
      const edge = this.edges[eid];
      const u = nodeSeq[i];
      const forward = edge.u === u;
      const pts = forward ? edge.pts : [...edge.pts].reverse();

      const prevCnt = edgeCounts.get(eid) ?? 0;
      edgeCounts.set(eid, prevCnt + 1);
      if (prevCnt >= 1 && !isOutAndBack) {
        const distFromStart = Math.hypot(edge.midX - startN.x, edge.midY - startN.y);
        if (distFromStart > 45) repeatedLen += edge.len;
      }

      const sr = activeSunRatio[eid] >= 0 ? activeSunRatio[eid] : 0;
      totalLen += edge.len;
      sunLen += edge.len * sr;
      if (edge.isParkEdge || edge.isForestEdge) {
        greenLen += edge.len;
      } else {
        nonGreenSunLen += edge.len * sr;
      }
      if (edge.isForestEdge) forestLen += edge.len;
      if (edge.isWaterfront) waterfrontLen += edge.len;
      pleasantLen += edge.len * edge.pleasantness;
      windExpLen += edge.len * computeEdgeWindExposure(edge, weather.windDirDeg);
      if (edge.isBusy) busyLen += edge.len;
      if (edge.spotTag) highlightSet.add(edge.spotTag);

      for (let p = 0; p < pts.length; p++) {
        if (i === 0 || p > 0) xyPoly.push([pts[p][0], pts[p][1]]);
      }

      this.appendEdgeToSegments(segments, edge, forward, activeBits[eid], sunMap.edgeSampleSides[eid], hasDirectSun);
    }

    if (totalLen < targetDist * filterOpts.lengthWindow[0] || totalLen > targetDist * filterOpts.lengthWindow[1]) {
      return null;
    }

    const greenRatio = greenLen / totalLen;
    const waterfrontRatio = waterfrontLen / totalLen;
    const overlapRatio = isOutAndBack ? 0.5 : repeatedLen / totalLen;
    const allowedOverlap =
      greenRatio >= 0.3 || waterfrontRatio >= 0.3 ? filterOpts.maxGreenOverlap : filterOpts.maxOverlap;
    if (!isOutAndBack && overlapRatio > allowedOverlap) return null;

    // Convex-hull compactness avoids rejecting valid figure-8 or park lollipop shapes
    const hullArea = convexHullArea(xyPoly);
    const compactness = Math.min(1, (4 * Math.PI * hullArea) / (totalLen * totalLen + 1));
    if (!isOutAndBack && compactness < filterOpts.minCompactness) return null;

    const elevationGainM = this.computeElevationGain(xyPoly);

    const passedSpots: EvaluatedSpot[] = [];
    const spotImmersionMap = new Map<string, number>();
    for (const sp of evaluatedSpots) {
      if (!sp.isNamed) continue;
      if (sp.type === 'park' || sp.type === 'forest') {
        const immersionM = measureSpotImmersionMeters(sp, xyPoly, edgeSeq, this.edges);
        const minImmersion = Math.min(75, Math.max(30, sp.radius * 0.35));
        if (immersionM >= minImmersion) {
          passedSpots.push(sp);
          spotImmersionMap.set(sp.id, immersionM);
          highlightSet.add(sp.name);
        }
      } else if (routeEntersSpot(sp, xyPoly, edgeSeq, this.edges)) {
        passedSpots.push(sp);
        highlightSet.add(sp.name);
      }
    }

    let bestStop: (EvaluatedStop & { detourMeters: number }) | null = null;
    if (activeStopType) {
      let bestStopScore = -Infinity;
      const maxDetour = activeStopType === 'park' ? 95 : 55;
      for (const st of evaluatedStops) {
        if (st.distFromStart < 80) continue;
        const minD = pointToPolylineDistance(st.xy[0], st.xy[1], xyPoly);
        if (minD <= maxDetour) {
          const outdoorScore = isRain || isColdWindy ? (st.outdoor ? -0.15 : 0.25) : st.outdoor ? 0.55 : 0;
          const stopSunRatio = effectivePreference === 'shade' ? 1 - st.rawSunRatio : st.rawSunRatio;
          const openBoost = st.openStatus === 'open' ? 0.35 : 0;
          const score = (hasDirectSun ? stopSunRatio * 1.6 : 0) + outdoorScore + openBoost - minD / 140;
          if (score > bestStopScore) {
            bestStopScore = score;
            bestStop = { ...st, detourMeters: Math.round(minD) };
          }
        }
      }
    }

    const avgSun = sunLen / totalLen;
    const prefRatio = effectivePreference === 'shade' ? 1 - avgSun : avgSun;
    const avgPleasant = pleasantLen / totalLen;
    const forestRatio = forestLen / totalLen;
    const greenPct = Math.round(greenRatio * 100);
    const waterfrontPct = Math.round(waterfrontRatio * 100);
    const sunPct = hasDirectSun ? Math.round(avgSun * 100) : 0;
    const sunOutsideGreenPct = hasDirectSun
      ? Math.max(0, Math.min(sunPct, 100 - greenPct, Math.round((nonGreenSunLen / totalLen) * 100)))
      : 0;
    const windExposureRatio = windExpLen / totalLen;
    const shelteredFromWind = weather.wind >= 20 && waterfrontPct < 10 && windExposureRatio <= 0.42;
    const busyRatio = busyLen / totalLen;
    const relDiff = Math.abs(totalLen - targetDist) / Math.max(1, targetDist);
    // Gentle accuracy curve: don't penalize a great forest walk for being 10-15% longer
    const distAccuracy = 1 - Math.min(1, Math.max(0, relDiff - 0.12) / 0.55);

    const sunTerm = hasDirectSun ? prefRatio * (1.2 + sunPriority * 2.2) * sunScale * tw.sunScoreMult : 0;
    const pleasantTerm = avgPleasant * (hasDirectSun ? 2.0 - sunPriority * 0.45 : 2.3);
    const natureTerm =
      (Math.min(0.85, greenRatio) *
        (effectivePreference === 'shade' ? 1.15 : hasDirectSun ? 0.85 : 1.05) +
        (!isRain && !isColdWindy
          ? Math.min(0.55, waterfrontRatio) * (effectivePreference === 'shade' ? 0.45 : 0.58)
          : 0)) *
      tw.natureScoreMult;
    const spotBonus = computeImmersionSpotBonus(passedSpots, spotImmersionMap, isRain || isColdWindy);
    const shapeTerm = isOutAndBack ? 0 : Math.min(0.65, compactness) * 0.65;
    const busyPenalty = busyRatio * 2.2;
    const overlapPenalty = isOutAndBack ? 1.6 : overlapRatio * (greenRatio >= 0.3 ? 1.5 : 2.6);
    const bestStopSun = bestStop ? (effectivePreference === 'shade' ? 1 - bestStop.rawSunRatio : bestStop.rawSunRatio) : 0;
    const bestStopOpen = bestStop?.openStatus === 'open' ? 0.35 : 0;
    const stopBonus = activeStopType
      ? bestStop
        ? 0.75 + (hasDirectSun ? bestStopSun * 0.45 : 0) + bestStopOpen
        : -0.9
      : 0;

    return {
      edgeSeq,
      nodeSeq,
      edgeSet: new Set(edgeSeq),
      totalLen,
      durationMin: Math.max(1, Math.round(totalLen / (WALK_SPEED_MPS * 60))),
      elevationGainM,
      sunPct,
      avgSun,
      avgPleasant,
      busyRatio,
      overlapRatio,
      distAccuracy,
      compactness,
      pleasantPct: Math.round(avgPleasant * 100),
      greenRatio,
      forestRatio,
      waterfrontRatio,
      greenPct,
      waterfrontPct,
      sunOutsideGreenPct,
      windExposureRatio,
      shelteredFromWind,
      busyPct: Math.round(busyRatio * 100),
      overlapPct: Math.round(overlapRatio * 100),
      passedSpots: dedupeSpotsByName(
        passedSpots.sort((a, b) => {
          const immA = spotImmersionMap.get(a.id) ?? 0;
          const immB = spotImmersionMap.get(b.id) ?? 0;
          if (Math.abs(immB - immA) >= 60) return immB - immA;
          const prefDiff = effectivePreference === 'shade' ? a.rawSunRatio - b.rawSunRatio : b.rawSunRatio - a.rawSunRatio;
          return (b.curated ? 1 : 0) - (a.curated ? 1 : 0) || prefDiff;
        })
      ).slice(0, 4),
      spotImmersionMap,
      highlights: [...highlightSet].slice(0, 4),
      stop: bestStop,
      segments,
      isOutAndBack,
      totalScore:
        sunTerm +
        pleasantTerm +
        natureTerm +
        spotBonus +
        shapeTerm +
        distAccuracy * 0.35 +
        stopBonus -
        busyPenalty -
        overlapPenalty,
    };
  }

  private formatLoopForClient(
    loop: ScoredLoop,
    idx: number,
    startNode: CoreNode,
    usedTitles: Set<string>,
    fallbackTitles: string[],
    weather: SolarWeatherState,
    hasDirectSun: boolean,
    effectivePreference: 'sun' | 'shade',
    badge?: string
  ): RouteLoop {
    const topNames = loop.passedSpots.map((s) => s.name);
    let title: string;
    if (topNames.length >= 2) {
      title = `${shortenSpotName(topNames[0])} & ${shortenSpotName(topNames[1])}`;
      if (usedTitles.has(title) && topNames.length >= 3) {
        title = `${shortenSpotName(topNames[0])} & ${shortenSpotName(topNames[2])}`;
      }
      if (usedTitles.has(title) && loop.stop?.name) {
        title = `${shortenSpotName(topNames[0])} · ${loop.stop.name}`;
      }
    } else if (topNames.length === 1) {
      title = loop.isOutAndBack
        ? `Aller-retour ${shortenSpotName(topNames[0])}`
        : `Boucle ${shortenSpotName(topNames[0])}`;
    } else if (loop.highlights.length >= 1) {
      title = loop.isOutAndBack
        ? `Aller-retour ${shortenSpotName(loop.highlights[0])}`
        : `Balade ${shortenSpotName(loop.highlights[0])}`;
    } else {
      title = '';
    }
    if (!title || usedTitles.has(title)) {
      title = fallbackTitles.find((t) => !usedTitles.has(t)) ?? fallbackTitles[0];
    }

    const fullCoords: [number, number][] = [];
    for (const seg of loop.segments) {
      for (const c of seg.coords) {
        const last = fullCoords[fullCoords.length - 1];
        if (!last || last[0] !== c[0] || last[1] !== c[1]) fullCoords.push(c);
      }
    }

    const waypoints: [number, number][] = [];
    for (const frac of loop.isOutAndBack ? [0.5] : [0.25, 0.5, 0.75]) {
      const pt = fullCoords[Math.floor(fullCoords.length * frac)];
      if (pt) waypoints.push(pt);
    }
    const gmapsUrl =
      `https://www.google.com/maps/dir/?api=1&travelmode=walking` +
      `&origin=${startNode.lat},${startNode.lon}` +
      `&destination=${startNode.lat},${startNode.lon}` +
      `&waypoints=${waypoints.map((w) => `${w[1]},${w[0]}`).join('|')}`;
    const appleMapsUrl = buildAppleMapsUrl(startNode.lat, startNode.lon, startNode.lat, startNode.lon, waypoints);

    const stopMeta = loop.stop ? STOP_META[loop.stop.category] : null;

    return {
      id: `loop-${idx + 1}`,
      mode: 'loop' as RouteMode,
      rank: idx + 1,
      title,
      badge,
      distanceMeters: Math.round(loop.totalLen),
      durationMin: loop.durationMin,
      elevationGainM: loop.elevationGainM,
      effectivePreference,
      sunPct: hasDirectSun ? loop.sunPct : 0,
      skyCondition: weather.skyCondition,
      hasDirectSun,
      pleasantPct: loop.pleasantPct,
      greenPct: loop.greenPct,
      waterfrontPct: loop.waterfrontPct,
      sunOutsideGreenPct: loop.sunOutsideGreenPct,
      shelteredFromWind: loop.shelteredFromWind,
      busyPct: loop.busyPct,
      overlapPct: loop.overlapPct,
      spots: loop.passedSpots.map((s) => ({
        name: s.name,
        type: s.type,
        sunPct: hasDirectSun ? s.sunPct : 0,
        lon: s.lon,
        lat: s.lat,
      })),
      stop: loop.stop
        ? {
            name: loop.stop.name,
            category: loop.stop.category,
            icon: '',
            label: stopMeta?.label ?? 'Arrêt',
            cuisine: loop.stop.cuisine,
            lon: loop.stop.lon,
            lat: loop.stop.lat,
            sunPct: hasDirectSun ? loop.stop.sunPct : 0,
            outdoor: loop.stop.outdoor,
            detourMeters: loop.stop.detourMeters,
            hours: loop.stop.hours,
            openStatus: loop.stop.openStatus,
          }
        : null,
      segments: loop.segments,
      fullCoords,
      gmapsUrl,
      appleMapsUrl,
    };
  }

  /**
   * Generate up to 4 distinct pedestrian routes from Point A to Point B:
   * sunny/cool & pleasant, park-via variant, max sun/shade, direct, and flank alternative.
   */
  async generatePointToPoint(params: {
    startLon: number;
    startLat: number;
    endLon: number;
    endLat: number;
    sun: SunPosition;
    weather: SolarWeatherState;
    sunPriority?: number;
    stopType?: StopCategory;
    preference?: SunPreference;
    startDate?: Date;
    timeZone?: string;
    signal?: AbortSignal;
  }): Promise<{
    error?: string;
    elapsedMs: number;
    start: { lon: number; lat: number };
    destination: { lon: number; lat: number };
    targetDist: number;
    evaluatedCount: number;
    validCount: number;
    effectivePreference: 'sun' | 'shade';
    loops: RouteLoop[];
  }> {
    return withRouteComputeSlot(async () => {
      const t0 = performance.now();
      const {
        startLon,
        startLat,
        endLon,
        endLat,
        sun,
        weather,
        sunPriority = 0.7,
        stopType = 'none',
        preference = 'auto',
        startDate = new Date(),
        timeZone = 'UTC',
        signal,
      } = params;
      const hasDirectSun = sun.isDay && weather.hasDirectSun;
      const effectivePreference: 'sun' | 'shade' =
        preference === 'shade'
          ? 'shade'
          : preference === 'sun'
            ? 'sun'
            : weather.feelsLike >= 28 && hasDirectSun
              ? 'shade'
              : 'sun';
      const isRain = weather.skyCondition === 'rain';
      const isColdWindy = weather.wind >= 22 && weather.feelsLike < 14;
      const month1to12 = Number(getDateHourInTimeZone(startDate, timeZone).dateStr.slice(5, 7)) || (startDate.getUTCMonth() + 1);
      const sunshineFactor = hasDirectSun ? weather.sunshineFactor : 0;
      const sunScale = hasDirectSun
        ? weather.feelsLike <= 12 && effectivePreference === 'sun'
          ? Math.max(0.78, 0.35 + 0.65 * sunshineFactor)
          : 0.35 + 0.65 * sunshineFactor
        : 0;
      const tw = getTempWeights(weather.feelsLike, effectivePreference, hasDirectSun);

      const [sx, sy] = this.toLocal(startLon, startLat);
      const [ex, ey] = this.toLocal(endLon, endLat);
      let startIdx = this.findNearestNode(sx, sy, 650);
      let endIdx = startIdx !== -1 ? this.findNearestNode(ex, ey, 650, false, this.nodes[startIdx].comp) : -1;

      if (startIdx === -1 || endIdx === -1) {
        const altEnd = this.findNearestNode(ex, ey, 650);
        if (altEnd !== -1) {
          const altStart = this.findNearestNode(sx, sy, 650, false, this.nodes[altEnd].comp);
          if (altStart !== -1) {
            startIdx = altStart;
            endIdx = altEnd;
          }
        }
      }

      if (startIdx === -1 || endIdx === -1 || this.nodes[startIdx].comp !== this.nodes[endIdx].comp) {
        return {
          error: 'Aucun chemin piéton connecté trouvé entre ce départ et cette destination.',
          elapsedMs: Math.round(performance.now() - t0),
          start: { lon: startLon, lat: startLat },
          destination: { lon: endLon, lat: endLat },
          targetDist: 0,
          evaluatedCount: 0,
          validCount: 0,
          effectivePreference,
          loops: [],
        };
      }

      const startNode = this.nodes[startIdx];
      const endNode = this.nodes[endIdx];
      const straightDist = Math.hypot(endNode.x - startNode.x, endNode.y - startNode.y);
      if (straightDist < 80) {
        return {
          error: 'Le point de départ et la destination sont trop proches (< 80 m).',
          elapsedMs: Math.round(performance.now() - t0),
          start: { lon: startNode.lon, lat: startNode.lat },
          destination: { lon: endNode.lon, lat: endNode.lat },
          targetDist: Math.round(straightDist),
          evaluatedCount: 0,
          validCount: 0,
          effectivePreference,
          loops: [],
        };
      }

      const midNode: CoreNode = {
        idx: -1,
        comp: startNode.comp,
        osmId: -1,
        x: (startNode.x + endNode.x) * 0.5,
        y: (startNode.y + endNode.y) * 0.5,
        lon: (startNode.lon + endNode.lon) * 0.5,
        lat: (startNode.lat + endNode.lat) * 0.5,
        isTwoCore: true,
        isParkNode: false,
      };
      // Uncapped searchRadius so long A->B walks (up to 5.5 km) never hit an artificial 1e10 wall
      const searchRadius = Math.max(1050, straightDist * 0.78 + 650);
      const sunMap = await this.evaluateEdgeSun(
        midNode,
        searchRadius,
        sun,
        hasDirectSun,
        month1to12,
        signal
      );
      await yieldToEventLoop(signal);
      const activeSunRatio = effectivePreference === 'shade' ? sunMap.shadeSunRatio : sunMap.sunRatio;
      const activeBits = effectivePreference === 'shade' ? sunMap.edgeShadeBits : sunMap.edgeSampleBits;

      const buildCostArray = (
        sunW: number,
        calmW: number,
        busyMult: number,
        greenBonus = 0.72,
        extra: {
          waterfrontBonus?: number;
          plazaBonus?: number;
          forestMult?: number;
          flatMode?: boolean;
          windShelterMode?: boolean;
        } = {}
      ): Float64Array => {
        const effSunW = hasDirectSun ? sunW * sunScale * tw.sunCostMult : 0;
        const arr = new Float64Array(this.edges.length);
        for (let i = 0; i < this.edges.length; i++) {
          const e = this.edges[i];
          const sr = activeSunRatio[i];
          if (sr < 0) {
            arr[i] = 1e10;
            continue;
          }
          arr[i] = this.computeEdgeBaseCost(e, sr, {
            hasDirectSun,
            effectivePreference,
            sunWeight: effSunW,
            calmWeight: calmW,
            busyMult,
            isRain,
            isColdWindy,
            windDirDeg: weather.windDirDeg,
            waterfrontBonus: extra.waterfrontBonus ?? 0.72,
            plazaBonus: extra.plazaBonus ?? 0.82,
            greenBonus,
            forestMult: extra.forestMult,
            flatMode: extra.flatMode,
            windShelterMode: extra.windShelterMode,
          });
        }
        return arr;
      };

      const primaryCost = hasDirectSun
        ? buildCostArray(1.2 + sunPriority * 2.5, 2.2, 2.2, effectivePreference === 'shade' ? 0.52 : 0.68)
        : buildCostArray(0, 2.5, 2.4, 0.58);
      const parkCost = buildCostArray(hasDirectSun ? 0.65 : 0, 2.3, 2.4, 0.42);
      const directCost = buildCostArray(hasDirectSun ? 0.25 : 0, 0.55, 1.3, 0.88);
      const maxSunCost = hasDirectSun
        ? effectivePreference === 'shade'
          ? buildCostArray(3.8, 1.5, 2.1, 0.45, { plazaBonus: 1.25 })
          : buildCostArray(3.8, 1.4, 2.2, 1.05, {
              plazaBonus: 0.65,
              forestMult: 1.28,
              waterfrontBonus: isColdWindy ? 1.35 : 0.68,
            })
        : null;
      const windThreshold = effectivePreference === 'shade' ? 28 : 20;
      const windShelterCost =
        weather.wind >= windThreshold
          ? buildCostArray(hasDirectSun ? 1.0 : 0, 2.2, 2.4, 0.72, {
              waterfrontBonus: 1.4,
              plazaBonus: 1.15,
              windShelterMode: true,
            })
          : null;
      let flatCost: Float64Array | null = null;
      if (this.shadowEngine.hasRelief && this.shadowEngine.elevation) {
        let localCount = 0;
        let steepCount = 0;
        for (let i = 0; i < this.edges.length; i++) {
          if (activeSunRatio[i] < 0) continue;
          localCount++;
          if (this.edges[i].maxGrade >= 0.045) steepCount++;
        }
        if (localCount > 0 && steepCount / localCount >= 0.06) {
          flatCost = buildCostArray(hasDirectSun ? 0.9 : 0, 2.1, 2.2, 0.72, { flatMode: true });
        }
      }
      const waterfrontCost =
        !isRain && !isColdWindy && weather.wind < 25
          ? buildCostArray(hasDirectSun ? 0.8 : 0, 2.2, 2.4, 0.72, { waterfrontBonus: 0.35 })
          : null;

      // Evaluate spots & requested stops inside the corridor ellipse around A and B (same component only)
      const maxEllipse = Math.max(straightDist * 1.55, straightDist + 420);
      const evaluatedSpots: EvaluatedSpot[] = [];
      for (const sp of this.anchoredSpots) {
        if (this.nodes[sp.nodeIdx].comp !== startNode.comp) continue;
        const dA = Math.hypot(sp.xy[0] - startNode.x, sp.xy[1] - startNode.y);
        const dB = Math.hypot(sp.xy[0] - endNode.x, sp.xy[1] - endNode.y);
        if (dA + dB > maxEllipse) continue;
        const rawSun = hasDirectSun
          ? this.shadowEngine.evaluateSpotSun(sp.xy[0], sp.xy[1], sp.radius, sun, month1to12)
          : 0;
        evaluatedSpots.push({
          ...sp,
          distFromStart: Math.round(dA),
          sunPct: hasDirectSun ? Math.round(rawSun * 100) : 0,
          rawSunRatio: rawSun,
          angle: 0,
        });
      }

      const activeStopType: Exclude<StopCategory, 'none'> | null =
        stopType !== 'none' && stopType in STOP_META ? stopType : null;
      const rawEvaluatedStops: EvaluatedStop[] = [];
      if (activeStopType) {
        for (const st of this.anchoredStops) {
          if (st.category !== activeStopType || this.nodes[st.nodeIdx].comp !== startNode.comp) continue;
          const dA = Math.hypot(st.xy[0] - startNode.x, st.xy[1] - startNode.y);
          const dB = Math.hypot(st.xy[0] - endNode.x, st.xy[1] - endNode.y);
          if (dA < 60 || dB < 60 || dA + dB > maxEllipse) continue;
          const rawSun = hasDirectSun
            ? this.shadowEngine.evaluateSpotSun(st.xy[0], st.xy[1], st.category === 'park' ? 30 : 10, sun, month1to12)
            : 0;
          const arrivalDate = new Date(startDate.getTime() + ((dA * 1.2) / WALK_SPEED_MPS) * 1000);
          const openStatus =
            st.category === 'park' && !st.hours ? 'unknown' : evaluateOpeningHours(st.hours, arrivalDate, timeZone);
          rawEvaluatedStops.push({
            ...st,
            distFromStart: Math.round(dA),
            sunPct: hasDirectSun ? Math.round(rawSun * 100) : 0,
            rawSunRatio: rawSun,
            angle: 0,
            openStatus,
          });
        }
      }
      const nonClosedStops = rawEvaluatedStops.filter((s) => s.openStatus !== 'closed');
      const evaluatedStops = (nonClosedStops.length > 0 ? nonClosedStops : rawEvaluatedStops).sort((a, b) => {
        const outdoorA = isRain || isColdWindy ? (a.outdoor ? -0.15 : 0.25) : a.outdoor ? 0.45 : 0;
        const outdoorB = isRain || isColdWindy ? (b.outdoor ? -0.15 : 0.25) : b.outdoor ? 0.45 : 0;
        const openA = a.openStatus === 'open' ? 0.35 : 0;
        const openB = b.openStatus === 'open' ? 0.35 : 0;
        const prefA = effectivePreference === 'shade' ? 1 - a.rawSunRatio : a.rawSunRatio;
        const prefB = effectivePreference === 'shade' ? 1 - b.rawSunRatio : b.rawSunRatio;
        return (hasDirectSun ? prefB * 1.6 : 0) + outdoorB + openB - ((hasDirectSun ? prefA * 1.6 : 0) + outdoorA + openA);
      });

      const candidates: { edgeSeq: number[]; nodeSeq: number[]; forcedStop?: EvaluatedStop }[] = [];

      // 1. Primary route
      const rPrimary = this.dijkstra(startIdx, endIdx, primaryCost, null, null);
      if (rPrimary) candidates.push(rPrimary);

      // 2. Max-sun / Max-cool variant
      if (maxSunCost) {
        const rMaxSun = this.dijkstra(startIdx, endIdx, maxSunCost, null, null);
        if (rMaxSun) candidates.push(rMaxSun);
      }

      // 3. Dedicated park-corridor route
      const rParkCorridor = this.dijkstra(startIdx, endIdx, parkCost, null, null);
      if (rParkCorridor) candidates.push(rParkCorridor);

      // 4. Direct / fastest route
      const rDirect = this.dijkstra(startIdx, endIdx, directCost, null, null);
      if (rDirect) candidates.push(rDirect);

      // 4b. Dedicated flat, wind-sheltered, and waterfront passes
      if (flatCost) {
        const rFlat = this.dijkstra(startIdx, endIdx, flatCost, null, null);
        if (rFlat) candidates.push(rFlat);
      }
      if (windShelterCost) {
        const rWind = this.dijkstra(startIdx, endIdx, windShelterCost, null, null);
        if (rWind) candidates.push(rWind);
      }
      if (waterfrontCost) {
        const rWf = this.dijkstra(startIdx, endIdx, waterfrontCost, null, null);
        if (rWf) candidates.push(rWf);
      }

      // 5. Alternative corridor avoiding rPrimary
      if (rPrimary) {
        const used = new Set(rPrimary.edgeSeq);
        const pen = this.markCorridorPenalty(rPrimary.nodeSeq, startIdx, new Set([startIdx, endIdx]));
        const rAlt = this.dijkstra(startIdx, endIdx, primaryCost, used, pen);
        if (rAlt) candidates.push(rAlt);
      }

      // 6. Via requested stop OR best park/spot in the corridor
      if (activeStopType) {
        for (const st of evaluatedStops.slice(0, 3)) {
          const leg1 = this.dijkstra(startIdx, st.nodeIdx, primaryCost, null, null);
          if (!leg1) continue;
          const leg2 = this.dijkstra(st.nodeIdx, endIdx, primaryCost, new Set(leg1.edgeSeq), null);
          if (!leg2) continue;
          const merged = this.cleanSpurs(
            [...leg1.edgeSeq, ...leg2.edgeSeq],
            [...leg1.nodeSeq, ...leg2.nodeSeq.slice(1)],
            1
          );
          if (merged) {
            candidates.push({ ...merged, forcedStop: st });
          }
        }
      } else {
        const bestPark = evaluatedSpots
          .filter((s) => (s.type === 'park' || s.type === 'forest') && s.distFromStart >= 80)
          .sort((a, b) => b.radius - a.radius)[0];
        if (bestPark) {
          const leg1 = this.dijkstra(startIdx, bestPark.nodeIdx, parkCost, null, null);
          const leg2 = leg1 ? this.dijkstra(bestPark.nodeIdx, endIdx, parkCost, new Set(leg1.edgeSeq), null, Infinity, 6) : null;
          if (leg1 && leg2) {
            const merged = this.cleanSpurs(
              [...leg1.edgeSeq, ...leg2.edgeSeq],
              [...leg1.nodeSeq, ...leg2.nodeSeq.slice(1)],
              1
            );
            if (merged) {
              candidates.push(merged);
            }
          }
        }
      }

      // 7. Flank alternatives (left / right of AB axis) if few candidates exist
      const perpX = -(endNode.y - startNode.y) / straightDist;
      const perpY = (endNode.x - startNode.x) / straightDist;
      const flankOffset = Math.min(420, Math.max(140, straightDist * 0.28));
      for (const sign of [-1, 1]) {
        const fx = midNode.x + perpX * flankOffset * sign;
        const fy = midNode.y + perpY * flankOffset * sign;
        const flankNode = this.findNearestNode(fx, fy, flankOffset * 0.75, false, startNode.comp);
        if (flankNode === -1 || flankNode === startIdx || flankNode === endIdx) continue;
        const leg1 = this.dijkstra(startIdx, flankNode, primaryCost, null, null);
        const leg2 = leg1 ? this.dijkstra(flankNode, endIdx, primaryCost, new Set(leg1.edgeSeq), null) : null;
        if (leg1 && leg2) {
          const merged = this.cleanSpurs(
            [...leg1.edgeSeq, ...leg2.edgeSeq],
            [...leg1.nodeSeq, ...leg2.nodeSeq.slice(1)],
            1
          );
          if (merged) candidates.push(merged);
        }
      }

      const baseDirectLen = rDirect
        ? rDirect.edgeSeq.reduce((s, eid) => s + this.edges[eid].len, 0)
        : straightDist * 1.25;

      const evaluated: ScoredLoop[] = [];
      for (const c of candidates) {
        let totalLen = 0;
        let sunLen = 0;
        let nonGreenSunLen = 0;
        let greenLen = 0;
        let forestLen = 0;
        let waterfrontLen = 0;
        let pleasantLen = 0;
        let busyLen = 0;
        let windExpLen = 0;
        const xyPoly: [number, number][] = [];
        const segments: RouteSegment[] = [];
        const highlightSet = new Set<string>();

        for (let i = 0; i < c.edgeSeq.length; i++) {
          const eid = c.edgeSeq[i];
          const edge = this.edges[eid];
          const u = c.nodeSeq[i];
          const forward = edge.u === u;
          const pts = forward ? edge.pts : [...edge.pts].reverse();

          const sr = activeSunRatio[eid] >= 0 ? activeSunRatio[eid] : 0;
          totalLen += edge.len;
          sunLen += edge.len * sr;
          if (edge.isParkEdge || edge.isForestEdge) {
            greenLen += edge.len;
          } else {
            nonGreenSunLen += edge.len * sr;
          }
          if (edge.isForestEdge) forestLen += edge.len;
          if (edge.isWaterfront) waterfrontLen += edge.len;
          pleasantLen += edge.len * edge.pleasantness;
          windExpLen += edge.len * computeEdgeWindExposure(edge, weather.windDirDeg);
          if (edge.isBusy) busyLen += edge.len;
          if (edge.spotTag) highlightSet.add(edge.spotTag);

          for (let p = 0; p < pts.length; p++) {
            if (i === 0 || p > 0) xyPoly.push([pts[p][0], pts[p][1]]);
          }

          this.appendEdgeToSegments(segments, edge, forward, activeBits[eid], sunMap.edgeSampleSides[eid], hasDirectSun);
        }

        // Allow slightly longer detour when a park makes it worthwhile
        const maxAllowedDetour = greenLen / Math.max(1, totalLen) >= 0.25 ? baseDirectLen * 1.75 + 260 : baseDirectLen * 1.65 + 220;
        if (totalLen > maxAllowedDetour) continue;

        const elevationGainM = this.computeElevationGain(xyPoly);

        const passedSpots: EvaluatedSpot[] = [];
        for (const sp of evaluatedSpots) {
          if (!sp.isNamed) continue;
          if (routeEntersSpot(sp, xyPoly, c.edgeSeq, this.edges)) {
            passedSpots.push(sp);
            highlightSet.add(sp.name);
          }
        }

        let bestStop: (EvaluatedStop & { detourMeters: number }) | null = c.forcedStop
          ? { ...c.forcedStop, detourMeters: 0 }
          : null;
        if (!bestStop && activeStopType) {
          let bestScore = -Infinity;
          const maxDetour = activeStopType === 'park' ? 90 : 55;
          for (const st of evaluatedStops) {
            const minD = pointToPolylineDistance(st.xy[0], st.xy[1], xyPoly);
            if (minD <= maxDetour) {
              const outdoorScore = isRain || isColdWindy ? (st.outdoor ? -0.15 : 0.25) : st.outdoor ? 0.5 : 0;
              const stPref = effectivePreference === 'shade' ? 1 - st.rawSunRatio : st.rawSunRatio;
              const openBoost = st.openStatus === 'open' ? 0.35 : 0;
              const sc = (hasDirectSun ? stPref * 1.6 : 0) + outdoorScore + openBoost - minD / 140;
              if (sc > bestScore) {
                bestScore = sc;
                bestStop = { ...st, detourMeters: Math.round(minD) };
              }
            }
          }
        }

        const avgSun = sunLen / totalLen;
        const prefRatio = effectivePreference === 'shade' ? 1 - avgSun : avgSun;
        const avgPleasant = pleasantLen / totalLen;
        const greenRatio = greenLen / totalLen;
        const forestRatio = forestLen / totalLen;
        const waterfrontRatio = waterfrontLen / totalLen;
        const greenPct = Math.round(greenRatio * 100);
        const waterfrontPct = Math.round(waterfrontRatio * 100);
        const sunPct = hasDirectSun ? Math.round(avgSun * 100) : 0;
        const sunOutsideGreenPct = hasDirectSun
          ? Math.max(0, Math.min(sunPct, 100 - greenPct, Math.round((nonGreenSunLen / totalLen) * 100)))
          : 0;
        const windExposureRatio = windExpLen / totalLen;
        const shelteredFromWind = weather.wind >= 20 && waterfrontPct < 10 && windExposureRatio <= 0.42;
        const busyRatio = busyLen / totalLen;
        const detourPenalty = Math.max(0, totalLen / baseDirectLen - 1) * 1.3;
        const natureTerm =
          (Math.min(0.55, greenRatio) * (effectivePreference === 'shade' ? 0.85 : 0.52) +
            (!isRain && !isColdWindy ? Math.min(0.4, waterfrontRatio) * 0.38 : 0)) *
          tw.natureScoreMult;
        const bestStopSun = bestStop ? (effectivePreference === 'shade' ? 1 - bestStop.rawSunRatio : bestStop.rawSunRatio) : 0;
        const bestStopOpen = bestStop?.openStatus === 'open' ? 0.35 : 0;
        const stopBonus = activeStopType
          ? bestStop
            ? 0.8 + (hasDirectSun ? bestStopSun * 0.4 : 0) + bestStopOpen
            : -0.6
          : 0;

        evaluated.push({
          edgeSeq: c.edgeSeq,
          nodeSeq: c.nodeSeq,
          edgeSet: new Set(c.edgeSeq),
          totalLen,
          durationMin: Math.max(1, Math.round(totalLen / (WALK_SPEED_MPS * 60))),
          elevationGainM,
          sunPct,
          avgSun,
          avgPleasant,
          busyRatio,
          overlapRatio: 0,
          distAccuracy: 1,
          compactness: 1,
          pleasantPct: Math.round(avgPleasant * 100),
          greenRatio,
          forestRatio,
          waterfrontRatio,
          greenPct,
          waterfrontPct,
          sunOutsideGreenPct,
          windExposureRatio,
          shelteredFromWind,
          busyPct: Math.round(busyRatio * 100),
          overlapPct: 0,
          passedSpots: dedupeSpotsByName(
            passedSpots.sort((a, b) => {
              const prefDiff = effectivePreference === 'shade' ? a.rawSunRatio - b.rawSunRatio : b.rawSunRatio - a.rawSunRatio;
              return (b.curated ? 1 : 0) - (a.curated ? 1 : 0) || prefDiff;
            })
          ).slice(0, 4),
          highlights: [...highlightSet].slice(0, 4),
          stop: bestStop,
          segments,
          totalScore:
            (hasDirectSun ? prefRatio * (1.5 + sunPriority * 2.0) * sunScale * tw.sunScoreMult : 0) +
            avgPleasant * (hasDirectSun ? 1.6 : 2.1) +
            natureTerm +
            stopBonus -
            detourPenalty -
            busyRatio * 1.8,
        });
      }

      let rankedEvaluated = evaluated;
      if (hasDirectSun && evaluated.length > 0) {
        rankedEvaluated = await this.rescoreWithTemporalSun(
          evaluated,
          startDate,
          month1to12,
          hasDirectSun,
          weather,
          effectivePreference,
          sunPriority,
          false,
          activeStopType,
          baseDirectLen,
          signal
        );
      }

      rankedEvaluated.sort((a, b) => b.totalScore - a.totalScore);

      const selected = selectRoutesByArchetype(rankedEvaluated, this.edges, {
        mode: 'point-to-point',
        hasDirectSun,
        effectivePreference,
        weather,
        isRain,
        isColdWindy,
        hasRelief: this.shadowEngine.hasRelief,
        hasActiveStop: activeStopType !== null,
      });

      const badges = resolveRouteBadges(selected, {
        mode: 'point-to-point',
        hasDirectSun,
        effectivePreference,
        weather,
        isRain,
        isColdWindy,
      });

      const usedTitles = new Set<string>();
      const formatted: RouteLoop[] = selected.map((item, idx) => {
        const badge = badges[idx];
        const fullCoords: [number, number][] = [];
        for (const seg of item.segments) {
          for (const pt of seg.coords) {
            const last = fullCoords[fullCoords.length - 1];
            if (!last || last[0] !== pt[0] || last[1] !== pt[1]) fullCoords.push(pt);
          }
        }
        const waypoints: [number, number][] = [];
        for (const frac of [0.33, 0.66]) {
          const pt = fullCoords[Math.floor(fullCoords.length * frac)];
          if (pt) waypoints.push(pt);
        }
        const gmapsUrl =
          `https://www.google.com/maps/dir/?api=1&travelmode=walking` +
          `&origin=${startNode.lat},${startNode.lon}` +
          `&destination=${endNode.lat},${endNode.lon}` +
          (waypoints.length > 0 ? `&waypoints=${waypoints.map((w) => `${w[1]},${w[0]}`).join('|')}` : '');
        const appleMapsUrl = buildAppleMapsUrl(startNode.lat, startNode.lon, endNode.lat, endNode.lon, waypoints);

        const topNames = item.passedSpots.map((s) => shortenSpotName(s.name));
        let title =
          topNames.length >= 2
            ? `Via ${topNames[0]} & ${topNames[1]}`
            : topNames.length === 1
              ? `Via ${topNames[0]}`
              : item.stop?.name
                ? `Via ${item.stop.name}`
                : item.highlights.length >= 1
                  ? `Par ${shortenSpotName(item.highlights[0])}`
                  : `Itinéraire ${idx + 1}`;
        if (title === badge || usedTitles.has(title)) {
          title =
            item.stop?.name && !usedTitles.has(`Via ${item.stop.name}`)
              ? `Via ${item.stop.name}`
              : `Option ${idx + 1}`;
        }
        usedTitles.add(title);

        const stopMeta = item.stop ? STOP_META[item.stop.category] : null;

        return {
          id: `p2p-${idx + 1}`,
          mode: 'point-to-point',
          rank: idx + 1,
          title,
          badge,
          distanceMeters: Math.round(item.totalLen),
          durationMin: item.durationMin,
          elevationGainM: item.elevationGainM,
          effectivePreference,
          sunPct: hasDirectSun ? item.sunPct : 0,
          skyCondition: weather.skyCondition,
          hasDirectSun,
          pleasantPct: item.pleasantPct,
          greenPct: item.greenPct,
          waterfrontPct: item.waterfrontPct,
          sunOutsideGreenPct: item.sunOutsideGreenPct,
          shelteredFromWind: item.shelteredFromWind,
          busyPct: item.busyPct,
          overlapPct: 0,
          spots: item.passedSpots.map((s) => ({
            name: s.name,
            type: s.type,
            sunPct: hasDirectSun ? s.sunPct : 0,
            lon: s.lon,
            lat: s.lat,
          })),
          stop: item.stop
            ? {
                name: item.stop.name,
                category: item.stop.category,
                icon: '',
                label: stopMeta?.label ?? 'Arrêt',
                cuisine: item.stop.cuisine,
                lon: item.stop.lon,
                lat: item.stop.lat,
                sunPct: hasDirectSun ? item.stop.sunPct : 0,
                outdoor: item.stop.outdoor,
                detourMeters: item.stop.detourMeters,
                hours: item.stop.hours,
                openStatus: item.stop.openStatus,
              }
            : null,
          segments: item.segments,
          fullCoords,
          gmapsUrl,
          appleMapsUrl,
        };
      });

      return {
        elapsedMs: Math.round(performance.now() - t0),
        start: { lon: startNode.lon, lat: startNode.lat },
        destination: { lon: endNode.lon, lat: endNode.lat },
        targetDist: Math.round(baseDirectLen),
        evaluatedCount: candidates.length,
        validCount: evaluated.length,
        effectivePreference,
        loops: formatted,
      };
    }, params.signal);
  }
}

/** Measures total meters actually walked strictly inside a park/forest polygon. */
function measureSpotImmersionMeters(
  sp: EvaluatedSpot,
  xyPoly: [number, number][],
  edgeSeq: number[],
  edges: CoreEdge[]
): number {
  if (sp.poly && sp.polyBbox) {
    let meters = 0;
    for (let i = 0; i < edgeSeq.length; i++) {
      const e = edges[edgeSeq[i]];
      const samples = e.samples;
      if (samples.length === 0) continue;
      let insideHits = 0;
      for (let k = 0; k < samples.length; k++) {
        if (pointInSpot(samples[k].x, samples[k].y, sp)) insideHits++;
      }
      if (insideHits > 0) meters += (e.len * insideHits) / samples.length;
    }
    return meters;
  }
  return pointToPolylineDistance(sp.xy[0], sp.xy[1], xyPoly) <= Math.min(45, sp.radius * 0.5) ? 60 : 0;
}

/** Immersion-weighted spot bonus capped at 0.45 so touching 4 tiny parks never beats a deep loop in 1 major park. */
function computeImmersionSpotBonus(
  passedSpots: EvaluatedSpot[],
  immersionMap: Map<string, number> | undefined,
  badWeather: boolean
): number {
  let total = 0;
  for (const s of passedSpots) {
    if (s.type === 'park' || s.type === 'forest') {
      const imm = immersionMap?.get(s.id) ?? 120;
      total += Math.min(0.24, imm / 1000);
    } else if (s.type === 'quai') {
      if (!badWeather) total += 0.16;
    } else {
      total += 0.08;
    }
  }
  return Math.min(0.45, total);
}

function pointToRingDistanceSq(px: number, py: number, ring: [number, number][]): number {
  let bestSq = Infinity;
  for (let i = 1; i < ring.length; i++) {
    const ax = ring[i - 1][0];
    const ay = ring[i - 1][1];
    const bx = ring[i][0];
    const by = ring[i][1];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq)) : 0;
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    const dSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    if (dSq < bestSq) bestSq = dSq;
  }
  return bestSq;
}

/**
 * Strict check determining whether a route actually enters a park/forest/plaza.
 * Never attributes a park across a river or highway via a loose radius fallback when a polygon exists.
 */
function routeEntersSpot(
  sp: EvaluatedSpot,
  xyPoly: [number, number][],
  edgeSeq: number[],
  edges: CoreEdge[]
): boolean {
  if (sp.type === 'park' || sp.type === 'forest') {
    if (sp.poly && sp.polyBbox) {
      for (let i = 0; i < edgeSeq.length; i++) {
        const samples = edges[edgeSeq[i]].samples;
        for (let k = 0; k < samples.length; k++) {
          if (pointInSpot(samples[k].x, samples[k].y, sp)) return true;
        }
      }
      for (let i = 0; i < xyPoly.length; i++) {
        if (pointInSpot(xyPoly[i][0], xyPoly[i][1], sp)) return true;
      }
      return false;
    }
    return pointToPolylineDistance(sp.xy[0], sp.xy[1], xyPoly) <= Math.min(45, sp.radius * 0.5);
  }
  // Plazas: polygon containment OR within 20 m of center; point-only plazas within 32 m
  if (sp.poly && sp.polyBbox) {
    if (xyPoly.some((pt) => pointInSpot(pt[0], pt[1], sp))) return true;
    return pointToPolylineDistance(sp.xy[0], sp.xy[1], xyPoly) <= 20;
  }
  return pointToPolylineDistance(sp.xy[0], sp.xy[1], xyPoly) <= 32;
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

function pointToPolylineDistance(px: number, py: number, poly: [number, number][]): number {
  let bestSq = Infinity;
  for (let i = 1; i < poly.length; i++) {
    const ax = poly[i - 1][0];
    const ay = poly[i - 1][1];
    const bx = poly[i][0];
    const by = poly[i][1];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq)) : 0;
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    const dSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

/** Monotone-chain convex hull area — never cancels lobes on figure-8 or lollipop loops. */
function convexHullArea(pts: [number, number][]): number {
  if (pts.length < 3) return 0;
  // Subsample large polylines for O(k log k) speed
  const stride = pts.length > 120 ? Math.ceil(pts.length / 120) : 1;
  const sorted: [number, number][] = [];
  for (let i = 0; i < pts.length; i += stride) sorted.push(pts[i]);
  sorted.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower: [number, number][] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  if (hull.length < 3) return 0;
  let area = 0;
  for (let i = 0, j = hull.length - 1; i < hull.length; j = i++) {
    area += (hull[j][0] + hull[i][0]) * (hull[j][1] - hull[i][1]);
  }
  return Math.abs(area) * 0.5;
}

function encodeSunnySide(side: SunnySide): number {
  switch (side) {
    case 'left':
      return 1;
    case 'right':
      return 2;
    case 'both':
      return 3;
    default:
      return 0;
  }
}

function decodeSunnySide(code: number, forward: boolean): SunnySide {
  switch (code) {
    case 1:
      return forward ? 'left' : 'right';
    case 2:
      return forward ? 'right' : 'left';
    case 3:
      return 'both';
    default:
      return 'none';
  }
}

function computeWindAlignment(edge: CoreEdge, windDirDeg?: number): number {
  if (windDirDeg === undefined || edge.samples.length === 0) return 0.5;
  const s = edge.samples[Math.floor(edge.samples.length / 2)];
  const rad = (windDirDeg * Math.PI) / 180;
  const wx = Math.sin(rad);
  const wy = Math.cos(rad);
  return Math.abs(s.tx * wx + s.ty * wy);
}

function buildAppleMapsUrl(
  startLat: number,
  startLon: number,
  endLat: number,
  endLon: number,
  waypoints: [number, number][]
): string {
  const stops = [...waypoints.map((w) => `${w[1]},${w[0]}`), `${endLat},${endLon}`];
  return `https://maps.apple.com/?dirflg=w&saddr=${startLat},${startLon}&daddr=${encodeURIComponent(stops.join(' to:'))}`;
}

function shortenSpotName(name: string): string {
  return name
    .replace(/^Place du Marché des /i, '')
    .replace(/^Place de la /i, '')
    .replace(/^Place de l['’]/i, '')
    .replace(/^Place des /i, '')
    .replace(/^Place du /i, '')
    .replace(/^Place de /i, '')
    .replace(/^Place /i, '')
    .replace(/^Esplanade des /i, '')
    .replace(/^Esplanade de la /i, '')
    .replace(/^Praça dos /i, '')
    .replace(/^Praça das /i, '')
    .replace(/^Praça do /i, '')
    .replace(/^Praça da /i, '')
    .replace(/^Praça de /i, '')
    .replace(/^Praça /i, '')
    .replace(/^Plaza de la /i, '')
    .replace(/^Plaza de los /i, '')
    .replace(/^Plaza del /i, '')
    .replace(/^Plaza de /i, '')
    .replace(/^Plaza /i, '')
    .replace(/^Piazza della /i, '')
    .replace(/^Piazza dei /i, '')
    .replace(/^Piazza del /i, '')
    .replace(/^Piazza di /i, '')
    .replace(/^Piazza /i, '');
}

function normalizeSpotKey(name: string): string {
  return shortenSpotName(name)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/(\d+)(?:eme|er|ere|e)\b/g, '$1e')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Deduplicates overlapping landmark names (e.g. "Place Gambetta" plaza/park, "158ème" vs "158e"). */
function dedupeSpotsByName<T extends { name: string }>(spots: T[]): T[] {
  const kept: { item: T; key: string }[] = [];
  for (const item of spots) {
    const key = normalizeSpotKey(item.name);
    if (!key) continue;
    const dup = kept.some(
      (k) =>
        k.key === key ||
        (Math.min(k.key.length, key.length) >= 8 && (k.key.includes(key) || key.includes(k.key)))
    );
    if (!dup) kept.push({ item, key });
  }
  return kept.map((k) => k.item);
}

/** Symmetric weighted Jaccard similarity across route edges. */
function computeEdgeJaccard(setA: Set<number>, setB: Set<number>, edges: CoreEdge[]): number {
  let shared = 0;
  let union = 0;
  for (const eid of setA) {
    const l = edges[eid].len;
    union += l;
    if (setB.has(eid)) shared += l;
  }
  for (const eid of setB) {
    if (!setA.has(eid)) union += edges[eid].len;
  }
  return union > 0 ? shared / union : 0;
}

function computeEdgeWindExposure(edge: CoreEdge, windDirDeg?: number): number {
  if (edge.isWaterfront && !edge.isForestEdge) return 0.95;
  if (edge.isPlazaEdge) return 0.8;
  if (edge.isForestEdge) return 0.2;
  if (edge.isParkEdge) return 0.45;
  if (windDirDeg !== undefined) {
    return 0.25 + 0.5 * computeWindAlignment(edge, windDirDeg);
  }
  return edge.isBusy || edge.isTertiary ? 0.5 : 0.32;
}

function selectRoutesByArchetype<T extends ScoredLoop>(
  ranked: T[],
  edges: CoreEdge[],
  ctx: {
    mode: RouteMode;
    hasDirectSun: boolean;
    effectivePreference: 'sun' | 'shade';
    weather: SolarWeatherState;
    isRain: boolean;
    isColdWindy: boolean;
    hasRelief: boolean;
    hasActiveStop: boolean;
  }
): T[] {
  if (ranked.length === 0) return [];
  const isP2P = ctx.mode === 'point-to-point';
  const baseJaccard = isP2P ? 0.62 : 0.45;
  const relaxedJaccard = isP2P ? 0.85 : 0.78;
  const selected: T[] = [];
  const first = ranked[0];
  first.slotRole = 'primary';
  selected.push(first);
  const topScore = first.totalScore;

  const isDistinct = (cand: T, thresh: number) =>
    !selected.some((prev) => computeEdgeJaccard(cand.edgeSet, prev.edgeSet, edges) > thresh);

  const passesQuality = (cand: T, maxDrop: number, relaxForDirect = false): boolean => {
    if (cand.totalScore < topScore - maxDrop) return false;
    const busyCap = relaxForDirect ? 0.45 : Math.max(0.22, first.busyRatio + 0.12);
    const pleasantFloor = relaxForDirect ? 0.45 : Math.min(0.58, first.avgPleasant - 0.2);
    return cand.busyRatio <= busyCap && cand.avgPleasant >= pleasantFloor;
  };

  let queue: RouteArchetype[];
  if (isP2P) {
    queue = [
      'direct',
      ...(ctx.hasDirectSun ? [ctx.effectivePreference === 'shade' ? ('cool' as const) : ('sun' as const)] : []),
      'green',
      'flat',
      'wind-sheltered',
      'waterfront',
    ];
  } else if (ctx.isRain) {
    queue = ['wind-sheltered', 'flat', 'green'];
  } else if (!ctx.hasDirectSun) {
    queue = ['green', 'waterfront', 'wind-sheltered', 'flat'];
  } else if (ctx.effectivePreference === 'shade') {
    queue = ['green', 'cool', 'flat', 'waterfront', 'wind-sheltered'];
  } else if (ctx.weather.feelsLike <= 12) {
    queue = ['sun', 'green', 'wind-sheltered', 'flat', 'waterfront'];
  } else {
    queue = ['green', 'sun', 'waterfront', 'wind-sheltered', 'flat'];
  }

  if (ctx.hasActiveStop && (!first.stop || first.stop.openStatus === 'closed')) {
    queue.unshift('stop');
  }

  const windThreshold = ctx.effectivePreference === 'shade' ? 28 : 20;
  let specialistPicks = 0;
  const MAX_SPECIALISTS = 2;

  for (const role of queue) {
    if (selected.length >= 4 || specialistPicks >= MAX_SPECIALISTS) break;
    const thresh = selected.length >= 3 && !isP2P ? 0.5 : baseJaccard;
    const pool = ranked.filter((c) => !selected.includes(c) && isDistinct(c, thresh));
    if (pool.length === 0) continue;

    let pick: T | undefined;
    switch (role) {
      case 'stop': {
        pick = pool
          .filter((c) => passesQuality(c, 1.4) && c.stop !== null && c.stop.openStatus !== 'closed')
          .sort((a, b) => b.totalScore - a.totalScore)[0];
        break;
      }
      case 'sun': {
        if (!ctx.hasDirectSun || ctx.effectivePreference !== 'sun') break;
        const maxSelSun = Math.max(...selected.map((s) => s.avgSun));
        const slot1ForestHeavy = first.greenPct >= 35;
        pick = pool
          .filter((c) => {
            if (!passesQuality(c, 1.35) || c.sunPct < 25) return false;
            const beatsSun = c.avgSun >= maxSelSun + 0.05;
            const urbanOverride =
              slot1ForestHeavy &&
              c.greenPct <= 25 &&
              c.sunPct >= 45 &&
              c.sunOutsideGreenPct >= first.sunOutsideGreenPct + 18 &&
              c.avgSun >= first.avgSun - 0.02;
            return beatsSun || urbanOverride;
          })
          .sort((a, b) => {
            const sa = a.avgSun + (slot1ForestHeavy ? (1 - a.greenRatio) * 0.25 : 0);
            const sb = b.avgSun + (slot1ForestHeavy ? (1 - b.greenRatio) * 0.25 : 0);
            return sb - sa || b.totalScore - a.totalScore;
          })[0];
        break;
      }
      case 'cool': {
        if (!ctx.hasDirectSun || ctx.effectivePreference !== 'shade') break;
        const maxSelShade = Math.max(...selected.map((s) => 1 - s.avgSun));
        pick = pool
          .filter(
            (c) => passesQuality(c, 1.35) && 100 - c.sunPct >= 35 && 1 - c.avgSun >= maxSelShade + 0.06
          )
          .sort((a, b) => b.avgSun < a.avgSun ? -1 : b.avgSun > a.avgSun ? 1 : b.greenRatio - a.greenRatio)[0];
        break;
      }
      case 'green': {
        const minGreen = isP2P ? 15 : 18;
        const greenMaxDrop = ctx.hasDirectSun && ctx.weather.feelsLike <= 12 ? 2.4 : 1.65;
        pick = pool
          .filter(
            (c) =>
              passesQuality(c, greenMaxDrop) &&
              c.greenPct >= minGreen &&
              (first.greenPct < minGreen ||
                c.greenPct >= first.greenPct + 12 ||
                (c.forestRatio >= 0.25 && first.forestRatio < 0.1))
          )
          .sort((a, b) => b.greenRatio * 0.9 + b.totalScore - (a.greenRatio * 0.9 + a.totalScore))[0];
        break;
      }
      case 'waterfront': {
        if (ctx.isRain || ctx.isColdWindy || ctx.weather.wind >= 25) break;
        if (selected.some((s) => s.waterfrontPct >= 20)) break;
        pick = pool
          .filter(
            (c) =>
              passesQuality(c, 1.05) &&
              c.waterfrontPct >= 20 &&
              c.totalLen * c.waterfrontRatio >= 180
          )
          .sort((a, b) => b.waterfrontRatio * 1.2 + b.totalScore - (a.waterfrontRatio * 1.2 + a.totalScore))[0];
        break;
      }
      case 'flat': {
        if (!ctx.hasRelief) break;
        const refGain = Math.max(...selected.map((s) => s.elevationGainM));
        const minRef = isP2P ? 25 : 30;
        if (refGain < minRef) break;
        pick = pool
          .filter(
            (c) =>
              passesQuality(c, 0.95) &&
              c.elevationGainM <= Math.min(30, refGain * 0.55) &&
              refGain - c.elevationGainM >= 18
          )
          .sort((a, b) => a.elevationGainM - b.elevationGainM || b.totalScore - a.totalScore)[0];
        break;
      }
      case 'wind-sheltered': {
        if (ctx.weather.wind < windThreshold) break;
        const minSelExp = Math.min(...selected.map((s) => s.windExposureRatio));
        pick = pool
          .filter(
            (c) =>
              passesQuality(c, 1.05) &&
              c.waterfrontPct < 10 &&
              c.windExposureRatio <= 0.42 &&
              (!selected.some((s) => s.shelteredFromWind) ||
                first.waterfrontPct >= 15 ||
                minSelExp - c.windExposureRatio >= 0.08)
          )
          .sort(
            (a, b) =>
              -a.windExposureRatio * 2.5 + a.totalScore - (-b.windExposureRatio * 2.5 + b.totalScore)
          )[0];
        break;
      }
      case 'direct': {
        pick = pool
          .filter(
            (c) =>
              passesQuality(c, 1.8, true) &&
              (c.totalLen <= first.totalLen * 0.9 || first.durationMin - c.durationMin >= 3)
          )
          .sort((a, b) => a.totalLen - b.totalLen || b.totalScore - a.totalScore)[0];
        break;
      }
      default:
        break;
    }

    if (pick) {
      pick.slotRole = role;
      selected.push(pick);
      specialistPicks++;
    }
  }

  for (const cand of ranked) {
    if (selected.length >= 4) break;
    if (selected.includes(cand)) continue;
    const thresh = selected.length >= 3 && !isP2P ? 0.5 : baseJaccard;
    if (isDistinct(cand, thresh)) {
      cand.slotRole = 'filler';
      selected.push(cand);
    }
  }
  if (selected.length < 3) {
    for (const cand of ranked) {
      if (selected.length >= 3) break;
      if (selected.includes(cand)) continue;
      if (isDistinct(cand, relaxedJaccard)) {
        cand.slotRole = 'filler';
        selected.push(cand);
      }
    }
  }

  // Keep primary at slot 0 and order slots 2..N by real quality (totalScore) descending
  if (selected.length > 2) {
    const rest = selected.slice(1).sort((a, b) => b.totalScore - a.totalScore);
    return [selected[0], ...rest];
  }

  return selected;
}

function resolveRouteBadges(
  selected: ScoredLoop[],
  ctx: {
    mode: RouteMode;
    hasDirectSun: boolean;
    effectivePreference: 'sun' | 'shade';
    weather: SolarWeatherState;
    isRain: boolean;
    isColdWindy: boolean;
  }
): (string | undefined)[] {
  if (selected.length === 0) return [];
  const badges: (string | undefined)[] = new Array(selected.length).fill(undefined);
  const used = new Set<string>();
  const take = (idx: number, label: string | undefined): boolean => {
    if (!label || used.has(label)) return false;
    badges[idx] = label;
    used.add(label);
    return true;
  };
  const greenLabelFor = (l: ScoredLoop) =>
    l.forestRatio >= 0.12 || l.passedSpots.some((s) => s.type === 'forest')
      ? 'Parcs & bois'
      : 'Parcs & jardins';

  // Pass 1: Lock verified specialist badges on slots 2..N
  for (let i = 1; i < selected.length; i++) {
    const l = selected[i];
    if (l.isOutAndBack && take(i, 'Aller-retour')) continue;
    switch (l.slotRole) {
      case 'sun':
        take(i, 'Max soleil');
        break;
      case 'cool':
        take(i, 'Max fraîcheur');
        break;
      case 'green':
        take(i, greenLabelFor(l)) || take(i, 'Nature & parcs');
        break;
      case 'waterfront':
        take(i, 'Bord de l’eau');
        break;
      case 'flat':
        take(i, l.elevationGainM < 15 ? 'Sans dénivelé' : 'Dénivelé doux');
        break;
      case 'wind-sheltered':
        take(i, 'Abrité du vent');
        break;
      case 'direct':
        take(i, 'Plus direct');
        break;
      case 'stop':
        take(i, 'Avec arrêt');
        break;
      default:
        break;
    }
  }

  // Pass 2: Resolve Slot 1 (primary) without colliding with locked specialist labels
  const first = selected[0];
  const maxSun = Math.max(...selected.map((l) => l.sunPct));
  const minSun = Math.min(...selected.map((l) => l.sunPct));
  if (first.isOutAndBack) {
    take(0, 'Aller-retour');
  } else if (ctx.isRain) {
    take(0, 'Abrité');
  } else if (ctx.hasDirectSun && ctx.effectivePreference === 'shade') {
    if (first.greenPct >= 28 && take(0, greenLabelFor(first))) {
      // locked
    } else if (first.sunPct === minSun && take(0, 'Max fraîcheur')) {
      // locked
    } else {
      take(0, 'Ombre & fraîcheur');
    }
  } else if (ctx.hasDirectSun) {
    if (first.sunPct === maxSun && first.sunPct >= 30 && first.greenPct >= 22 && take(0, 'Soleil & parcs')) {
      // locked
    } else if (first.sunPct === maxSun && first.sunPct >= 25 && take(0, 'Max soleil')) {
      // locked
    } else if (first.waterfrontPct >= 25 && !ctx.isColdWindy && take(0, 'Bord de l’eau')) {
      // locked
    } else if (first.greenPct >= 30 && take(0, greenLabelFor(first))) {
      // locked
    } else {
      take(
        0,
        ctx.weather.skyCondition === 'sunny' ? 'Soleil & agréable' : 'Éclaircies & agréable'
      ) || take(0, 'Équilibré');
    }
  } else {
    if (first.greenPct >= 25 && take(0, greenLabelFor(first))) {
      // locked
    } else if (first.waterfrontPct >= 25 && !ctx.isColdWindy && take(0, 'Bord de l’eau')) {
      // locked
    } else if (first.shelteredFromWind && take(0, 'Abrité du vent')) {
      // locked
    } else {
      take(0, 'Plus agréable');
    }
  }

  // Pass 3: Resolve remaining filler slots (never duplicate a badge)
  for (let i = 1; i < selected.length; i++) {
    if (badges[i]) continue;
    const l = selected[i];
    if (l.isOutAndBack && take(i, 'Aller-retour')) continue;
    if (l.greenPct + l.waterfrontPct >= 25 && take(i, 'Plein air')) continue;
    if (l.pleasantPct >= 82 && l.busyPct <= 5 && take(i, 'Rues calmes')) continue;
    if (ctx.mode === 'point-to-point') {
      take(i, 'Variante');
    } else {
      take(i, 'Découverte');
    }
  }

  return badges;
}
