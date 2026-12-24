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
// 8x synchronous slices and starve /api/config, /api/buildings or /api/geocode.
// Aborted queued requests exit immediately in <1ms without holding the compute slot.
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

export interface NetworkDataset {
  meta: DatasetMeta;
  nodes: Record<string, [number, number, number, number]>;
  ways: RawWay[];
  plazas: RawSpot[];
  parks: RawSpot[];
  stops?: RawStop[];
  woods?: RawWood[];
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
  nodeIdx: number;
}

interface EvaluatedSpot extends AnchoredSpot {
  distFromStart: number;
  sunPct: number;
  sunRatio: number;
  angle: number;
}

interface AnchoredStop extends RawStop {
  nodeIdx: number;
}

interface EvaluatedStop extends AnchoredStop {
  distFromStart: number;
  sunPct: number;
  sunRatio: number;
  angle: number;
  openStatus: OpenStatus;
  detourMeters?: number;
}

interface CandidateAnchor {
  nodeIdx: number;
  name: string | null;
  kind: string;
  sunRatio: number;
  dist: number;
  angle: number;
  score: number;
  q?: number;
}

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
  shelteredFromWind: boolean;
  busyPct: number;
  overlapPct: number;
  passedSpots: EvaluatedSpot[];
  highlights: string[];
  stop: (EvaluatedStop & { detourMeters: number }) | null;
  segments: RouteSegment[];
  totalScore: number;
}

const WALK_SPEED_MPS = 4500 / 3600;

/** Smaller networks, relative to the largest one, are fragments that cannot hold a walk */
const MIN_COMPONENT_SHARE = 0.1;

/** Accepted loop length, relative to the target */
const LENGTH_WINDOW = [0.72, 1.32] as const;
const LOOSE_LENGTH_WINDOW = [0.5, 1.9] as const;
/** Short walks always accept this much around the target: « ~ 10 min » covers 5 to 15 min */
const LENGTH_TOLERANCE_MIN = 5;

const NODE_GRID_CELL = 50;

const HIGHWAY_PLEASANTNESS: Record<string, number> = {
  pedestrian: 0.94,
  living_street: 0.9,
  footway: 0.82,
  path: 0.82,
  track: 0.88,
  steps: 0.72,
  residential: 0.76,
  unclassified: 0.66,
  cycleway: 0.64,
  service: 0.45,
  tertiary: 0.36,
  secondary: 0.16,
  primary: 0.1,
};

const BUSY_HIGHWAYS = new Set(['primary', 'secondary']);

const STOP_META: Record<Exclude<StopCategory, 'none'>, { label: string; icon: string }> = {
  cafe: { label: 'Café', icon: '☕' },
  restaurant: { label: 'Restaurant', icon: '🍽️' },
  bakery: { label: 'Boulangerie', icon: '🥐' },
  bar: { label: 'Bar', icon: '🍷' },
  park: { label: 'Parc', icon: '🌳' },
};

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

export class WalkRouter {
  readonly meta: DatasetMeta;
  private readonly shadowEngine: ShadowEngine;
  private readonly spots: RawSpot[] = [];
  private readonly rawStops: RawStop[];
  private nodes: CoreNode[] = [];
  private edges: CoreEdge[] = [];
  private adj: AdjItem[][] = [];
  private nodeGrid = new Map<number, number[]>();
  private anchoredSpots: AnchoredSpot[] = [];
  private anchoredStops: AnchoredStop[] = [];
  private readonly sunCache = new Map<
    string,
    { sunRatio: Float32Array; edgeSampleBits: (Uint8Array | undefined)[]; edgeSampleSides: (Uint8Array | undefined)[] }
  >();

  constructor(networkData: NetworkDataset, shadowEngine: ShadowEngine) {
    this.meta = networkData.meta;
    this.shadowEngine = shadowEngine;
    this.rawStops = networkData.stops ?? [];

    const seenSpotName = new Set<string>();
    for (const s of [...(networkData.plazas ?? []), ...(networkData.parks ?? [])]) {
      if (s.name) {
        const k = s.name.toLowerCase().trim();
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

      const mid = pts[Math.floor(pts.length / 2)];
      const { pleasantness, spotTag, isWaterfront, isPlazaEdge, isForestEdge, isParkEdge } =
        this.computeBasePleasantness(hw, name, isArea, mid[0], mid[1]);

      let maxGrade = 0;
      if (this.shadowEngine.hasRelief && this.shadowEngine.elevation && len >= 10) {
        const elev = this.shadowEngine.elevation;
        const zStart = elev.sampleXY(pts[0][0], pts[0][1]);
        const zEnd = elev.sampleXY(pts[pts.length - 1][0], pts[pts.length - 1][1]);
        maxGrade = Math.abs(zEnd - zStart) / Math.max(15, len);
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
        maxGrade,
        midX: mid[0],
        midY: mid[1],
        samples: this.precomputeSamples(pts, len),
      });
      const au = rawAdj.get(u) ?? [];
      au.push(id);
      rawAdj.set(u, au);
      const av = rawAdj.get(v) ?? [];
      av.push(id);
      rawAdj.set(v, av);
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

    // Connected components. Neighboring tiles built from different sources do not share node ids, so
    // the area can split into several large networks: keep them all, drop only isolated fragments.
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
      if (nids.length < largest * MIN_COMPONENT_SHARE) return;
      for (const nid of nids) compOf.set(nid, comp);
    });

    // 2-core pruning (eliminate dead ends)
    const deg = new Map<number, number>();
    const aliveEdge = new Uint8Array(rawEdges.length);
    for (const e of rawEdges) {
      if (compOf.has(e.u) && compOf.has(e.v) && e.u !== e.v) {
        aliveEdge[e.id] = 1;
        deg.set(e.u, (deg.get(e.u) ?? 0) + 1);
        deg.set(e.v, (deg.get(e.v) ?? 0) + 1);
      }
    }

    const pruneQueue: number[] = [];
    for (const [nid, d] of deg.entries()) {
      if (d <= 1) pruneQueue.push(nid);
    }
    const prunedNodes = new Set<number>();
    while (pruneQueue.length > 0) {
      const nid = pruneQueue.pop()!;
      if (prunedNodes.has(nid)) continue;
      prunedNodes.add(nid);
      for (const eid of rawAdj.get(nid) ?? []) {
        if (!aliveEdge[eid]) continue;
        aliveEdge[eid] = 0;
        const e = rawEdges[eid];
        const other = e.u === nid ? e.v : e.u;
        const nd = (deg.get(other) ?? 0) - 1;
        deg.set(other, nd);
        if (nd <= 1 && !prunedNodes.has(other)) pruneQueue.push(other);
      }
    }

    const coreNodes: CoreNode[] = [];
    const osmToIdx = new Map<number, number>();
    for (const [nid, comp] of compOf) {
      if (prunedNodes.has(nid) || (deg.get(nid) ?? 0) < 2) continue;
      const idx = coreNodes.length;
      osmToIdx.set(nid, idx);
      const c = rawNodes[nid];
      coreNodes.push({ idx, comp, osmId: nid, x: c[0], y: c[1], lon: c[2], lat: c[3] });
    }

    const coreEdges: CoreEdge[] = [];
    const adj: AdjItem[][] = Array.from({ length: coreNodes.length }, () => []);
    for (const e of rawEdges) {
      if (!aliveEdge[e.id]) continue;
      const u = osmToIdx.get(e.u);
      const v = osmToIdx.get(e.v);
      if (u === undefined || v === undefined || u === v) continue;
      const eid = coreEdges.length;
      coreEdges.push({ ...e, id: eid, u, v });
      adj[u].push({ to: v, eid, dir: 1 });
      adj[v].push({ to: u, eid, dir: -1 });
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
    this.anchoredSpots = this.anchorSpots();
    this.anchoredStops = this.anchorStops();

    console.log(
      `[Router] 2-core graph ready: ${coreNodes.length} junctions, ${coreEdges.length} edges ` +
        `(pruned ${prunedNodes.size} dead ends), ${this.anchoredSpots.length} spots, ${this.anchoredStops.length} stops.`
    );
  }

  private precomputeSamples(pts: [number, number, number, number][], len: number): EdgeSample[] {
    const count = Math.max(1, Math.min(10, Math.ceil(len / 18)));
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
    mx: number,
    my: number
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
    const lname = (name ?? '').toLowerCase();

    const waterfrontPattern =
      /^(quai |berges |promenade |esplanade |passeio |ribeira |lungomare |malecón |paseo marítimo |chemin de halage|bords? de |rive |voie sur berge|towpath|canal |marina|jetée|digue)|\b(waterfront|embankment|riverside|seafront|lakeside|front de mer|corniche|chemin de halage|towpath)\b/i;

    if (
      waterfrontPattern.test(lname) &&
      hw !== 'primary' &&
      hw !== 'secondary' &&
      hw !== 'tertiary'
    ) {
      score = Math.max(score, 0.98);
      isWaterfront = true;
      spotTag = name || 'Bord de l’eau';
    }

    const plazaOrParkPattern =
      /^(place |esplanade |square |jardin |parc |plaza |praça |praca |piazza |platz |parque |jardim |giardino |park |garden )/i;

    if (
      plazaOrParkPattern.test(lname) &&
      hw !== 'primary' &&
      hw !== 'secondary'
    ) {
      score = Math.max(score, 0.96);
      isPlazaEdge = true;
      if (/^(jardin |parc |parque |jardim |giardino |park |garden )/i.test(lname)) {
        isParkEdge = true;
      }
      spotTag = name;
    }

    if (isArea && hw === 'pedestrian') {
      score = Math.max(score, 0.96);
      isPlazaEdge = true;
    }

    const wood = this.shadowEngine.isInsideWood(mx, my);
    if (wood) {
      isForestEdge = true;
      if (!BUSY_HIGHWAYS.has(hw)) {
        score = Math.max(score, 0.95);
        if (!spotTag && wood.name) spotTag = wood.name;
      }
    }

    for (let i = 0; i < this.spots.length; i++) {
      const sp = this.spots[i];
      const d = Math.hypot(mx - sp.xy[0], my - sp.xy[1]);
      if (d <= sp.radius + 18) {
        if (!BUSY_HIGHWAYS.has(hw)) {
          score = Math.max(score, sp.type === 'park' || sp.type === 'forest' ? 0.97 : 0.96);
          if (sp.type === 'park') isParkEdge = true;
          else if (sp.type === 'forest') isForestEdge = true;
          else isPlazaEdge = true;
          if (!spotTag && sp.name) spotTag = sp.name;
        }
        break;
      }
    }

    if (lname.startsWith('cours ') && (hw === 'primary' || hw === 'secondary' || hw === 'tertiary')) {
      score = Math.min(score, 0.22);
    }

    return { pleasantness: score, spotTag, isWaterfront, isPlazaEdge, isForestEdge, isParkEdge };
  }

  private anchorSpots(): AnchoredSpot[] {
    const all: RawSpot[] = this.spots
      .filter((s) => s.name && s.radius >= 18 && !/^cour /i.test(s.name))
      .sort((a, b) => b.radius - a.radius);

    const seen = new Set<string>();
    const result: AnchoredSpot[] = [];
    for (const s of all) {
      if (!s.name) continue;
      const k = s.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (seen.has(k)) continue;
      seen.add(k);
      const snapRadius = Math.max(115, Math.min(240, Math.round(s.radius * 0.95)));
      const nodeIdx = this.findNearestNode(s.xy[0], s.xy[1], snapRadius);
      if (nodeIdx === -1) continue;
      result.push({ ...s, name: s.name, nodeIdx });
    }
    return result;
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

  findNearestNode(x: number, y: number, maxDist = 250): number {
    const cx0 = Math.floor(x / NODE_GRID_CELL);
    const cy0 = Math.floor(y / NODE_GRID_CELL);
    const maxCells = Math.ceil(maxDist / NODE_GRID_CELL) + 1;
    let best = -1;
    let bestD2 = maxDist * maxDist;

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
            const d2 = (n.x - x) * (n.x - x) + (n.y - y) * (n.y - y);
            if (d2 < bestD2) {
              bestD2 = d2;
              best = idx;
            }
          }
        }
      }
    }
    return best;
  }

  private evaluateSingleEdgeSun(
    e: CoreEdge,
    sun: SunPosition,
    month1to12: number
  ): { ratio: number; bits: Uint8Array; sides: Uint8Array } {
    const bits = new Uint8Array(e.samples.length);
    const sides = new Uint8Array(e.samples.length);
    let transSum = 0;
    const hwWidth = e.isPlazaEdge || e.isWaterfront ? 5.5 : e.hw === 'pedestrian' ? 4.0 : 3.2;
    for (let k = 0; k < e.samples.length; k++) {
      const pt = e.samples[k];
      const res = this.shadowEngine.evaluateStreetPointSun(pt.x, pt.y, pt.tx, pt.ty, sun, hwWidth, month1to12);
      transSum += res.transmission;
      if (res.inSun) bits[k] = 1;
      sides[k] = encodeSunnySide(res.sunnySide);
    }
    return {
      ratio: transSum / e.samples.length,
      bits,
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
  ) {
    const useSun = sun.isDay && hasDirectSun;
    if (!useSun) {
      const sunRatio = new Float32Array(this.edges.length);
      sunRatio.fill(-1);
      const edgeSampleBits: (Uint8Array | undefined)[] = new Array(this.edges.length);
      const edgeSampleSides: (Uint8Array | undefined)[] = new Array(this.edges.length);
      const r2 = radius * radius;
      const sx = startNode.x;
      const sy = startNode.y;
      for (let i = 0; i < this.edges.length; i++) {
        const e = this.edges[i];
        const d2 = (e.midX - sx) * (e.midX - sx) + (e.midY - sy) * (e.midY - sy);
        if (d2 <= r2) sunRatio[i] = 0;
      }
      return { sunRatio, edgeSampleBits, edgeSampleSides };
    }

    const bucketX = Math.round(startNode.x / 150);
    const bucketY = Math.round(startNode.y / 150);
    const bucketR = Math.ceil(radius / 250);
    const key = `${month1to12}_${Math.round(sun.altitudeDeg * 4)}_${Math.round(sun.azimuthDeg * 2)}_${bucketX}_${bucketY}_${bucketR}`;
    const cached = this.sunCache.get(key);
    if (cached) return cached;

    const sunRatio = new Float32Array(this.edges.length);
    sunRatio.fill(-1);
    const edgeSampleBits: (Uint8Array | undefined)[] = new Array(this.edges.length);
    const edgeSampleSides: (Uint8Array | undefined)[] = new Array(this.edges.length);

    // Pad evaluation radius around quantized bucket center so any point in the bucket stays covered
    const evalR = bucketR * 250 + 120;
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
      edgeSampleBits[i] = res.bits;
      edgeSampleSides[i] = res.sides;
    }

    const result = { sunRatio, edgeSampleBits, edgeSampleSides };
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
    }
  ): number {
    const shadeOrSunPen = !opts.hasDirectSun
      ? 1
      : opts.effectivePreference === 'shade'
        ? 1 + sr * opts.sunWeight
        : 1 + (1 - sr) * opts.sunWeight;

    const pleasantPen = 1 + (1 - e.pleasantness) * opts.calmWeight;
    const busyExtra = e.isBusy ? opts.busyMult : 1.0;

    let envMult = 1.0;
    if (e.isWaterfront) {
      if (opts.isRain) {
        envMult = 1.18;
      } else if (opts.isColdWindy) {
        envMult = 1.32 + 0.25 * computeWindAlignment(e, opts.windDirDeg);
      } else if (opts.effectivePreference === 'shade' && opts.hasDirectSun && sr > 0.6) {
        envMult = 1.16;
      } else {
        envMult = opts.waterfrontBonus;
      }
    } else if (e.isForestEdge || e.isParkEdge) {
      envMult = opts.greenBonus ?? (opts.effectivePreference === 'shade' ? 0.66 : 0.78);
    } else if (e.isPlazaEdge) {
      if (opts.isRain) envMult = 0.88;
      else if (opts.effectivePreference === 'shade' && opts.hasDirectSun && sr > 0.6) envMult = 1.18;
      else envMult = opts.plazaBonus;
    }

    const slopeMult =
      e.maxGrade > 0.15 ? 1.3 + (e.maxGrade - 0.15) * 10 : e.maxGrade > 0.1 ? 1 + (e.maxGrade - 0.1) * 6 : 1;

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
    for (let p = 1; p < pts.length; p++) {
      const frac = (p - 0.5) / (pts.length - 1);
      const sIdx = Math.min(numSamples - 1, Math.floor((forward ? frac : 1 - frac) * numSamples));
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
    const edgeBucketMemo = new Map<string, { ratio: number; bits: Uint8Array; sides: Uint8Array }>();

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
    const sunScale = 0.35 + 0.65 * sunshineFactor;
    const isRain = weather.skyCondition === 'rain';
    const isColdWindy = weather.wind >= 22 && weather.feelsLike < 14;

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

        let ev: { ratio: number; bits: Uint8Array; sides: Uint8Array };
        if (!bucketSun.isDay) {
          ev = {
            ratio: 0,
            bits: new Uint8Array(edge.samples.length),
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

        sunLen += edge.len * ev.ratio;
        if (!(edge.isParkEdge || edge.isForestEdge)) {
          nonGreenSunLen += edge.len * ev.ratio;
        }
        cumDist += edge.len;
        this.appendEdgeToSegments(segments, edge, forward, ev.bits, ev.sides, bucketSun.isDay);
      }

      const avgSun = cand.totalLen > 0 ? sunLen / cand.totalLen : 0;
      const sunPct = Math.round(avgSun * sunshineFactor * 100);
      const sunOutsideGreenPct =
        cand.totalLen > 0
          ? Math.min(
              Math.max(0, 100 - cand.greenPct),
              Math.round((nonGreenSunLen / cand.totalLen) * sunshineFactor * 100)
            )
          : 0;
      const prefRatio = effectivePreference === 'shade' ? 1 - avgSun : avgSun;

      let totalScore: number;
      if (isLoopMode) {
        const sunTerm = prefRatio * (1.2 + sunPriority * 2.2) * sunScale;
        const pleasantTerm = cand.avgPleasant * (2.0 - sunPriority * 0.5);
        const natureTerm =
          Math.min(0.62, cand.greenRatio) * (effectivePreference === 'shade' ? 0.95 : 0.65) +
          (!isRain && !isColdWindy
            ? Math.min(0.5, cand.waterfrontRatio) * (effectivePreference === 'shade' ? 0.45 : 0.55)
            : 0);
        const spotScoreSum = cand.passedSpots.reduce(
          (acc, s) => acc + (s.type === 'park' || s.type === 'forest' || s.type === 'quai' ? 0.26 : 0.18),
          0
        );
        const spotBonus = Math.min(
          0.85,
          spotScoreSum + (!isRain && !isColdWindy && cand.passedSpots.some((s) => s.type === 'quai') ? 0.16 : 0)
        );
        const shapeTerm = Math.min(0.65, cand.compactness) * 0.85;
        const stopSunRatio = cand.stop ? (effectivePreference === 'shade' ? 1 - cand.stop.sunRatio : cand.stop.sunRatio) : 0;
        const stopOpenBoost = cand.stop?.openStatus === 'open' ? 0.35 : 0;
        const stopBonus = activeStopType
          ? cand.stop
            ? 0.75 + stopSunRatio * 0.45 + stopOpenBoost
            : -0.9
          : 0;
        totalScore =
          sunTerm +
          pleasantTerm +
          natureTerm +
          spotBonus +
          shapeTerm +
          cand.distAccuracy * 0.55 +
          stopBonus -
          cand.busyRatio * 2.2 -
          cand.overlapRatio * 3.0;
      } else {
        const detourPenalty = Math.max(0, cand.totalLen / Math.max(1, baseDirectLen) - 1) * 1.5;
        const natureTerm =
          Math.min(0.5, cand.greenRatio) * (effectivePreference === 'shade' ? 0.65 : 0.35) +
          (!isRain && !isColdWindy ? Math.min(0.4, cand.waterfrontRatio) * 0.35 : 0);
        const stopSunRatio = cand.stop ? (effectivePreference === 'shade' ? 1 - cand.stop.sunRatio : cand.stop.sunRatio) : 0;
        const stopOpenBoost = cand.stop?.openStatus === 'open' ? 0.35 : 0;
        const stopBonus = activeStopType ? (cand.stop ? 0.8 + stopSunRatio * 0.4 + stopOpenBoost : -0.6) : 0;
        totalScore =
          prefRatio * (1.5 + sunPriority * 2.0) * sunScale +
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
    maxCost = Infinity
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
      const neighbors = this.adj[u];
      for (let i = 0; i < neighbors.length; i++) {
        const { to: v, eid } = neighbors[i];
        if (eid === peid) continue;
        const base = edgeCost[eid];
        if (base >= 1e9) continue;

        let step = base;
        if (usedEdgeSet && usedEdgeSet.has(eid)) step *= 18;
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
    const month1to12 = startDate.getUTCMonth() + 1;
    const sunshineFactor = hasDirectSun ? weather.sunshineFactor : 0;
    const sunScale = hasDirectSun ? 0.35 + 0.65 * sunshineFactor : 0;

    const [sx, sy] = this.toLocal(startLon, startLat);
    const startIdx = this.findNearestNode(sx, sy, 320);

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
    const searchRadius = Math.min(2500, Math.max(950, targetDist * 0.65));

    const { sunRatio, edgeSampleBits, edgeSampleSides } = await this.evaluateEdgeSun(
      startNode,
      searchRadius,
      sun,
      hasDirectSun,
      month1to12,
      signal
    );

    const edgeCost = new Float64Array(this.edges.length);
    const sunWeight = hasDirectSun ? (0.7 + sunPriority * 2.1) * sunScale : 0;
    const calmWeight = hasDirectSun ? (1.9 - sunPriority * 0.6 * sunScale) * 2.2 : 2.1 * 2.2;

    for (let i = 0; i < this.edges.length; i++) {
      const e = this.edges[i];
      const sr = sunRatio[i];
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
        waterfrontBonus: 0.7,
        plazaBonus: 0.78,
      });
    }

    const evaluatedSpots: EvaluatedSpot[] = [];
    for (const sp of this.anchoredSpots) {
      if (this.nodes[sp.nodeIdx].comp !== startNode.comp) continue;
      const dist = Math.hypot(sp.xy[0] - startNode.x, sp.xy[1] - startNode.y);
      if (dist > searchRadius) continue;
      const spSun = hasDirectSun
        ? this.shadowEngine.evaluateSpotSun(sp.xy[0], sp.xy[1], sp.radius, sun, month1to12) * sunshineFactor
        : 0;
      evaluatedSpots.push({
        ...sp,
        distFromStart: Math.round(dist),
        sunPct: hasDirectSun ? Math.round(spSun * 100) : 0,
        sunRatio: spSun,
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
        const stSun = hasDirectSun
          ? this.shadowEngine.evaluateSpotSun(st.xy[0], st.xy[1], radius, sun, month1to12) * sunshineFactor
          : 0;
        const arrivalDate = new Date(startDate.getTime() + (dist / WALK_SPEED_MPS) * 1000);
        const openStatus =
          st.category === 'park' && !st.hours ? 'unknown' : evaluateOpeningHours(st.hours, arrivalDate, timeZone);
        rawEvaluatedStops.push({
          ...st,
          distFromStart: Math.round(dist),
          sunPct: hasDirectSun ? Math.round(stSun * 100) : 0,
          sunRatio: stSun,
          angle: Math.atan2(st.xy[1] - startNode.y, st.xy[0] - startNode.x),
          openStatus,
        });
      }
    }
    const nonClosedStops = rawEvaluatedStops.filter((s) => s.openStatus !== 'closed');
    const evaluatedStops = nonClosedStops.length > 0 ? nonClosedStops : rawEvaluatedStops;

    const minAnchorDist = Math.max(180, targetDist * 0.16);
    const minScenicDist = Math.max(100, targetDist * 0.11);
    const maxAnchorDist = Math.min(searchRadius * 0.85, targetDist * 0.43);

    const anchors: CandidateAnchor[] = [];
    const seenAnchorNode = new Set<number>();

    const scoreSpotAnchor = (s: EvaluatedSpot): number => {
      const prefRatio = effectivePreference === 'shade' ? 1 - s.sunRatio : s.sunRatio;
      const isGreen = s.type === 'park' || s.type === 'forest';
      const greenWeight = isGreen
        ? (effectivePreference === 'shade' ? 0.42 : 0.26) +
          (s.radius >= 60 ? 0.16 : 0) +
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
      const plazaWeight = s.type === 'plaza' ? 0.12 : 0;
      return (
        (s.curated ? 0.25 : 0) +
        (hasDirectSun ? prefRatio * (0.45 + 0.4 * sunPriority) : 0) +
        greenWeight +
        quaiWeight +
        plazaWeight
      );
    };

    const pushSpotAnchor = (s: EvaluatedSpot) => {
      if (seenAnchorNode.has(s.nodeIdx)) return;
      seenAnchorNode.add(s.nodeIdx);
      const prefSun = effectivePreference === 'shade' ? 1 - s.sunRatio : s.sunRatio;
      const isGreen = s.type === 'park' || s.type === 'forest';
      anchors.push({
        nodeIdx: s.nodeIdx,
        name: s.name,
        kind: s.type,
        sunRatio: s.sunRatio,
        dist: s.distFromStart,
        angle: s.angle,
        score:
          (s.curated ? 1.3 : 1.0) +
          (hasDirectSun ? prefSun : 0) +
          ((isRain || isColdWindy) && s.type === 'quai' ? -0.35 : s.type === 'quai' ? 0.22 : 0) +
          (isGreen ? (effectivePreference === 'shade' ? 0.42 : 0.26) + (s.radius >= 60 ? 0.14 : 0) : 0),
      });
    };

    // Guarantee scenic parks/forests & fair-weather waterfronts enter the anchor pool before plazas can crowd them out
    const scenicGreenSpots = evaluatedSpots
      .filter((s) => (s.type === 'park' || s.type === 'forest') && s.distFromStart >= minScenicDist && s.distFromStart <= maxAnchorDist)
      .sort((a, b) => scoreSpotAnchor(b) - scoreSpotAnchor(a));
    for (const s of scenicGreenSpots.slice(0, 3)) {
      pushSpotAnchor(s);
    }

    if (!isRain && !isColdWindy) {
      const scenicQuaiSpots = evaluatedSpots
        .filter((s) => s.type === 'quai' && s.distFromStart >= minScenicDist && s.distFromStart <= maxAnchorDist)
        .sort((a, b) => scoreSpotAnchor(b) - scoreSpotAnchor(a));
      for (const s of scenicQuaiSpots.slice(0, 2)) {
        pushSpotAnchor(s);
      }
    }

    const spotCandidates = evaluatedSpots
      .filter((s) => {
        const minD = s.type === 'park' || s.type === 'forest' || s.type === 'quai' ? minScenicDist : minAnchorDist;
        return s.distFromStart >= minD && s.distFromStart <= maxAnchorDist;
      })
      .sort((a, b) => scoreSpotAnchor(b) - scoreSpotAnchor(a));

    for (const s of spotCandidates.slice(0, 14)) {
      pushSpotAnchor(s);
    }

    if (activeStopType) {
      const stopCandidates = evaluatedStops
        .filter((st) => st.distFromStart >= minAnchorDist && st.distFromStart <= maxAnchorDist)
        .sort((a, b) => {
          const outdoorBiasA = isRain || isColdWindy ? (a.outdoor ? -0.15 : 0.2) : a.outdoor ? 0.28 : 0;
          const outdoorBiasB = isRain || isColdWindy ? (b.outdoor ? -0.15 : 0.2) : b.outdoor ? 0.28 : 0;
          const openA = a.openStatus === 'open' ? 0.35 : 0;
          const openB = b.openStatus === 'open' ? 0.35 : 0;
          const prefA = effectivePreference === 'shade' ? 1 - a.sunRatio : a.sunRatio;
          const prefB = effectivePreference === 'shade' ? 1 - b.sunRatio : b.sunRatio;
          return (hasDirectSun ? prefB : 0) + outdoorBiasB + openB - ((hasDirectSun ? prefA : 0) + outdoorBiasA + openA);
        });
      for (const st of stopCandidates.slice(0, 8)) {
        if (seenAnchorNode.has(st.nodeIdx)) continue;
        seenAnchorNode.add(st.nodeIdx);
        const prefSun = effectivePreference === 'shade' ? 1 - st.sunRatio : st.sunRatio;
        anchors.push({
          nodeIdx: st.nodeIdx,
          name: st.name,
          kind: st.category,
          sunRatio: st.sunRatio,
          dist: st.distFromStart,
          angle: st.angle,
          score:
            1.35 +
            (hasDirectSun ? prefSun : 0) +
            (st.openStatus === 'open' ? 0.35 : 0) +
            (isRain || isColdWindy ? (st.outdoor ? -0.1 : 0.2) : st.outdoor ? 0.25 : 0),
        });
      }
    }

    const sectors: (CandidateAnchor | null)[] = Array.from({ length: 8 }, () => null);
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      if (n.comp !== startNode.comp) continue;
      const dist = Math.hypot(n.x - startNode.x, n.y - startNode.y);
      if (dist < targetDist * 0.22 || dist > targetDist * 0.39) continue;
      const adjList = this.adj[i];
      let sunSum = 0;
      let plSum = 0;
      let cnt = 0;
      for (const a of adjList) {
        if (sunRatio[a.eid] < 0) continue;
        sunSum += sunRatio[a.eid];
        plSum += this.edges[a.eid].pleasantness;
        cnt++;
      }
      if (cnt === 0) continue;
      const avgSun = sunSum / cnt;
      const prefSun = effectivePreference === 'shade' ? 1 - avgSun : avgSun;
      const avgPl = plSum / cnt;
      const q = (hasDirectSun ? prefSun * (0.5 + 0.5 * sunPriority) * sunScale : 0) + avgPl * 0.6;
      const angle = Math.atan2(n.y - startNode.y, n.x - startNode.x);
      const sec = Math.floor(((angle + Math.PI) / (2 * Math.PI)) * 8) % 8;
      const existing = sectors[sec];
      if (!existing || q > (existing.q ?? -1)) {
        sectors[sec] = { nodeIdx: i, name: null, kind: 'junction', sunRatio: avgSun, dist, angle, score: q, q };
      }
    }
    for (const s of sectors) {
      if (s && !seenAnchorNode.has(s.nodeIdx)) {
        seenAnchorNode.add(s.nodeIdx);
        anchors.push(s);
      }
    }

    const rawCandidates: { edgeSeq: number[]; nodeSeq: number[] }[] = [];
    const topAnchors = anchors.slice(0, 18);
    const pairAttempts: { A: CandidateAnchor; B: CandidateAnchor; priority: number }[] = [];

    for (let i = 0; i < topAnchors.length; i++) {
      for (let j = i + 1; j < topAnchors.length; j++) {
        const A = topAnchors[i];
        const B = topAnchors[j];
        let dAng = Math.abs(A.angle - B.angle);
        if (dAng > Math.PI) dAng = 2 * Math.PI - dAng;
        if (dAng < 0.55 || dAng > 2.05) continue;
        const abDist = Math.hypot(
          this.nodes[A.nodeIdx].x - this.nodes[B.nodeIdx].x,
          this.nodes[A.nodeIdx].y - this.nodes[B.nodeIdx].y
        );
        const triPerim = A.dist + abDist + B.dist;
        if (triPerim < targetDist * 0.48 || triPerim > targetDist * 0.98) continue;
        pairAttempts.push({
          A,
          B,
          priority: A.score + B.score - Math.abs(triPerim * 1.25 - targetDist) / targetDist,
        });
      }
    }
    pairAttempts.sort((x, y) => y.priority - x.priority);

    let lastLoopYield = performance.now();
    for (const { A, B } of pairAttempts.slice(0, 22)) {
      if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
        await yieldToEventLoop(signal);
        lastLoopYield = performance.now();
      }
      const loop = this.buildTriangleLoop(startIdx, A.nodeIdx, B.nodeIdx, edgeCost);
      if (loop) rawCandidates.push(loop);
    }

    for (const A of topAnchors.slice(0, 12)) {
      if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
        await yieldToEventLoop(signal);
        lastLoopYield = performance.now();
      }
      if (A.dist * 2.4 < targetDist * 0.65 || A.dist * 2.1 > targetDist * 1.35) continue;
      const loop = this.buildOvalLoop(startIdx, A.nodeIdx, edgeCost);
      if (loop) rawCandidates.push(loop);
    }

    // Scenic / Nature-focused candidate pass (reuses sunRatio, zero extra raycasting)
    const scenicAnchors = anchors.filter(
      (a) => a.kind === 'park' || a.kind === 'forest' || (!isRain && !isColdWindy && a.kind === 'quai')
    );
    if (scenicAnchors.length > 0) {
      const natureEdgeCost = new Float64Array(this.edges.length);
      for (let i = 0; i < this.edges.length; i++) {
        const sr = sunRatio[i];
        if (sr < 0) {
          natureEdgeCost[i] = 1e10;
          continue;
        }
        natureEdgeCost[i] = this.computeEdgeBaseCost(this.edges[i], sr, {
          hasDirectSun,
          effectivePreference,
          sunWeight: sunWeight * 0.55,
          calmWeight,
          busyMult: 2.5,
          isRain,
          isColdWindy,
          windDirDeg: weather.windDirDeg,
          waterfrontBonus: 0.52,
          plazaBonus: 0.78,
          greenBonus: 0.48,
        });
      }

      for (const A of scenicAnchors.slice(0, 3)) {
        if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
          await yieldToEventLoop(signal);
          lastLoopYield = performance.now();
        }
        if (A.dist * 2.5 >= targetDist * 0.55 && A.dist * 1.9 <= targetDist * 1.38) {
          const loop = this.buildOvalLoop(startIdx, A.nodeIdx, natureEdgeCost);
          if (loop) rawCandidates.push(loop);
        }
      }

      const naturePairs: { A: CandidateAnchor; B: CandidateAnchor; priority: number }[] = [];
      for (const A of scenicAnchors.slice(0, 4)) {
        for (const B of anchors.slice(0, 14)) {
          if (A.nodeIdx === B.nodeIdx) continue;
          let dAng = Math.abs(A.angle - B.angle);
          if (dAng > Math.PI) dAng = 2 * Math.PI - dAng;
          if (dAng < 0.45 || dAng > 2.2) continue;
          const abDist = Math.hypot(
            this.nodes[A.nodeIdx].x - this.nodes[B.nodeIdx].x,
            this.nodes[A.nodeIdx].y - this.nodes[B.nodeIdx].y
          );
          const triPerim = A.dist + abDist + B.dist;
          if (triPerim < targetDist * 0.44 || triPerim > targetDist * 1.02) continue;
          const bIsScenic = B.kind === 'park' || B.kind === 'forest' || (!isRain && !isColdWindy && B.kind === 'quai');
          naturePairs.push({
            A,
            B,
            priority: A.score + B.score + (bIsScenic ? 0.5 : 0) - Math.abs(triPerim * 1.25 - targetDist) / targetDist,
          });
        }
      }
      naturePairs.sort((x, y) => y.priority - x.priority);
      for (const { A, B } of naturePairs.slice(0, 3)) {
        if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
          await yieldToEventLoop(signal);
          lastLoopYield = performance.now();
        }
        const loop = this.buildTriangleLoop(startIdx, A.nodeIdx, B.nodeIdx, natureEdgeCost);
        if (loop) rawCandidates.push(loop);
      }
    }

    // Sun/Shade-champion candidate pass when direct sun is available
    if (hasDirectSun) {
      const sunBoostCost = new Float64Array(this.edges.length);
      for (let i = 0; i < this.edges.length; i++) {
        const sr = sunRatio[i];
        if (sr < 0) {
          sunBoostCost[i] = 1e10;
          continue;
        }
        sunBoostCost[i] = this.computeEdgeBaseCost(this.edges[i], sr, {
          hasDirectSun,
          effectivePreference,
          sunWeight: sunWeight * 1.5,
          calmWeight: calmWeight * 0.85,
          busyMult: 2.2,
          isRain,
          isColdWindy,
          windDirDeg: weather.windDirDeg,
          waterfrontBonus: 0.72,
          plazaBonus: 0.76,
        });
      }
      const sunSortedAnchors = [...anchors].sort((a, b) => {
        const pa = effectivePreference === 'shade' ? 1 - a.sunRatio : a.sunRatio;
        const pb = effectivePreference === 'shade' ? 1 - b.sunRatio : b.sunRatio;
        return pb - pa;
      });
      let sunAttempts = 0;
      for (const A of sunSortedAnchors) {
        if (sunAttempts >= 2) break;
        if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
          await yieldToEventLoop(signal);
          lastLoopYield = performance.now();
        }
        if (A.dist * 2.4 < targetDist * 0.65 || A.dist * 2.1 > targetDist * 1.35) continue;
        const loop = this.buildOvalLoop(startIdx, A.nodeIdx, sunBoostCost);
        if (loop) {
          rawCandidates.push(loop);
          sunAttempts++;
        }
      }
      if (sunSortedAnchors.length >= 2) {
        if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
          await yieldToEventLoop(signal);
          lastLoopYield = performance.now();
        }
        for (let j = 1; j < sunSortedAnchors.length; j++) {
          const A = sunSortedAnchors[0];
          const B = sunSortedAnchors[j];
          let dAng = Math.abs(A.angle - B.angle);
          if (dAng > Math.PI) dAng = 2 * Math.PI - dAng;
          if (dAng < 0.55 || dAng > 2.05) continue;
          const abDist = Math.hypot(
            this.nodes[A.nodeIdx].x - this.nodes[B.nodeIdx].x,
            this.nodes[A.nodeIdx].y - this.nodes[B.nodeIdx].y
          );
          const triPerim = A.dist + abDist + B.dist;
          if (triPerim < targetDist * 0.48 || triPerim > targetDist * 0.98) continue;
          const loop = this.buildTriangleLoop(startIdx, A.nodeIdx, B.nodeIdx, sunBoostCost);
          if (loop) {
            rawCandidates.push(loop);
            break;
          }
        }
      }
    }

    const scoredLoops: ScoredLoop[] = [];
    // Large blocks may offer no loop near the asked length: an approximate walk beats an empty list
    const tolerance = LENGTH_TOLERANCE_MIN / durationMin;
    const lengthWindows = [
      [Math.min(LENGTH_WINDOW[0], 1 - tolerance), Math.max(LENGTH_WINDOW[1], 1 + tolerance)],
      LOOSE_LENGTH_WINDOW,
    ] as const;
    for (const lengthWindow of lengthWindows) {
      for (const cand of rawCandidates) {
        if (performance.now() - lastLoopYield >= EVENT_LOOP_SLICE_MS) {
          await yieldToEventLoop(signal);
          lastLoopYield = performance.now();
        }
        const ev = this.evaluateCandidateLoop(
          cand,
          startIdx,
          targetDist,
          lengthWindow,
          sunRatio,
          edgeSampleBits,
          edgeSampleSides,
          evaluatedSpots,
          evaluatedStops,
          sunPriority,
          activeStopType,
          weather,
          hasDirectSun,
          effectivePreference
        );
        if (ev) scoredLoops.push(ev);
      }
      if (scoredLoops.length > 0) break;
    }

    scoredLoops.sort((a, b) => b.totalScore - a.totalScore);

    let rankedLoops = scoredLoops;
    if (hasDirectSun && scoredLoops.length > 0) {
      const reEvalPool: ScoredLoop[] = [];
      const addToPool = (cand: ScoredLoop | undefined) => {
        if (cand && !reEvalPool.includes(cand)) reEvalPool.push(cand);
      };
      for (const c of scoredLoops.slice(0, 14)) addToPool(c);
      const greenTop = scoredLoops.filter((c) => c.greenRatio >= 0.18).sort((a, b) => b.greenRatio - a.greenRatio || b.totalScore - a.totalScore);
      for (const c of greenTop.slice(0, 2)) addToPool(c);
      const sunTop = [...scoredLoops].sort((a, b) => {
        const pa = effectivePreference === 'shade' ? 1 - a.avgSun : a.avgSun;
        const pb = effectivePreference === 'shade' ? 1 - b.avgSun : b.avgSun;
        return pb - pa || b.totalScore - a.totalScore;
      });
      for (const c of sunTop.slice(0, 2)) addToPool(c);
      if (!isRain && !isColdWindy) {
        const waterTop = scoredLoops
          .filter((c) => c.waterfrontRatio >= 0.15)
          .sort((a, b) => b.waterfrontRatio - a.waterfrontRatio || b.totalScore - a.totalScore);
        if (waterTop[0]) addToPool(waterTop[0]);
      }

      const topReEval = await this.rescoreWithTemporalSun(
        reEvalPool.slice(0, 19),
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
      topReEval.sort((a, b) => b.totalScore - a.totalScore);
      const reEvalSet = new Set(reEvalPool.slice(0, 19));
      const rest = scoredLoops.filter((c) => !reEvalSet.has(c));
      rankedLoops = [...topReEval, ...rest];
    }

    const isDistinctLoop = (cand: ScoredLoop, threshold = 0.46) =>
      !selected.some((prev) => computeEdgeSimilarity(cand.edgeSet, prev.edgeSet, this.edges) > threshold);

    const selected: ScoredLoop[] = [];
    if (rankedLoops.length > 0) {
      selected.push(rankedLoops[0]);
      const topScore = rankedLoops[0].totalScore;

      // Slot diversity 1: Dedicated Parks & Forests loop if a distinct strong green route exists
      const greenChamp = rankedLoops
        .filter(
          (l) =>
            !selected.includes(l) &&
            isDistinctLoop(l, 0.46) &&
            l.greenPct >= 20 &&
            (selected[0].greenPct < 20 || l.greenPct >= selected[0].greenPct + 12) &&
            l.totalScore >= topScore - 0.85
        )
        .sort((a, b) => b.greenRatio * 0.6 + b.totalScore - (a.greenRatio * 0.6 + a.totalScore))[0];
      if (greenChamp) selected.push(greenChamp);

      // Slot diversity 2: Dedicated Sun / Shade champion if not already well-represented
      if (hasDirectSun && selected.length < 3) {
        const prefOf = (l: ScoredLoop) => (effectivePreference === 'shade' ? 1 - l.avgSun : l.avgSun);
        const maxSelectedPref = Math.max(...selected.map(prefOf));
        const sunChamp = rankedLoops
          .filter(
            (l) =>
              !selected.includes(l) &&
              isDistinctLoop(l, 0.46) &&
              prefOf(l) >= maxSelectedPref + 0.07 &&
              l.totalScore >= topScore - 0.85
          )
          .sort((a, b) => prefOf(b) - prefOf(a) || b.totalScore - a.totalScore)[0];
        if (sunChamp) selected.push(sunChamp);
      }

      // Slot diversity 3: Dedicated Waterfront loop in fair weather
      if (!isRain && !isColdWindy && selected.length < 3 && !selected.some((l) => l.waterfrontPct >= 20)) {
        const waterChamp = rankedLoops
          .filter(
            (l) =>
              !selected.includes(l) &&
              isDistinctLoop(l, 0.46) &&
              l.waterfrontPct >= 20 &&
              l.totalScore >= topScore - 0.85
          )
          .sort((a, b) => b.waterfrontRatio - a.waterfrontRatio || b.totalScore - a.totalScore)[0];
        if (waterChamp) selected.push(waterChamp);
      }
    }

    for (const loop of rankedLoops) {
      if (selected.length >= 3) break;
      if (selected.includes(loop)) continue;
      if (isDistinctLoop(loop, 0.46)) {
        selected.push(loop);
      }
    }
    if (selected.length < 3) {
      for (const loop of rankedLoops) {
        if (selected.length >= 3) break;
        if (selected.includes(loop)) continue;
        if (isDistinctLoop(loop, 0.72)) {
          selected.push(loop);
        }
      }
    }

    const badges = assignLoopBadges(selected, {
      hasDirectSun,
      effectivePreference,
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

  private markCorridorPenalty(nodeSeq: number[], startIdx: number, keepCleanNodes: Set<number>): Float32Array {
    const penalty = new Float32Array(this.nodes.length);
    penalty.fill(1);
    const startN = this.nodes[startIdx];

    const pts: CoreNode[] = [];
    for (const nid of nodeSeq) {
      if (keepCleanNodes.has(nid)) continue;
      const n = this.nodes[nid];
      if (Math.hypot(n.x - startN.x, n.y - startN.y) < 65) continue;
      pts.push(n);
    }

    for (let i = 0; i < pts.length; i += 2) {
      const p = pts[i];
      for (const a of this.adj[p.idx]) {
        if (!keepCleanNodes.has(a.to)) penalty[a.to] = Math.max(penalty[a.to], 2.4);
        for (const b of this.adj[a.to]) {
          if (!keepCleanNodes.has(b.to)) penalty[b.to] = Math.max(penalty[b.to], 1.5);
        }
      }
      penalty[p.idx] = Math.max(penalty[p.idx], 3.2);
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

  private buildOvalLoop(startIdx: number, aIdx: number, edgeCost: Float64Array) {
    const leg1 = this.dijkstra(startIdx, aIdx, edgeCost, null, null);
    if (!leg1) return null;

    const used = new Set(leg1.edgeSeq);
    const pen1 = this.markCorridorPenalty(leg1.nodeSeq, startIdx, new Set([startIdx, aIdx]));
    const leg2 = this.dijkstra(aIdx, startIdx, edgeCost, used, pen1);
    if (!leg2) return null;

    return this.cleanSpurs(
      [...leg1.edgeSeq, ...leg2.edgeSeq],
      [...leg1.nodeSeq, ...leg2.nodeSeq.slice(1)]
    );
  }

  private cleanSpurs(
    edges: number[],
    nodes: number[],
    minEdges = 4
  ): { edgeSeq: number[]; nodeSeq: number[] } | null {
    let changed = true;
    const e = [...edges];
    const n = [...nodes];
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
    return e.length < minEdges ? null : { edgeSeq: e, nodeSeq: n };
  }

  private evaluateCandidateLoop(
    cand: { edgeSeq: number[]; nodeSeq: number[] },
    startIdx: number,
    targetDist: number,
    lengthWindow: readonly [number, number],
    sunRatio: Float32Array,
    edgeSampleBits: (Uint8Array | undefined)[],
    edgeSampleSides: (Uint8Array | undefined)[],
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
    const sunScale = hasDirectSun ? 0.35 + 0.65 * sunshineFactor : 0;
    const { edgeSeq, nodeSeq } = cand;
    let totalLen = 0;
    let sunLen = 0;
    let nonGreenSunLen = 0;
    let greenLen = 0;
    let forestLen = 0;
    let waterfrontLen = 0;
    let pleasantLen = 0;
    let busyLen = 0;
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
      if (prevCnt >= 1) {
        const distFromStart = Math.hypot(edge.midX - startN.x, edge.midY - startN.y);
        if (distFromStart > 45) repeatedLen += edge.len;
      }

      const sr = sunRatio[eid] >= 0 ? sunRatio[eid] : 0;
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
      if (edge.isBusy) busyLen += edge.len;
      if (edge.spotTag) highlightSet.add(edge.spotTag);

      for (let p = 0; p < pts.length; p++) {
        if (i === 0 || p > 0) xyPoly.push([pts[p][0], pts[p][1]]);
      }

      this.appendEdgeToSegments(segments, edge, forward, edgeSampleBits[eid], edgeSampleSides[eid], hasDirectSun);
    }

    if (totalLen < targetDist * lengthWindow[0] || totalLen > targetDist * lengthWindow[1]) return null;
    const overlapRatio = repeatedLen / totalLen;
    if (overlapRatio > 0.11) return null;

    const area = Math.abs(polygonArea(xyPoly));
    const compactness = Math.min(1, (4 * Math.PI * area) / (totalLen * totalLen + 1));
    if (compactness < 0.12) return null;

    const elevationGainM = this.computeElevationGain(xyPoly);

    const passedSpots: EvaluatedSpot[] = [];
    for (const sp of evaluatedSpots) {
      let minD = Infinity;
      for (let k = 0; k < xyPoly.length; k += 3) {
        const d = Math.hypot(xyPoly[k][0] - sp.xy[0], xyPoly[k][1] - sp.xy[1]);
        if (d < minD) minD = d;
      }
      if (minD <= Math.max(48, sp.radius + 14)) {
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
        let minD = Infinity;
        for (let k = 0; k < xyPoly.length; k += 2) {
          const d = Math.hypot(xyPoly[k][0] - st.xy[0], xyPoly[k][1] - st.xy[1]);
          if (d < minD) minD = d;
        }
        if (minD <= maxDetour) {
          const outdoorScore = isRain || isColdWindy ? (st.outdoor ? -0.15 : 0.25) : st.outdoor ? 0.55 : 0;
          const stopSunRatio = effectivePreference === 'shade' ? 1 - st.sunRatio : st.sunRatio;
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
    const greenRatio = greenLen / totalLen;
    const forestRatio = forestLen / totalLen;
    const waterfrontRatio = waterfrontLen / totalLen;
    const greenPct = Math.round(greenRatio * 100);
    const waterfrontPct = Math.round(waterfrontRatio * 100);
    const sunOutsideGreenPct = hasDirectSun
      ? Math.min(Math.max(0, 100 - greenPct), Math.round((nonGreenSunLen / totalLen) * sunshineFactor * 100))
      : 0;
    const shelteredFromWind = isColdWindy && waterfrontPct < 10;
    const busyRatio = busyLen / totalLen;
    const distAccuracy = 1 - Math.min(1, Math.abs(totalLen - targetDist) / (targetDist * 0.4));

    const sunTerm = hasDirectSun ? prefRatio * (1.2 + sunPriority * 2.2) * sunScale : 0;
    const pleasantTerm = avgPleasant * (hasDirectSun ? 2.0 - sunPriority * 0.5 : 2.3);
    const natureTerm =
      Math.min(0.62, greenRatio) * (effectivePreference === 'shade' ? 0.95 : hasDirectSun ? 0.65 : 0.75) +
      (!isRain && !isColdWindy ? Math.min(0.5, waterfrontRatio) * (effectivePreference === 'shade' ? 0.45 : 0.55) : 0);
    const spotScoreSum = passedSpots.reduce(
      (acc, s) => acc + (s.type === 'park' || s.type === 'forest' || s.type === 'quai' ? 0.26 : 0.18),
      0
    );
    const spotBonus = Math.min(
      0.85,
      spotScoreSum + (!isRain && !isColdWindy && passedSpots.some((s) => s.type === 'quai') ? 0.16 : 0)
    );
    const shapeTerm = Math.min(0.65, compactness) * 0.85;
    const busyPenalty = busyRatio * 2.2;
    const overlapPenalty = overlapRatio * 3.0;
    const bestStopSun = bestStop ? (effectivePreference === 'shade' ? 1 - bestStop.sunRatio : bestStop.sunRatio) : 0;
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
      durationMin: Math.round(totalLen / (WALK_SPEED_MPS * 60)),
      elevationGainM,
      sunPct: hasDirectSun ? Math.round(avgSun * sunshineFactor * 100) : 0,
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
      shelteredFromWind,
      busyPct: Math.round(busyRatio * 100),
      overlapPct: Math.round(overlapRatio * 100),
      passedSpots: passedSpots
        .sort((a, b) => {
          const prefDiff = effectivePreference === 'shade' ? a.sunRatio - b.sunRatio : b.sunRatio - a.sunRatio;
          return (b.curated ? 1 : 0) - (a.curated ? 1 : 0) || prefDiff;
        })
        .slice(0, 4),
      highlights: [...highlightSet].slice(0, 4),
      stop: bestStop,
      segments,
      totalScore:
        sunTerm +
        pleasantTerm +
        natureTerm +
        spotBonus +
        shapeTerm +
        distAccuracy * 0.55 +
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
      title = `Boucle ${shortenSpotName(topNames[0])}`;
    } else if (loop.highlights.length >= 1) {
      title = `Balade ${shortenSpotName(loop.highlights[0])}`;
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
    for (const frac of [0.25, 0.5, 0.75]) {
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
            icon: stopMeta?.icon ?? '📍',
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
   * Generate up to 3 distinct pedestrian routes from Point A to Point B:
   * 1. Sunny/cool & pleasant (optimizes sun or shade + calm streets/plazas/quais)
   * 2. Direct / fast (balanced shortest path for comparison)
   * 3. Alternative sunny/cool route (or routed via a stop along the corridor A -> B)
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
    const month1to12 = startDate.getUTCMonth() + 1;
    const sunshineFactor = hasDirectSun ? weather.sunshineFactor : 0;
    const sunScale = hasDirectSun ? 0.35 + 0.65 * sunshineFactor : 0;

    const [sx, sy] = this.toLocal(startLon, startLat);
    const [ex, ey] = this.toLocal(endLon, endLat);
    const startIdx = this.findNearestNode(sx, sy, 320);
    const endIdx = this.findNearestNode(ex, ey, 320);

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
    };
    const searchRadius = Math.min(2800, Math.max(950, straightDist * 0.85 + 450));
    const { sunRatio, edgeSampleBits, edgeSampleSides } = await this.evaluateEdgeSun(
      midNode,
      searchRadius,
      sun,
      hasDirectSun,
      month1to12,
      signal
    );
    await yieldToEventLoop(signal);

    const buildCostArray = (sunW: number, calmW: number, busyMult: number): Float64Array => {
      const effSunW = hasDirectSun ? sunW * sunScale : 0;
      const arr = new Float64Array(this.edges.length);
      for (let i = 0; i < this.edges.length; i++) {
        const e = this.edges[i];
        const sr = sunRatio[i];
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
          waterfrontBonus: 0.75,
          plazaBonus: 0.82,
        });
      }
      return arr;
    };

    const primaryCost = hasDirectSun
      ? buildCostArray(1.2 + sunPriority * 2.5, 2.2, 2.2)
      : buildCostArray(0, 2.5, 2.4);
    const directCost = buildCostArray(hasDirectSun ? 0.25 : 0, 0.55, 1.3);
    const maxSunCost = hasDirectSun ? buildCostArray(3.8, 1.4, 1.9) : null;

    // Evaluate spots & requested stops inside the corridor ellipse around A and B
    const maxEllipse = Math.max(straightDist * 1.45, straightDist + 320);
    const evaluatedSpots: EvaluatedSpot[] = [];
    for (const sp of this.anchoredSpots) {
      const dA = Math.hypot(sp.xy[0] - startNode.x, sp.xy[1] - startNode.y);
      const dB = Math.hypot(sp.xy[0] - endNode.x, sp.xy[1] - endNode.y);
      if (dA + dB > maxEllipse) continue;
      const spSun = hasDirectSun
        ? this.shadowEngine.evaluateSpotSun(sp.xy[0], sp.xy[1], sp.radius, sun, month1to12) * sunshineFactor
        : 0;
      evaluatedSpots.push({
        ...sp,
        distFromStart: Math.round(dA),
        sunPct: hasDirectSun ? Math.round(spSun * 100) : 0,
        sunRatio: spSun,
        angle: 0,
      });
    }

    const activeStopType: Exclude<StopCategory, 'none'> | null =
      stopType !== 'none' && stopType in STOP_META ? stopType : null;
    const rawEvaluatedStops: EvaluatedStop[] = [];
    if (activeStopType) {
      for (const st of this.anchoredStops) {
        if (st.category !== activeStopType) continue;
        const dA = Math.hypot(st.xy[0] - startNode.x, st.xy[1] - startNode.y);
        const dB = Math.hypot(st.xy[0] - endNode.x, st.xy[1] - endNode.y);
        if (dA < 70 || dB < 70 || dA + dB > maxEllipse) continue;
        const stSun = hasDirectSun
          ? this.shadowEngine.evaluateSpotSun(st.xy[0], st.xy[1], st.category === 'park' ? 30 : 10, sun, month1to12) *
            sunshineFactor
          : 0;
        const arrivalDate = new Date(startDate.getTime() + (dA / WALK_SPEED_MPS) * 1000);
        const openStatus =
          st.category === 'park' && !st.hours ? 'unknown' : evaluateOpeningHours(st.hours, arrivalDate, timeZone);
        rawEvaluatedStops.push({
          ...st,
          distFromStart: Math.round(dA),
          sunPct: hasDirectSun ? Math.round(stSun * 100) : 0,
          sunRatio: stSun,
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
      const prefA = effectivePreference === 'shade' ? 1 - a.sunRatio : a.sunRatio;
      const prefB = effectivePreference === 'shade' ? 1 - b.sunRatio : b.sunRatio;
      return (hasDirectSun ? prefB * 1.6 : 0) + outdoorB + openB - ((hasDirectSun ? prefA * 1.6 : 0) + outdoorA + openA);
    });

    const candidates: { edgeSeq: number[]; nodeSeq: number[]; badge: string; forcedStop?: EvaluatedStop }[] = [];

    // 1. Primary route (sunny/cool & pleasant when sunny; calm & sheltered otherwise)
    const rPrimary = this.dijkstra(startIdx, endIdx, primaryCost, null, null);
    if (rPrimary) {
      const primaryBadge = hasDirectSun
        ? effectivePreference === 'shade'
          ? 'Ombre & fraîcheur'
          : weather.skyCondition === 'sunny'
            ? 'Soleil & agréable'
            : 'Éclaircies & agréable'
        : isRain
          ? 'Abrité'
          : 'Plus agréable';
      candidates.push({ ...rPrimary, badge: primaryBadge });
    }

    // 2. Max-sun / Max-cool variant (only when direct sun is present)
    if (maxSunCost) {
      const rMaxSun = this.dijkstra(startIdx, endIdx, maxSunCost, null, null);
      if (rMaxSun) {
        candidates.push({ ...rMaxSun, badge: effectivePreference === 'shade' ? 'Max fraîcheur' : 'Max soleil' });
      }
    }

    // 3. Direct / fastest route
    const rDirect = this.dijkstra(startIdx, endIdx, directCost, null, null);
    if (rDirect) candidates.push({ ...rDirect, badge: 'Plus direct' });

    // 4. Alternative corridor (avoiding rPrimary edges)
    if (rPrimary) {
      const used = new Set(rPrimary.edgeSeq);
      const pen = this.markCorridorPenalty(rPrimary.nodeSeq, startIdx, new Set([startIdx, endIdx]));
      const rAlt = this.dijkstra(startIdx, endIdx, primaryCost, used, pen);
      if (rAlt) candidates.push({ ...rAlt, badge: 'Variante' });
    }

    // 5. Via top spots/stops in corridor
    if (activeStopType) {
      for (const st of evaluatedStops.slice(0, 3)) {
        const leg1 = this.dijkstra(startIdx, st.nodeIdx, primaryCost, null, null);
        if (!leg1) continue;
        const used = new Set(leg1.edgeSeq);
        const leg2 = this.dijkstra(st.nodeIdx, endIdx, primaryCost, used, null);
        if (!leg2) continue;
        const merged = this.cleanSpurs(
          [...leg1.edgeSeq, ...leg2.edgeSeq],
          [...leg1.nodeSeq, ...leg2.nodeSeq.slice(1)],
          1
        );
        if (merged) {
          candidates.push({ ...merged, badge: `${STOP_META[activeStopType].icon} Avec arrêt`, forcedStop: st });
        }
      }
    } else {
      const bestSpot = hasDirectSun
        ? evaluatedSpots
            .filter((s) => (effectivePreference === 'shade' ? 1 - s.sunRatio : s.sunRatio) >= 0.25 && s.distFromStart >= 120)
            .sort((a, b) =>
              effectivePreference === 'shade' ? a.sunRatio - b.sunRatio : b.sunRatio - a.sunRatio
            )[0]
        : evaluatedSpots
            .filter((s) => s.distFromStart >= 120 && (!(isRain || isColdWindy) || s.type !== 'quai'))
            .sort((a, b) => (b.curated ? 1 : 0) - (a.curated ? 1 : 0))[0];
      if (bestSpot) {
        const leg1 = this.dijkstra(startIdx, bestSpot.nodeIdx, primaryCost, null, null);
        const leg2 = leg1 ? this.dijkstra(bestSpot.nodeIdx, endIdx, primaryCost, new Set(leg1.edgeSeq), null) : null;
        if (leg1 && leg2) {
          const merged = this.cleanSpurs(
            [...leg1.edgeSeq, ...leg2.edgeSeq],
            [...leg1.nodeSeq, ...leg2.nodeSeq.slice(1)],
            1
          );
          if (merged) candidates.push({ ...merged, badge: `Via ${shortenSpotName(bestSpot.name)}` });
        }
      }
    }

    const baseDirectLen = rDirect
      ? rDirect.edgeSeq.reduce((s, eid) => s + this.edges[eid].len, 0)
      : straightDist * 1.25;

    const evaluated: (ScoredLoop & { badge: string })[] = [];
    for (const c of candidates) {
      let totalLen = 0;
      let sunLen = 0;
      let nonGreenSunLen = 0;
      let greenLen = 0;
      let forestLen = 0;
      let waterfrontLen = 0;
      let pleasantLen = 0;
      let busyLen = 0;
      const xyPoly: [number, number][] = [];
      const segments: RouteSegment[] = [];
      const highlightSet = new Set<string>();

      for (let i = 0; i < c.edgeSeq.length; i++) {
        const eid = c.edgeSeq[i];
        const edge = this.edges[eid];
        const u = c.nodeSeq[i];
        const forward = edge.u === u;
        const pts = forward ? edge.pts : [...edge.pts].reverse();

        const sr = sunRatio[eid] >= 0 ? sunRatio[eid] : 0;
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
        if (edge.isBusy) busyLen += edge.len;
        if (edge.spotTag) highlightSet.add(edge.spotTag);

        for (let p = 0; p < pts.length; p++) {
          if (i === 0 || p > 0) xyPoly.push([pts[p][0], pts[p][1]]);
        }

        this.appendEdgeToSegments(segments, edge, forward, edgeSampleBits[eid], edgeSampleSides[eid], hasDirectSun);
      }

      // Reject absurdly long detours (> 1.65x direct path)
      if (totalLen > baseDirectLen * 1.65 + 220) continue;

      const elevationGainM = this.computeElevationGain(xyPoly);

      const passedSpots: EvaluatedSpot[] = [];
      for (const sp of evaluatedSpots) {
        let minD = Infinity;
        for (let k = 0; k < xyPoly.length; k += 3) {
          const d = Math.hypot(xyPoly[k][0] - sp.xy[0], xyPoly[k][1] - sp.xy[1]);
          if (d < minD) minD = d;
        }
        if (minD <= Math.max(48, sp.radius + 14)) {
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
          let minD = Infinity;
          for (let k = 0; k < xyPoly.length; k += 2) {
            const d = Math.hypot(xyPoly[k][0] - st.xy[0], xyPoly[k][1] - st.xy[1]);
            if (d < minD) minD = d;
          }
          if (minD <= maxDetour) {
            const outdoorScore = isRain || isColdWindy ? (st.outdoor ? -0.15 : 0.25) : st.outdoor ? 0.5 : 0;
            const stPref = effectivePreference === 'shade' ? 1 - st.sunRatio : st.sunRatio;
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
      const sunOutsideGreenPct = hasDirectSun
        ? Math.min(Math.max(0, 100 - greenPct), Math.round((nonGreenSunLen / totalLen) * sunshineFactor * 100))
        : 0;
      const shelteredFromWind = isColdWindy && waterfrontPct < 10;
      const busyRatio = busyLen / totalLen;
      const detourPenalty = Math.max(0, totalLen / baseDirectLen - 1) * 1.5;
      const natureTerm =
        Math.min(0.5, greenRatio) * (effectivePreference === 'shade' ? 0.65 : 0.35) +
        (!isRain && !isColdWindy ? Math.min(0.4, waterfrontRatio) * 0.35 : 0);
      const bestStopSun = bestStop ? (effectivePreference === 'shade' ? 1 - bestStop.sunRatio : bestStop.sunRatio) : 0;
      const bestStopOpen = bestStop?.openStatus === 'open' ? 0.35 : 0;
      const stopBonus = activeStopType
        ? bestStop
          ? 0.8 + (hasDirectSun ? bestStopSun * 0.4 : 0) + bestStopOpen
          : -0.6
        : 0;

      evaluated.push({
        badge: c.badge,
        edgeSeq: c.edgeSeq,
        nodeSeq: c.nodeSeq,
        edgeSet: new Set(c.edgeSeq),
        totalLen,
        durationMin: Math.max(1, Math.round(totalLen / (WALK_SPEED_MPS * 60))),
        elevationGainM,
        sunPct: hasDirectSun ? Math.round(avgSun * sunshineFactor * 100) : 0,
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
        shelteredFromWind,
        busyPct: Math.round(busyRatio * 100),
        overlapPct: 0,
        passedSpots: passedSpots
          .sort((a, b) => {
            const prefDiff = effectivePreference === 'shade' ? a.sunRatio - b.sunRatio : b.sunRatio - a.sunRatio;
            return (b.curated ? 1 : 0) - (a.curated ? 1 : 0) || prefDiff;
          })
          .slice(0, 4),
        highlights: [...highlightSet].slice(0, 4),
        stop: bestStop,
        segments,
        totalScore:
          (hasDirectSun ? prefRatio * (1.5 + sunPriority * 2.0) * sunScale : 0) +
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

    // Pick up to 3 genuinely distinct routes (similarity < 0.72)
    const selected: (ScoredLoop & { badge: string })[] = [];
    for (const item of rankedEvaluated) {
      if (!selected.some((prev) => computeEdgeSimilarity(item.edgeSet, prev.edgeSet, this.edges) > 0.72)) {
        selected.push(item);
        if (selected.length >= 3) break;
      }
    }

    const usedTitles = new Set<string>();
    const formatted: RouteLoop[] = selected.map((item, idx) => {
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
            : item.badge;
      if (usedTitles.has(title)) {
        if (item.badge && !usedTitles.has(item.badge)) {
          title = item.badge;
        } else {
          title = `${title} · Option ${idx + 1}`;
        }
      }
      usedTitles.add(title);

      const stopMeta = item.stop ? STOP_META[item.stop.category] : null;

      return {
        id: `p2p-${idx + 1}`,
        mode: 'point-to-point',
        rank: idx + 1,
        title,
        badge: item.badge,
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
              icon: stopMeta?.icon ?? '📍',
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

function polygonArea(pts: [number, number][]): number {
  let area = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    area += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]);
  }
  return area * 0.5;
}

function computeEdgeSimilarity(setA: Set<number>, setB: Set<number>, edges: CoreEdge[]): number {
  let shared = 0;
  let totalA = 0;
  for (const eid of setA) {
    const l = edges[eid].len;
    totalA += l;
    if (setB.has(eid)) shared += l;
  }
  return totalA > 0 ? shared / totalA : 0;
}

function assignLoopBadges(
  loops: ScoredLoop[],
  ctx: {
    hasDirectSun: boolean;
    effectivePreference: 'sun' | 'shade';
    isRain: boolean;
    isColdWindy: boolean;
  }
): (string | undefined)[] {
  if (loops.length === 0) return [];
  const maxGreen = Math.max(...loops.map((l) => l.greenPct));
  const maxSun = Math.max(...loops.map((l) => l.sunPct));
  const minSun = Math.min(...loops.map((l) => l.sunPct));
  const usedBadges = new Set<string>();

  return loops.map((loop, idx) => {
    const isGreenest = loop.greenPct === maxGreen && loop.greenPct >= 22;
    const isVeryGreen = loop.greenPct >= 42;
    const hasForest = loop.forestRatio >= 0.12 || loop.passedSpots.some((s) => s.type === 'forest');

    let candidate: string | undefined;
    if (isGreenest || isVeryGreen) {
      if (hasForest && !usedBadges.has('Parcs & bois')) {
        candidate = 'Parcs & bois';
      } else if (!usedBadges.has('Parcs & jardins')) {
        candidate = 'Parcs & jardins';
      } else if (!usedBadges.has('Nature & parcs')) {
        candidate = 'Nature & parcs';
      }
    } else if (!ctx.isRain && !ctx.isColdWindy && loop.waterfrontPct >= 20 && !usedBadges.has('Bord de l’eau')) {
      candidate = 'Bord de l’eau';
    } else if (ctx.hasDirectSun) {
      if (ctx.effectivePreference === 'sun') {
        const isSunLeader = loop.sunPct === maxSun && loop.sunPct >= 20 && (maxSun - minSun >= 4 || idx === 0);
        if (isSunLeader) {
          candidate =
            loop.greenPct >= 25 && !usedBadges.has('Soleil & parcs')
              ? 'Soleil & parcs'
              : !usedBadges.has('Max soleil')
                ? 'Max soleil'
                : undefined;
        }
      } else if (loop.sunPct === minSun && !usedBadges.has('Max fraîcheur')) {
        candidate = 'Max fraîcheur';
      }
    } else if (loop.shelteredFromWind && !usedBadges.has('Abrité du vent')) {
      candidate = 'Abrité du vent';
    }

    if (candidate) usedBadges.add(candidate);
    return candidate;
  });
}
