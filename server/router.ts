import type {
  DatasetMeta,
  RouteLoop,
  RouteMode,
  RouteSegment,
  SolarWeatherState,
  StopCategory,
  SunPosition,
} from '../shared/types.ts';
import type { ShadowEngine } from './shadows.ts';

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
  type: 'plaza' | 'park' | 'quai';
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
}

interface CoreNode {
  idx: number;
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
  isBusy: boolean;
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
  edgeSet: Set<number>;
  totalLen: number;
  durationMin: number;
  sunPct: number;
  pleasantPct: number;
  busyPct: number;
  overlapPct: number;
  passedSpots: EvaluatedSpot[];
  highlights: string[];
  stop: (EvaluatedStop & { detourMeters: number }) | null;
  segments: RouteSegment[];
  totalScore: number;
}

const WALK_SPEED_MPS = 4500 / 3600;

const HIGHWAY_PLEASANTNESS: Record<string, number> = {
  pedestrian: 0.94,
  living_street: 0.9,
  footway: 0.82,
  path: 0.82,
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

export class BordeauxRouter {
  readonly meta: DatasetMeta;
  private readonly shadowEngine: ShadowEngine;
  private readonly spots: RawSpot[] = [];
  private readonly rawStops: RawStop[];
  private nodes: CoreNode[] = [];
  private edges: CoreEdge[] = [];
  private adj: AdjItem[][] = [];
  private anchoredSpots: AnchoredSpot[] = [];
  private anchoredStops: AnchoredStop[] = [];
  private readonly sunCache = new Map<string, { sunRatio: Float32Array; edgeSampleBits: (Uint8Array | undefined)[] }>();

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
      const { pleasantness, spotTag, isWaterfront, isPlazaEdge } = this.computeBasePleasantness(
        hw,
        name,
        isArea,
        mid[0],
        mid[1]
      );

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
        isBusy: BUSY_HIGHWAYS.has(hw) && !isWaterfront && !isPlazaEdge,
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

    // Largest connected component
    const visited = new Set<number>();
    let bestComp: number[] = [];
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
      if (comp.length > bestComp.length) bestComp = comp;
    }
    const compSet = new Set(bestComp);

    // 2-core pruning (eliminate dead ends)
    const deg = new Map<number, number>();
    const aliveEdge = new Uint8Array(rawEdges.length);
    for (const e of rawEdges) {
      if (compSet.has(e.u) && compSet.has(e.v) && e.u !== e.v) {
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
    for (const nid of bestComp) {
      if (prunedNodes.has(nid) || (deg.get(nid) ?? 0) < 2) continue;
      const idx = coreNodes.length;
      osmToIdx.set(nid, idx);
      const c = rawNodes[nid];
      coreNodes.push({ idx, osmId: nid, x: c[0], y: c[1], lon: c[2], lat: c[3] });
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
  ): { pleasantness: number; spotTag: string | null; isWaterfront: boolean; isPlazaEdge: boolean } {
    let score = HIGHWAY_PLEASANTNESS[hw] ?? 0.55;
    let spotTag: string | null = null;
    let isWaterfront = false;
    let isPlazaEdge = false;
    const lname = (name ?? '').toLowerCase();

    if (
      (lname.startsWith('quai ') ||
        lname.includes('promenade des quais') ||
        lname.includes("miroir d'eau") ||
        lname.includes('parc aux angéliques')) &&
      hw !== 'primary' &&
      hw !== 'secondary' &&
      hw !== 'tertiary'
    ) {
      score = Math.max(score, 0.98);
      isWaterfront = true;
      spotTag = name || 'Quais de la Garonne';
    }

    if (
      (lname.startsWith('place ') ||
        lname.startsWith('esplanade ') ||
        lname.startsWith('square ') ||
        lname.startsWith('jardin ') ||
        lname.startsWith('parc ')) &&
      hw !== 'primary' &&
      hw !== 'secondary'
    ) {
      score = Math.max(score, 0.96);
      isPlazaEdge = true;
      spotTag = name;
    }

    if (isArea && hw === 'pedestrian') {
      score = Math.max(score, 0.96);
      isPlazaEdge = true;
    }

    for (let i = 0; i < this.spots.length; i++) {
      const sp = this.spots[i];
      const d = Math.hypot(mx - sp.xy[0], my - sp.xy[1]);
      if (d <= sp.radius + 18) {
        if (!BUSY_HIGHWAYS.has(hw)) {
          score = Math.max(score, sp.type === 'park' ? 0.97 : 0.96);
          isPlazaEdge = true;
          if (!spotTag && sp.name) spotTag = sp.name;
        }
        break;
      }
    }

    if (lname.startsWith('cours ') && (hw === 'primary' || hw === 'secondary' || hw === 'tertiary')) {
      score = Math.min(score, 0.22);
    }

    return { pleasantness: score, spotTag, isWaterfront, isPlazaEdge };
  }

  private anchorSpots(): AnchoredSpot[] {
    const curated: Omit<RawSpot, 'xy'>[] = [
      { id: 'cur-stmichel', name: 'Place Saint-Michel', type: 'plaza', lat: 44.8344, lon: -0.5653, radius: 55 },
      { id: 'cur-victoire', name: 'Place de la Victoire', type: 'plaza', lat: 44.8307, lon: -0.5727, radius: 50 },
      { id: 'cur-meynard', name: 'Place Meynard', type: 'plaza', lat: 44.8342, lon: -0.5662, radius: 40 },
      { id: 'cur-quais-salinieres', name: 'Quai des Salinières', type: 'quai', lat: 44.8364, lon: -0.5653, radius: 60 },
      { id: 'cur-quais-monnaie', name: 'Quai de la Monnaie', type: 'quai', lat: 44.8342, lon: -0.5621, radius: 60 },
      { id: 'cur-quais-stecroix', name: 'Quai Sainte-Croix', type: 'quai', lat: 44.8313, lon: -0.5582, radius: 60 },
      { id: 'cur-bourse', name: 'Place de la Bourse & Miroir d’Eau', type: 'plaza', lat: 44.8414, lon: -0.5698, radius: 65 },
      { id: 'cur-parlement', name: 'Place du Parlement', type: 'plaza', lat: 44.8404, lon: -0.5721, radius: 38 },
      { id: 'cur-camille', name: 'Place Camille Jullian', type: 'plaza', lat: 44.8386, lon: -0.5724, radius: 35 },
      { id: 'cur-lafargue', name: 'Place Fernand Lafargue', type: 'plaza', lat: 44.8362, lon: -0.5718, radius: 32 },
      { id: 'cur-stecroix', name: 'Square Dom Bedos', type: 'park', lat: 44.8313, lon: -0.5608, radius: 55 },
      { id: 'cur-peyberland', name: 'Place Pey-Berland', type: 'plaza', lat: 44.8378, lon: -0.5774, radius: 55 },
      { id: 'cur-quinconces', name: 'Esplanade des Quinconces', type: 'plaza', lat: 44.8453, lon: -0.5738, radius: 90 },
      { id: 'cur-capucins', name: 'Place des Capucins', type: 'plaza', lat: 44.8309, lon: -0.5679, radius: 35 },
      { id: 'cur-stprojet', name: 'Place Saint-Projet', type: 'plaza', lat: 44.8383, lon: -0.5742, radius: 28 },
      { id: 'cur-palais', name: 'Place du Palais', type: 'plaza', lat: 44.8383, lon: -0.5693, radius: 34 },
      { id: 'cur-birhakeim', name: 'Place Bir-Hakeim', type: 'plaza', lat: 44.8367, lon: -0.5656, radius: 40 },
      { id: 'cur-jardinpublic', name: 'Jardin Public', type: 'park', lat: 44.8485, lon: -0.5784, radius: 130 },
      { id: 'cur-chartrons', name: 'Place du Marché des Chartrons', type: 'plaza', lat: 44.8517, lon: -0.5715, radius: 48 },
      { id: 'cur-quai-chartrons', name: 'Quai des Chartrons', type: 'quai', lat: 44.8528, lon: -0.5653, radius: 65 },
      { id: 'cur-picard', name: 'Place Picard', type: 'plaza', lat: 44.8555, lon: -0.5698, radius: 40 },
      { id: 'cur-bassins', name: 'Bassins à Flot', type: 'quai', lat: 44.8632, lon: -0.5565, radius: 75 },
      { id: 'cur-stseurin', name: 'Place des Martyrs de la Résistance', type: 'plaza', lat: 44.8427, lon: -0.5858, radius: 42 },
      { id: 'cur-stalingrad', name: 'Place Stalingrad', type: 'plaza', lat: 44.8405, lon: -0.5597, radius: 55 },
      { id: 'cur-botanique', name: 'Jardin Botanique', type: 'park', lat: 44.846, lon: -0.5596, radius: 90 },
      { id: 'cur-angeliques', name: 'Parc aux Angéliques', type: 'park', lat: 44.8492, lon: -0.5578, radius: 95 },
      { id: 'cur-darwin', name: 'Darwin & Quai des Queyries', type: 'quai', lat: 44.8498, lon: -0.5608, radius: 60 },
    ];

    const all: RawSpot[] = [
      ...curated.map((s) => ({ ...s, xy: this.toLocal(s.lon, s.lat), curated: true })),
      ...this.spots.filter((s) => s.name && s.radius >= 20 && !/^cour /i.test(s.name)),
    ];

    const seen = new Set<string>();
    const result: AnchoredSpot[] = [];
    for (const s of all) {
      if (!s.name) continue;
      const k = s.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (seen.has(k)) continue;
      seen.add(k);
      const nodeIdx = this.findNearestNode(s.xy[0], s.xy[1], 115);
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
    let best = -1;
    let bestD2 = maxDist * maxDist;
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      const d2 = (n.x - x) * (n.x - x) + (n.y - y) * (n.y - y);
      if (d2 < bestD2) {
        bestD2 = d2;
        best = i;
      }
    }
    return best;
  }

  private evaluateEdgeSun(startNode: CoreNode, radius: number, sun: SunPosition, hasDirectSun: boolean) {
    const useSun = sun.isDay && hasDirectSun;
    if (!useSun) {
      const sunRatio = new Float32Array(this.edges.length);
      sunRatio.fill(-1);
      const edgeSampleBits: (Uint8Array | undefined)[] = new Array(this.edges.length);
      const r2 = radius * radius;
      const sx = startNode.x;
      const sy = startNode.y;
      for (let i = 0; i < this.edges.length; i++) {
        const e = this.edges[i];
        const d2 = (e.midX - sx) * (e.midX - sx) + (e.midY - sy) * (e.midY - sy);
        if (d2 <= r2) sunRatio[i] = 0;
      }
      return { sunRatio, edgeSampleBits };
    }

    const bucketX = Math.round(startNode.x / 150);
    const bucketY = Math.round(startNode.y / 150);
    const bucketR = Math.ceil(radius / 250);
    const key = `${Math.round(sun.altitudeDeg * 4)}_${Math.round(sun.azimuthDeg * 2)}_${bucketX}_${bucketY}_${bucketR}`;
    const cached = this.sunCache.get(key);
    if (cached) return cached;

    const sunRatio = new Float32Array(this.edges.length);
    sunRatio.fill(-1);
    const edgeSampleBits: (Uint8Array | undefined)[] = new Array(this.edges.length);

    // Pad evaluation radius around quantized bucket center so any point in the bucket stays covered
    const evalR = bucketR * 250 + 120;
    const r2 = evalR * evalR;
    const sx = bucketX * 150;
    const sy = bucketY * 150;

    for (let i = 0; i < this.edges.length; i++) {
      const e = this.edges[i];
      const d2 = (e.midX - sx) * (e.midX - sx) + (e.midY - sy) * (e.midY - sy);
      if (d2 > r2) continue;

      const bits = new Uint8Array(e.samples.length);
      let sunnyCount = 0;
      for (let k = 0; k < e.samples.length; k++) {
        const pt = e.samples[k];
        const hwWidth = e.isPlazaEdge || e.isWaterfront ? 5.5 : e.hw === 'pedestrian' ? 4.0 : 3.2;
        if (this.shadowEngine.isStreetPointInSun(pt.x, pt.y, pt.tx, pt.ty, sun, hwWidth)) {
          bits[k] = 1;
          sunnyCount++;
        }
      }
      sunRatio[i] = sunnyCount / e.samples.length;
      edgeSampleBits[i] = bits;
    }

    const result = { sunRatio, edgeSampleBits };
    if (this.sunCache.size > 28) {
      const firstKey = this.sunCache.keys().next().value;
      if (firstKey) this.sunCache.delete(firstKey);
    }
    this.sunCache.set(key, result);
    return result;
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

  generateLoops(params: {
    startLon: number;
    startLat: number;
    durationMin?: number;
    sun: SunPosition;
    weather: SolarWeatherState;
    sunPriority?: number;
    stopType?: StopCategory;
  }): {
    error?: string;
    elapsedMs: number;
    start: { lon: number; lat: number };
    targetDist: number;
    evaluatedCount: number;
    validCount: number;
    loops: RouteLoop[];
  } {
    const t0 = performance.now();
    const { startLon, startLat, durationMin = 25, sun, weather, sunPriority = 0.65, stopType = 'none' } = params;
    const hasDirectSun = sun.isDay && weather.hasDirectSun;
    const isRain = weather.skyCondition === 'rain';
    const sunshineFactor = hasDirectSun ? weather.sunshineFactor : 0;
    const sunScale = hasDirectSun ? 0.35 + 0.65 * sunshineFactor : 0;

    const [sx, sy] = this.toLocal(startLon, startLat);
    const startIdx = this.findNearestNode(sx, sy, 320);

    if (startIdx === -1) {
      return {
        error: 'Point de départ hors de la zone Bordeaux couverte.',
        elapsedMs: Math.round(performance.now() - t0),
        start: { lon: startLon, lat: startLat },
        targetDist: 0,
        evaluatedCount: 0,
        validCount: 0,
        loops: [],
      };
    }

    const startNode = this.nodes[startIdx];
    const targetDist = Math.max(700, Math.min(5200, durationMin * 60 * WALK_SPEED_MPS));
    const searchRadius = Math.min(2500, Math.max(950, targetDist * 0.65));

    const { sunRatio, edgeSampleBits } = this.evaluateEdgeSun(startNode, searchRadius, sun, hasDirectSun);

    const edgeCost = new Float64Array(this.edges.length);
    const sunWeight = hasDirectSun ? (0.7 + sunPriority * 2.1) * sunScale : 0;
    const calmWeight = hasDirectSun ? 1.9 - sunPriority * 0.6 * sunScale : 2.1;

    for (let i = 0; i < this.edges.length; i++) {
      const e = this.edges[i];
      const sr = sunRatio[i];
      if (sr < 0) {
        edgeCost[i] = 1e10;
        continue;
      }
      const shadePenalty = hasDirectSun ? 1 + (1 - sr) * sunWeight : 1;
      const pleasantPenalty = 1 + (1 - e.pleasantness) * calmWeight * 2.2;
      const busyExtra = e.isBusy ? 2.4 : 1.0;
      const bonus = isRain
        ? e.isWaterfront
          ? 1.18
          : e.isPlazaEdge
            ? 0.88
            : 1.0
        : e.isWaterfront
          ? 0.72
          : e.isPlazaEdge
            ? 0.78
            : 1.0;
      edgeCost[i] = e.len * shadePenalty * pleasantPenalty * busyExtra * bonus;
    }

    const evaluatedSpots: EvaluatedSpot[] = [];
    for (const sp of this.anchoredSpots) {
      const dist = Math.hypot(sp.xy[0] - startNode.x, sp.xy[1] - startNode.y);
      if (dist > searchRadius) continue;
      const spSun = hasDirectSun ? this.shadowEngine.evaluateSpotSun(sp.xy[0], sp.xy[1], sp.radius, sun) * sunshineFactor : 0;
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
    const evaluatedStops: EvaluatedStop[] = [];
    if (activeStopType) {
      for (const st of this.anchoredStops) {
        if (st.category !== activeStopType) continue;
        const dist = Math.hypot(st.xy[0] - startNode.x, st.xy[1] - startNode.y);
        if (dist > searchRadius * 0.92) continue;
        const radius = st.category === 'park' ? 32 : 10;
        const stSun = hasDirectSun
          ? this.shadowEngine.evaluateSpotSun(st.xy[0], st.xy[1], radius, sun) * sunshineFactor
          : 0;
        evaluatedStops.push({
          ...st,
          distFromStart: Math.round(dist),
          sunPct: hasDirectSun ? Math.round(stSun * 100) : 0,
          sunRatio: stSun,
          angle: Math.atan2(st.xy[1] - startNode.y, st.xy[0] - startNode.x),
        });
      }
    }

    const minAnchorDist = Math.max(180, targetDist * 0.16);
    const maxAnchorDist = Math.min(searchRadius * 0.85, targetDist * 0.43);

    const anchors: CandidateAnchor[] = [];
    const seenAnchorNode = new Set<number>();

    const spotCandidates = evaluatedSpots
      .filter((s) => s.distFromStart >= minAnchorDist && s.distFromStart <= maxAnchorDist)
      .sort((a, b) => {
        const quaiWeight = isRain ? -0.12 : 0.18;
        const sa =
          (a.curated ? 0.25 : 0) +
          (hasDirectSun ? a.sunRatio * (0.45 + 0.4 * sunPriority) : 0) +
          (a.type === 'quai' ? quaiWeight : a.type === 'park' && activeStopType === 'park' ? 0.5 : 0.12);
        const sb =
          (b.curated ? 0.25 : 0) +
          (hasDirectSun ? b.sunRatio * (0.45 + 0.4 * sunPriority) : 0) +
          (b.type === 'quai' ? quaiWeight : b.type === 'park' && activeStopType === 'park' ? 0.5 : 0.12);
        return sb - sa;
      });

    for (const s of spotCandidates.slice(0, 14)) {
      if (seenAnchorNode.has(s.nodeIdx)) continue;
      seenAnchorNode.add(s.nodeIdx);
      anchors.push({
        nodeIdx: s.nodeIdx,
        name: s.name,
        kind: s.type,
        sunRatio: s.sunRatio,
        dist: s.distFromStart,
        angle: s.angle,
        score: (s.curated ? 1.3 : 1.0) + (hasDirectSun ? s.sunRatio : 0) + (isRain && s.type === 'quai' ? -0.25 : 0),
      });
    }

    if (activeStopType) {
      const stopCandidates = evaluatedStops
        .filter((st) => st.distFromStart >= minAnchorDist && st.distFromStart <= maxAnchorDist)
        .sort((a, b) => {
          const outdoorBiasA = isRain ? (a.outdoor ? -0.15 : 0.2) : a.outdoor ? 0.28 : 0;
          const outdoorBiasB = isRain ? (b.outdoor ? -0.15 : 0.2) : b.outdoor ? 0.28 : 0;
          return (hasDirectSun ? b.sunRatio : 0) + outdoorBiasB - ((hasDirectSun ? a.sunRatio : 0) + outdoorBiasA);
        });
      for (const st of stopCandidates.slice(0, 8)) {
        if (seenAnchorNode.has(st.nodeIdx)) continue;
        seenAnchorNode.add(st.nodeIdx);
        anchors.push({
          nodeIdx: st.nodeIdx,
          name: st.name,
          kind: st.category,
          sunRatio: st.sunRatio,
          dist: st.distFromStart,
          angle: st.angle,
          score: 1.35 + (hasDirectSun ? st.sunRatio : 0) + (isRain ? (st.outdoor ? -0.1 : 0.2) : st.outdoor ? 0.25 : 0),
        });
      }
    }

    const sectors: (CandidateAnchor | null)[] = Array.from({ length: 8 }, () => null);
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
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
      const avgPl = plSum / cnt;
      const q = (hasDirectSun ? avgSun * (0.5 + 0.5 * sunPriority) * sunScale : 0) + avgPl * 0.6;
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

    for (const { A, B } of pairAttempts.slice(0, 22)) {
      const loop = this.buildTriangleLoop(startIdx, A.nodeIdx, B.nodeIdx, edgeCost);
      if (loop) rawCandidates.push(loop);
    }

    for (const A of topAnchors.slice(0, 12)) {
      if (A.dist * 2.4 < targetDist * 0.65 || A.dist * 2.1 > targetDist * 1.35) continue;
      const loop = this.buildOvalLoop(startIdx, A.nodeIdx, edgeCost);
      if (loop) rawCandidates.push(loop);
    }

    const scoredLoops: ScoredLoop[] = [];
    for (const cand of rawCandidates) {
      const ev = this.evaluateCandidateLoop(
        cand,
        startIdx,
        targetDist,
        sunRatio,
        edgeSampleBits,
        evaluatedSpots,
        evaluatedStops,
        sunPriority,
        activeStopType,
        weather,
        hasDirectSun
      );
      if (ev) scoredLoops.push(ev);
    }

    scoredLoops.sort((a, b) => b.totalScore - a.totalScore);

    const selected: ScoredLoop[] = [];
    for (const loop of scoredLoops) {
      if (!selected.some((prev) => computeEdgeSimilarity(loop.edgeSet, prev.edgeSet, this.edges) > 0.42)) {
        selected.push(loop);
        if (selected.length >= 3) break;
      }
    }
    if (selected.length < 3) {
      for (const loop of scoredLoops) {
        if (selected.includes(loop)) continue;
        if (!selected.some((prev) => computeEdgeSimilarity(loop.edgeSet, prev.edgeSet, this.edges) > 0.72)) {
          selected.push(loop);
          if (selected.length >= 3) break;
        }
      }
    }

    const usedTitles = new Set<string>();
    const formattedLoops = selected.map((l, idx) => {
      const formatted = this.formatLoopForClient(l, idx, startNode, usedTitles, weather, hasDirectSun);
      usedTitles.add(formatted.title);
      return formatted;
    });

    return {
      elapsedMs: Math.round(performance.now() - t0),
      start: { lon: startNode.lon, lat: startNode.lat },
      targetDist: Math.round(targetDist),
      evaluatedCount: rawCandidates.length,
      validCount: scoredLoops.length,
      loops: formattedLoops,
    };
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
    sunRatio: Float32Array,
    edgeSampleBits: (Uint8Array | undefined)[],
    evaluatedSpots: EvaluatedSpot[],
    evaluatedStops: EvaluatedStop[],
    sunPriority: number,
    activeStopType: Exclude<StopCategory, 'none'> | null,
    weather: SolarWeatherState,
    hasDirectSun: boolean
  ): ScoredLoop | null {
    const isRain = weather.skyCondition === 'rain';
    const sunshineFactor = hasDirectSun ? weather.sunshineFactor : 0;
    const sunScale = hasDirectSun ? 0.35 + 0.65 * sunshineFactor : 0;
    const { edgeSeq, nodeSeq } = cand;
    let totalLen = 0;
    let sunLen = 0;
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
      pleasantLen += edge.len * edge.pleasantness;
      if (edge.isBusy) busyLen += edge.len;
      if (edge.spotTag) highlightSet.add(edge.spotTag);

      const bits = edgeSampleBits[eid];
      for (let p = 0; p < pts.length; p++) {
        if (i === 0 || p > 0) xyPoly.push([pts[p][0], pts[p][1]]);
      }

      const numSamples = bits ? bits.length : 1;
      for (let p = 1; p < pts.length; p++) {
        const frac = (p - 0.5) / (pts.length - 1);
        const sIdx = Math.min(numSamples - 1, Math.floor((forward ? frac : 1 - frac) * numSamples));
        const inSun = hasDirectSun && bits ? bits[sIdx] === 1 : false;
        const c0: [number, number] = [pts[p - 1][2], pts[p - 1][3]];
        const c1: [number, number] = [pts[p][2], pts[p][3]];

        const lastSeg = segments[segments.length - 1];
        if (lastSeg && lastSeg.inSun === inSun) {
          lastSeg.coords.push(c1);
        } else {
          segments.push({ inSun, coords: [c0, c1] });
        }
      }
    }

    if (totalLen < targetDist * 0.72 || totalLen > targetDist * 1.32) return null;
    const overlapRatio = repeatedLen / totalLen;
    if (overlapRatio > 0.11) return null;

    const area = Math.abs(polygonArea(xyPoly));
    const compactness = Math.min(1, (4 * Math.PI * area) / (totalLen * totalLen + 1));
    if (compactness < 0.12) return null;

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
          const outdoorScore = isRain ? (st.outdoor ? -0.15 : 0.25) : st.outdoor ? 0.55 : 0;
          const score = (hasDirectSun ? st.sunRatio * 1.6 : 0) + outdoorScore - minD / 140;
          if (score > bestStopScore) {
            bestStopScore = score;
            bestStop = { ...st, detourMeters: Math.round(minD) };
          }
        }
      }
    }

    const avgSun = sunLen / totalLen;
    const avgPleasant = pleasantLen / totalLen;
    const busyRatio = busyLen / totalLen;
    const distAccuracy = 1 - Math.min(1, Math.abs(totalLen - targetDist) / (targetDist * 0.4));

    const sunTerm = hasDirectSun ? avgSun * (1.2 + sunPriority * 2.2) * sunScale : 0;
    const pleasantTerm = avgPleasant * (hasDirectSun ? 2.0 - sunPriority * 0.5 : 2.3);
    const spotBonus = Math.min(
      0.75,
      passedSpots.length * 0.22 + (!isRain && passedSpots.some((s) => s.type === 'quai') ? 0.22 : 0)
    );
    const shapeTerm = Math.min(0.65, compactness) * 0.85;
    const busyPenalty = busyRatio * 2.2;
    const overlapPenalty = overlapRatio * 3.0;
    const stopBonus = activeStopType ? (bestStop ? 0.75 + (hasDirectSun ? bestStop.sunRatio * 0.45 : 0) : -0.9) : 0;

    return {
      edgeSeq,
      edgeSet: new Set(edgeSeq),
      totalLen,
      durationMin: Math.round(totalLen / (WALK_SPEED_MPS * 60)),
      sunPct: hasDirectSun ? Math.round(avgSun * sunshineFactor * 100) : 0,
      pleasantPct: Math.round(avgPleasant * 100),
      busyPct: Math.round(busyRatio * 100),
      overlapPct: Math.round(overlapRatio * 100),
      passedSpots: passedSpots
        .sort((a, b) => (b.curated ? 1 : 0) - (a.curated ? 1 : 0) || b.sunRatio - a.sunRatio)
        .slice(0, 4),
      highlights: [...highlightSet].slice(0, 4),
      stop: bestStop,
      segments,
      totalScore:
        sunTerm + pleasantTerm + spotBonus + shapeTerm + distAccuracy * 0.55 + stopBonus - busyPenalty - overlapPenalty,
    };
  }

  private formatLoopForClient(
    loop: ScoredLoop,
    idx: number,
    startNode: CoreNode,
    usedTitles: Set<string>,
    weather: SolarWeatherState,
    hasDirectSun: boolean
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
      title = hasDirectSun ? `Balade soleil #${idx + 1}` : `Balade calme #${idx + 1}`;
    }
    if (usedTitles.has(title)) title = `${title} (${idx + 1})`;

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

    const stopMeta = loop.stop ? STOP_META[loop.stop.category] : null;

    return {
      id: `loop-${idx + 1}`,
      mode: 'loop' as RouteMode,
      rank: idx + 1,
      title,
      distanceMeters: Math.round(loop.totalLen),
      durationMin: loop.durationMin,
      sunPct: hasDirectSun ? loop.sunPct : 0,
      skyCondition: weather.skyCondition,
      hasDirectSun,
      pleasantPct: loop.pleasantPct,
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
          }
        : null,
      segments: loop.segments,
      fullCoords,
      gmapsUrl,
    };
  }

  /**
   * Generate up to 3 distinct pedestrian routes from Point A to Point B:
   * 1. Sunny & pleasant (optimizes sun + calm streets/plazas/quais)
   * 2. Direct / fast (balanced shortest path for comparison)
   * 3. Alternative sunny route (or routed via a sunny stop along the corridor A -> B)
   */
  generatePointToPoint(params: {
    startLon: number;
    startLat: number;
    endLon: number;
    endLat: number;
    sun: SunPosition;
    weather: SolarWeatherState;
    sunPriority?: number;
    stopType?: StopCategory;
  }): {
    error?: string;
    elapsedMs: number;
    start: { lon: number; lat: number };
    destination: { lon: number; lat: number };
    targetDist: number;
    evaluatedCount: number;
    validCount: number;
    loops: RouteLoop[];
  } {
    const t0 = performance.now();
    const { startLon, startLat, endLon, endLat, sun, weather, sunPriority = 0.7, stopType = 'none' } = params;
    const hasDirectSun = sun.isDay && weather.hasDirectSun;
    const isRain = weather.skyCondition === 'rain';
    const sunshineFactor = hasDirectSun ? weather.sunshineFactor : 0;
    const sunScale = hasDirectSun ? 0.35 + 0.65 * sunshineFactor : 0;

    const [sx, sy] = this.toLocal(startLon, startLat);
    const [ex, ey] = this.toLocal(endLon, endLat);
    const startIdx = this.findNearestNode(sx, sy, 320);
    const endIdx = this.findNearestNode(ex, ey, 320);

    if (startIdx === -1 || endIdx === -1) {
      return {
        error: 'Départ ou destination hors de la zone Bordeaux couverte.',
        elapsedMs: Math.round(performance.now() - t0),
        start: { lon: startLon, lat: startLat },
        destination: { lon: endLon, lat: endLat },
        targetDist: 0,
        evaluatedCount: 0,
        validCount: 0,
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
        loops: [],
      };
    }

    const midNode: CoreNode = {
      idx: -1,
      osmId: -1,
      x: (startNode.x + endNode.x) * 0.5,
      y: (startNode.y + endNode.y) * 0.5,
      lon: (startNode.lon + endNode.lon) * 0.5,
      lat: (startNode.lat + endNode.lat) * 0.5,
    };
    const searchRadius = Math.min(2800, Math.max(950, straightDist * 0.85 + 450));
    const { sunRatio, edgeSampleBits } = this.evaluateEdgeSun(midNode, searchRadius, sun, hasDirectSun);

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
        const shadePen = hasDirectSun ? 1 + (1 - sr) * effSunW : 1;
        const pleasantPen = 1 + (1 - e.pleasantness) * calmW;
        const busyExtra = e.isBusy ? busyMult : 1.0;
        const bonus = isRain
          ? e.isWaterfront
            ? 1.18
            : e.isPlazaEdge
              ? 0.88
              : 1.0
          : e.isWaterfront
            ? 0.75
            : e.isPlazaEdge
              ? 0.82
              : 1.0;
        arr[i] = e.len * shadePen * pleasantPen * busyExtra * bonus;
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
        ? this.shadowEngine.evaluateSpotSun(sp.xy[0], sp.xy[1], sp.radius, sun) * sunshineFactor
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
    const evaluatedStops: EvaluatedStop[] = [];
    if (activeStopType) {
      for (const st of this.anchoredStops) {
        if (st.category !== activeStopType) continue;
        const dA = Math.hypot(st.xy[0] - startNode.x, st.xy[1] - startNode.y);
        const dB = Math.hypot(st.xy[0] - endNode.x, st.xy[1] - endNode.y);
        if (dA < 70 || dB < 70 || dA + dB > maxEllipse) continue;
        const stSun = hasDirectSun
          ? this.shadowEngine.evaluateSpotSun(st.xy[0], st.xy[1], st.category === 'park' ? 30 : 10, sun) *
            sunshineFactor
          : 0;
        evaluatedStops.push({
          ...st,
          distFromStart: Math.round(dA),
          sunPct: hasDirectSun ? Math.round(stSun * 100) : 0,
          sunRatio: stSun,
          angle: 0,
        });
      }
      evaluatedStops.sort((a, b) => {
        const outdoorA = isRain ? (a.outdoor ? -0.15 : 0.25) : a.outdoor ? 0.45 : 0;
        const outdoorB = isRain ? (b.outdoor ? -0.15 : 0.25) : b.outdoor ? 0.45 : 0;
        return (hasDirectSun ? b.sunRatio * 1.6 : 0) + outdoorB - ((hasDirectSun ? a.sunRatio * 1.6 : 0) + outdoorA);
      });
    }

    const candidates: { edgeSeq: number[]; nodeSeq: number[]; badge: string; forcedStop?: EvaluatedStop }[] = [];

    // 1. Primary route (sunny & pleasant when sunny; calm & sheltered otherwise)
    const rPrimary = this.dijkstra(startIdx, endIdx, primaryCost, null, null);
    if (rPrimary) {
      const primaryBadge = hasDirectSun
        ? weather.skyCondition === 'sunny'
          ? 'Soleil & agréable'
          : 'Éclaircies & agréable'
        : isRain
          ? 'Calme & abrité'
          : 'Plus agréable';
      candidates.push({ ...rPrimary, badge: primaryBadge });
    }

    // 2. Max-sun variant (only when direct sun is present)
    if (maxSunCost) {
      const rMaxSun = this.dijkstra(startIdx, endIdx, maxSunCost, null, null);
      if (rMaxSun) candidates.push({ ...rMaxSun, badge: 'Max soleil' });
    }

    // 3. Direct / fastest route
    const rDirect = this.dijkstra(startIdx, endIdx, directCost, null, null);
    if (rDirect) candidates.push({ ...rDirect, badge: 'Plus direct' });

    // 4. Alternative corridor (avoiding rPrimary edges)
    if (rPrimary) {
      const used = new Set(rPrimary.edgeSeq);
      const pen = this.markCorridorPenalty(rPrimary.nodeSeq, startIdx, new Set([startIdx, endIdx]));
      const rAlt = this.dijkstra(startIdx, endIdx, primaryCost, used, pen);
      if (rAlt) candidates.push({ ...rAlt, badge: 'Variante calme' });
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
            .filter((s) => s.sunRatio >= 0.25 && s.distFromStart >= 120)
            .sort((a, b) => b.sunRatio - a.sunRatio)[0]
        : evaluatedSpots
            .filter((s) => s.distFromStart >= 120 && (!isRain || s.type !== 'quai'))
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
        pleasantLen += edge.len * edge.pleasantness;
        if (edge.isBusy) busyLen += edge.len;
        if (edge.spotTag) highlightSet.add(edge.spotTag);

        for (let p = 0; p < pts.length; p++) {
          if (i === 0 || p > 0) xyPoly.push([pts[p][0], pts[p][1]]);
        }

        const bits = edgeSampleBits[eid];
        const numSamples = bits ? bits.length : 1;
        for (let p = 1; p < pts.length; p++) {
          const frac = (p - 0.5) / (pts.length - 1);
          const sIdx = Math.min(numSamples - 1, Math.floor((forward ? frac : 1 - frac) * numSamples));
          const inSun = hasDirectSun && bits ? bits[sIdx] === 1 : false;
          const c0: [number, number] = [pts[p - 1][2], pts[p - 1][3]];
          const c1: [number, number] = [pts[p][2], pts[p][3]];
          const lastSeg = segments[segments.length - 1];
          if (lastSeg && lastSeg.inSun === inSun) lastSeg.coords.push(c1);
          else segments.push({ inSun, coords: [c0, c1] });
        }
      }

      // Reject absurdly long detours (> 1.65x direct path)
      if (totalLen > baseDirectLen * 1.65 + 220) continue;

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
            const outdoorScore = isRain ? (st.outdoor ? -0.15 : 0.25) : st.outdoor ? 0.5 : 0;
            const sc = (hasDirectSun ? st.sunRatio * 1.6 : 0) + outdoorScore - minD / 140;
            if (sc > bestScore) {
              bestScore = sc;
              bestStop = { ...st, detourMeters: Math.round(minD) };
            }
          }
        }
      }

      const avgSun = sunLen / totalLen;
      const avgPleasant = pleasantLen / totalLen;
      const busyRatio = busyLen / totalLen;
      const detourPenalty = Math.max(0, totalLen / baseDirectLen - 1) * 1.5;
      const stopBonus = activeStopType ? (bestStop ? 0.8 + (hasDirectSun ? bestStop.sunRatio * 0.4 : 0) : -0.6) : 0;

      evaluated.push({
        badge: c.badge,
        edgeSeq: c.edgeSeq,
        edgeSet: new Set(c.edgeSeq),
        totalLen,
        durationMin: Math.max(1, Math.round(totalLen / (WALK_SPEED_MPS * 60))),
        sunPct: hasDirectSun ? Math.round(avgSun * sunshineFactor * 100) : 0,
        pleasantPct: Math.round(avgPleasant * 100),
        busyPct: Math.round(busyRatio * 100),
        overlapPct: 0,
        passedSpots: passedSpots
          .sort((a, b) => (b.curated ? 1 : 0) - (a.curated ? 1 : 0) || b.sunRatio - a.sunRatio)
          .slice(0, 4),
        highlights: [...highlightSet].slice(0, 4),
        stop: bestStop,
        segments,
        totalScore:
          (hasDirectSun ? avgSun * (1.5 + sunPriority * 2.0) * sunScale : 0) +
          avgPleasant * (hasDirectSun ? 1.6 : 2.1) +
          stopBonus -
          detourPenalty -
          busyRatio * 1.8,
      });
    }

    evaluated.sort((a, b) => b.totalScore - a.totalScore);

    // Pick up to 3 genuinely distinct routes (similarity < 0.72)
    const selected: (ScoredLoop & { badge: string })[] = [];
    for (const item of evaluated) {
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
        sunPct: hasDirectSun ? item.sunPct : 0,
        skyCondition: weather.skyCondition,
        hasDirectSun,
        pleasantPct: item.pleasantPct,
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
            }
          : null,
        segments: item.segments,
        fullCoords,
        gmapsUrl,
      };
    });

    return {
      elapsedMs: Math.round(performance.now() - t0),
      start: { lon: startNode.lon, lat: startNode.lat },
      destination: { lon: endNode.lon, lat: endNode.lat },
      targetDist: Math.round(baseDirectLen),
      evaluatedCount: candidates.length,
      validCount: evaluated.length,
      loops: formatted,
    };
  }
}

function shortenSpotName(name: string): string {
  return name
    .replace(/^Place du Marché des /i, '')
    .replace(/^Place des Martyrs de la /i, 'Saint-Seurin / ')
    .replace(/^Place de la /i, '')
    .replace(/^Place des /i, '')
    .replace(/^Place du /i, '')
    .replace(/^Place /i, '')
    .replace(/^Esplanade des /i, '')
    .replace(/ & Miroir d’Eau/i, '')
    .replace(/ & Quai des Queyries/i, '');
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
