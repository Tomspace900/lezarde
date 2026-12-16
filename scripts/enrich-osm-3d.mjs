#!/usr/bin/env node
/**
 * Generic, city-agnostic OpenStreetMap Simple 3D Buildings (S3DB) enrichment pipeline.
 *
 * Reads ANY city's base LoD1 `data/buildings.json` (using its `meta.bbox` and local projection),
 * fetches OSM `building:part` + 3D-tagged `building` ways/relations (`height`, `min_height`,
 * `roof:shape`, `roof:height`, `roof:orientation`, `roof:direction`, `roof:material`,
 * `roof:colour`, `building:colour`, `building:material`) via Overpass, and merges them
 * cleanly into a hybrid LoD1+LoD2 dataset:
 *
 *   1. Coarse base footprints covered by OSM `building:part` volumes are replaced by the
 *      multi-part 3D geometry so flat boxes never poke through naves, towers, or spires.
 *   2. Coarse base footprints matching an OSM `building` with explicit 3D roof geometry
 *      (pyramidal, gabled, hipped, dome, mansard, skillion, round) or a verified taller
 *      height (e.g. bell towers / spires / landmarks) are upgraded to the OSM 3D volume.
 *   3. Base footprints matching an OSM `building` with only material/color tags keep their
 *      accurate base height and inherit the roof/wall material palette.
 *   4. All other base footprints remain intact (100% city coverage preserved).
 *
 * Works identically for any city (Bordeaux, Paris, Lyon, Lisbon, New York, etc.).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
const BUILDINGS_PATH = path.join(DATA_DIR, 'buildings.json');
const BASE_BACKUP_PATH = path.join(DATA_DIR, 'buildings.base.json');

// Compact numeric enums shared with server & WebGL engine
// RoofShape: 0=flat, 1=pyramidal/cone, 2=gabled, 3=hipped, 4=dome/onion, 5=skillion, 6=mansard, 7=round
const ROOF_SHAPE_MAP = {
  flat: 0,
  pyramidal: 1,
  cone: 1,
  gabled: 2,
  saltbox: 2,
  'gambrel': 2,
  hipped: 3,
  'half-hipped': 3,
  dome: 4,
  onion: 4,
  skillion: 5,
  lean_to: 5,
  mansard: 6,
  round: 7,
  quadruple_saltbox: 3,
};

// RoofMaterial: 0=default, 1=slate, 2=terracotta/tiles, 3=metal/zinc/copper, 4=stone
const ROOF_MATERIAL_MAP = {
  slate: 1,
  roof_tiles: 2,
  tile: 2,
  tiles: 2,
  terracotta: 2,
  clay: 2,
  brick: 2,
  metal: 3,
  zinc: 3,
  copper: 3,
  lead: 3,
  steel: 3,
  aluminium: 3,
  tin: 3,
  stone: 4,
  sandstone: 4,
  limestone: 4,
  concrete: 4,
  marble: 4,
  plaster: 4,
};

const NAMED_COLORS = {
  white: 0xf7f4ee,
  ivory: 0xf6efe2,
  beige: 0xe6dac4,
  cream: 0xf2e8d5,
  sand: 0xe2d2b5,
  tan: 0xd6bfa0,
  wheat: 0xe7d4b3,
  yellow: 0xe8d49c,
  ochre: 0xd5a865,
  salmon: 0xd99e82,
  orange: 0xc97f54,
  terracotta: 0xb86f4c,
  red: 0xa85844,
  brown: 0x8f6b52,
  grey: 0x9aa0a6,
  gray: 0x9aa0a6,
  lightgrey: 0xc8ccd0,
  lightgray: 0xc8ccd0,
  darkgrey: 0x676f77,
  darkgray: 0x676f77,
  slate: 0x5c6977,
  slategray: 0x5c6977,
  slategrey: 0x5c6977,
  blue: 0x5d728a,
  black: 0x454c54,
  green: 0x5a7d6c,
  copper: 0x5e8c7a,
};

const COMPASS_DEG = {
  N: 0,
  NNE: 22.5,
  NE: 45,
  ENE: 67.5,
  E: 90,
  ESE: 112.5,
  SE: 135,
  SSE: 157.5,
  S: 180,
  SSW: 202.5,
  SW: 225,
  WSW: 247.5,
  W: 270,
  WNW: 292.5,
  NW: 315,
  NNW: 337.5,
};

function parseMeters(val) {
  if (val == null) return NaN;
  const s = String(val).trim().toLowerCase().replace(',', '.');
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*(m|ft|'|cm)?$/);
  if (!m) {
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : NaN;
  }
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return NaN;
  if (m[2] === 'ft' || m[2] === "'") return n * 0.3048;
  if (m[2] === 'cm') return n * 0.01;
  return n;
}

function parseColorHex(val) {
  if (!val) return 0;
  const s = String(val).trim().toLowerCase();
  if (NAMED_COLORS[s] !== undefined) return NAMED_COLORS[s];
  const hex = s.startsWith('#') ? s.slice(1) : s;
  if (/^[0-9a-f]{6}$/.test(hex)) {
    return parseInt(hex, 16);
  }
  if (/^[0-9a-f]{3}$/.test(hex)) {
    const full = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    return parseInt(full, 16);
  }
  return 0;
}

function parseRoofDirectionDeg(tags) {
  const raw = tags['roof:direction'];
  if (raw != null) {
    const s = String(raw).trim().toUpperCase();
    if (COMPASS_DEG[s] !== undefined) return COMPASS_DEG[s];
    const n = parseFloat(s);
    if (Number.isFinite(n)) return ((n % 360) + 360) % 360;
  }
  return null;
}

function parseRoofShape(tags) {
  const raw = tags['roof:shape'];
  if (!raw) return 0;
  const key = String(raw).trim().toLowerCase();
  return ROOF_SHAPE_MAP[key] ?? 0;
}

function parseRoofMaterial(tags) {
  const raw = tags['roof:material'];
  if (raw) {
    const key = String(raw).trim().toLowerCase();
    if (ROOF_MATERIAL_MAP[key] !== undefined) return ROOF_MATERIAL_MAP[key];
  }
  const col = parseColorHex(tags['roof:colour'] || tags['roof:color']);
  if (col) {
    const r = (col >> 16) & 255;
    const g = (col >> 8) & 255;
    const b = col & 255;
    // Light warm stone / sandstone / beige (e.g. #d9bc9a) -> stone, not terracotta
    if (r >= 190 && g >= 165 && b >= 130) return 4;
    // Deep reddish / clay / terracotta
    if (r > g + 35 && r > b + 50 && g < 155) return 2;
    // Cool dark slate
    if (b >= r && r < 130 && g < 140) return 1;
  }
  return 0;
}

function polygonStats(ring) {
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  const n = ring.length - 1;
  for (let i = 0; i < n; i++) {
    const x0 = ring[i][0];
    const y0 = ring[i][1];
    const x1 = ring[i + 1][0];
    const y1 = ring[i + 1][1];
    const cross = x0 * y1 - x1 * y0;
    area2 += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x0 > maxX) maxX = x0;
    if (y0 > maxY) maxY = y0;
  }
  const area = Math.abs(area2) * 0.5;
  if (Math.abs(area2) > 1e-4) {
    cx /= 3 * area2;
    cy /= 3 * area2;
  } else {
    cx = (minX + maxX) * 0.5;
    cy = (minY + maxY) * 0.5;
  }
  return { area, cx, cy, bbox: [minX, minY, maxX, maxY] };
}

function pointInRing(x, y, ring) {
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

function bboxOverlapRatio(a, b) {
  const ix0 = Math.max(a[0], b[0]);
  const iy0 = Math.max(a[1], b[1]);
  const ix1 = Math.min(a[2], b[2]);
  const iy1 = Math.min(a[3], b[3]);
  if (ix1 <= ix0 || iy1 <= iy0) return { inter: 0, iou: 0, coverA: 0, coverB: 0 };
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const areaA = Math.max(1e-3, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1e-3, (b[2] - b[0]) * (b[3] - b[1]));
  return {
    inter,
    iou: inter / (areaA + areaB - inter),
    coverA: inter / areaA,
    coverB: inter / areaB,
  };
}

async function fetchOverpassWithFallback(query) {
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];
  let lastErr = null;
  for (const ep of endpoints) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        console.log(`  Querying ${ep} (attempt ${attempt + 1})...`);
        const res = await fetch(ep, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Accept: 'application/json',
            'User-Agent': 'Lezarde3DEnricher/1.0 (generic OSM S3DB pipeline)',
          },
          body: 'data=' + encodeURIComponent(query),
          signal: AbortSignal.timeout(90000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
        }
        const json = await res.json();
        if (json && Array.isArray(json.elements)) return json;
        throw new Error('Malformed Overpass response');
      } catch (err) {
        lastErr = err;
        console.warn(`    Failed (${ep}): ${err.message}`);
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
  }
  throw lastErr ?? new Error('All Overpass endpoints failed');
}

function buildRingFromNodeIds(nodeIds, nodesById, toLocal) {
  if (!nodeIds || nodeIds.length < 4) return null;
  const ring = [];
  for (let i = 0; i < nodeIds.length; i++) {
    const nd = nodesById.get(nodeIds[i]);
    if (!nd) return null;
    const xy = toLocal(nd.lon, nd.lat);
    if (ring.length > 0) {
      const prev = ring[ring.length - 1];
      if (Math.abs(xy[0] - prev[0]) < 1e-3 && Math.abs(xy[1] - prev[1]) < 1e-3) continue;
    }
    ring.push(xy);
  }
  if (ring.length < 3) return null;
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (Math.abs(first[0] - last[0]) > 1e-3 || Math.abs(first[1] - last[1]) > 1e-3) {
    ring.push([first[0], first[1]]);
  }
  return ring.length >= 4 ? ring : null;
}

function parseOsmBuilding3D(tags, ring, isPart) {
  const stats = polygonStats(ring);
  if (stats.area < 1.5) return null;

  let h = parseMeters(tags.height);
  const levels = parseFloat(tags['building:levels']);
  const roofLevels = parseFloat(tags['roof:levels']);
  let minH = parseMeters(tags.min_height);
  if (!Number.isFinite(minH) || minH < 0) {
    const minLevels = parseFloat(tags['building:min_level']);
    minH = Number.isFinite(minLevels) && minLevels > 0 ? minLevels * 3.1 : 0;
  }

  const roofShape = parseRoofShape(tags);
  let roofH = parseMeters(tags['roof:height']);
  if (!Number.isFinite(roofH) || roofH < 0) {
    if (Number.isFinite(roofLevels) && roofLevels > 0) {
      roofH = roofLevels * 2.6;
    } else if (roofShape > 0) {
      // Standard S3DB fallback roof height based on footprint span & shape
      const span = Math.min(stats.bbox[2] - stats.bbox[0], stats.bbox[3] - stats.bbox[1]);
      if (roofShape === 1) roofH = Math.min(span * 0.75, 10);
      else if (roofShape === 4) roofH = Math.min(span * 0.5, 12);
      else roofH = Math.min(Math.max(1.8, span * 0.24), 5.5);
    } else {
      roofH = 0;
    }
  }

  const hasExplicitHeight = Number.isFinite(h) && h > 0;
  if (!hasExplicitHeight) {
    if (Number.isFinite(levels) && levels > 0) {
      h = levels * 3.1 + (roofH > 0 ? roofH : 0);
    } else if (isPart) {
      // Skip building:parts that specify neither height nor levels
      return null;
    } else {
      h = 0; // Signals: inherit height from base dataset!
    }
  }

  if (h > 0 && roofH > 0) {
    // Clamp roofH so eave height stays >= minH
    const maxRoof = Math.max(0, h - minH);
    if (roofH > maxRoof) roofH = maxRoof;
  }

  const roofMat = parseRoofMaterial(tags);
  const roofCol = parseColorHex(tags['roof:colour'] || tags['roof:color']);
  const wallCol = parseColorHex(tags['building:colour'] || tags['building:color']);
  const roofAcross = String(tags['roof:orientation'] || '').trim().toLowerCase() === 'across';
  const roofDirDeg = parseRoofDirectionDeg(tags);

  const has3DGeometry =
    isPart ||
    roofShape > 0 ||
    minH > 0.2 ||
    (hasExplicitHeight && h >= 18);

  const hasVisualMeta = roofMat > 0 || roofCol > 0 || wallCol > 0 || roofShape > 0;
  if (!has3DGeometry && !hasVisualMeta && !hasExplicitHeight) return null;

  return {
    isPart,
    hasExplicitHeight,
    has3DGeometry,
    h: h > 0 ? Math.round(h * 10) / 10 : 0,
    mh: minH > 0.1 ? Math.round(minH * 10) / 10 : 0,
    rs: roofShape,
    rh: roofH > 0.1 ? Math.round(roofH * 10) / 10 : 0,
    ro: roofAcross ? 1 : 0,
    rd: roofDirDeg !== null ? Math.round(roofDirDeg) : -1,
    rm: roofMat,
    rc: roofCol,
    wc: wallCol,
    b: stats.bbox,
    r: ring,
    area: stats.area,
    cx: stats.cx,
    cy: stats.cy,
  };
}

function buildSpatialGrid(items, cellSize = 60) {
  const grid = new Map();
  for (let i = 0; i < items.length; i++) {
    const [minX, minY, maxX, maxY] = items[i].b;
    const cx0 = Math.floor(minX / cellSize);
    const cx1 = Math.floor(maxX / cellSize);
    const cy0 = Math.floor(minY / cellSize);
    const cy1 = Math.floor(maxY / cellSize);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = `${cx},${cy}`;
        let arr = grid.get(key);
        if (!arr) {
          arr = [];
          grid.set(key, arr);
        }
        arr.push(i);
      }
    }
  }
  return { grid, cellSize };
}

function queryGrid(spatial, bbox) {
  const { grid, cellSize } = spatial;
  const cx0 = Math.floor(bbox[0] / cellSize);
  const cx1 = Math.floor(bbox[2] / cellSize);
  const cy0 = Math.floor(bbox[1] / cellSize);
  const cy1 = Math.floor(bbox[3] / cellSize);
  const seen = new Set();
  const out = [];
  for (let cx = cx0; cx <= cx1; cx++) {
    for (let cy = cy0; cy <= cy1; cy++) {
      const arr = grid.get(`${cx},${cy}`);
      if (!arr) continue;
      for (let i = 0; i < arr.length; i++) {
        const idx = arr[i];
        if (!seen.has(idx)) {
          seen.add(idx);
          out.push(idx);
        }
      }
    }
  }
  return out;
}

function toStoredBuilding(entry) {
  const out = {
    h: entry.h,
    b: entry.b,
    r: entry.r,
  };
  if (entry.mh && entry.mh > 0.1) out.mh = entry.mh;
  if (entry.rs) out.rs = entry.rs;
  if (entry.rh && entry.rh > 0.1) out.rh = entry.rh;
  if (entry.ro) out.ro = entry.ro;
  if (entry.rd !== undefined && entry.rd >= 0) out.rd = entry.rd;
  if (entry.rm) out.rm = entry.rm;
  if (entry.rc) out.rc = entry.rc;
  if (entry.wc) out.wc = entry.wc;
  if (entry.osm) out.osm = 1;
  return out;
}

async function main() {
  const t0 = performance.now();

  // Preserve pristine base LoD1 buildings so this script is 100% idempotent & re-runnable
  // while never reusing a stale backup after a fresh `npm run fetch-data` run.
  const currentRaw = await fs.readFile(BUILDINGS_PATH, 'utf8');
  const currentParsed = JSON.parse(currentRaw);
  let baseData;
  if (!currentParsed.meta?.osm3dEnrichedAt) {
    baseData = currentParsed;
    await fs.writeFile(BASE_BACKUP_PATH, currentRaw);
    console.log('Backed up pristine base LoD1 dataset to data/buildings.base.json');
  } else {
    try {
      const backupRaw = await fs.readFile(BASE_BACKUP_PATH, 'utf8');
      baseData = JSON.parse(backupRaw);
      console.log('Using preserved base LoD1 dataset: data/buildings.base.json');
    } catch {
      baseData = currentParsed;
    }
  }
  const { meta } = baseData;
  const baseBuildings = baseData.buildings;
  console.log(
    `Loaded ${baseBuildings.length} base LoD1 buildings for ${meta.city} (bbox: ${meta.bbox.south},${meta.bbox.west},${meta.bbox.north},${meta.bbox.east})`
  );

  const toLocal = (lon, lat) => [
    Math.round((lon - meta.center.lon) * meta.metersPerDegLon * 100) / 100,
    Math.round((lat - meta.center.lat) * meta.metersPerDegLat * 100) / 100,
  ];

  // Query ALL OSM Simple 3D Buildings features in meta.bbox in a single lightweight Overpass call
  const bboxStr = `${meta.bbox.south},${meta.bbox.west},${meta.bbox.north},${meta.bbox.east}`;
  const query = `[out:json][timeout:90];
(
  way["building:part"]["building:part"!="no"](${bboxStr});
  way["building"]["roof:shape"]["roof:shape"!="flat"](${bboxStr});
  way["building"]["roof:height"](${bboxStr});
  way["building"]["height"](${bboxStr});
  way["building"]["roof:material"](${bboxStr});
  way["building"]["roof:colour"](${bboxStr});
  way["building"]["building:colour"](${bboxStr});
);
out body;
>;
out skel qt;`;

  console.log('Fetching OSM Simple 3D Buildings (S3DB) for entire city bbox...');
  const osm = await fetchOverpassWithFallback(query);
  console.log(`Received ${osm.elements.length} OSM elements.`);

  const nodesById = new Map();
  for (const el of osm.elements) {
    if (el.type === 'node') nodesById.set(el.id, el);
  }

  const osmParts = [];
  const osmBuildings = [];

  for (const el of osm.elements) {
    if (el.type !== 'way' || !el.tags || !el.nodes) continue;
    const isPart = Boolean(el.tags['building:part'] && el.tags['building:part'] !== 'no');
    const ring = buildRingFromNodeIds(el.nodes, nodesById, toLocal);
    if (!ring) continue;
    const parsed = parseOsmBuilding3D(el.tags, ring, isPart);
    if (!parsed) continue;
    if (isPart) osmParts.push(parsed);
    else osmBuildings.push(parsed);
  }

  console.log(
    `Parsed ${osmParts.length} OSM building:part volumes and ${osmBuildings.length} OSM 3D-tagged buildings.`
  );

  // Build spatial index over base LoD1 buildings
  const baseSpatial = buildSpatialGrid(baseBuildings, 60);
  const baseRemoved = new Uint8Array(baseBuildings.length);
  const baseUpgraded = baseBuildings.map((b) => ({ ...b }));

  // 1. Identify base LoD1 footprints covered by OSM `building:part` volumes
  //    (e.g., cathedrals, basilicas, museums, multi-tier landmarks).
  //    Rule: if one or more OSM building:part centroids fall inside a base footprint AND
  //    the union of those parts covers >= 30% of the base footprint (or >= 2 distinct parts
  //    sit inside it), replace the coarse flat base footprint with the detailed OSM parts!
  const partsByBaseIdx = new Map();
  for (let pIdx = 0; pIdx < osmParts.length; pIdx++) {
    const part = osmParts[pIdx];
    const candidates = queryGrid(baseSpatial, part.b);
    for (const bIdx of candidates) {
      const base = baseBuildings[bIdx];
      const ov = bboxOverlapRatio(part.b, base.b);
      if (ov.inter <= 0) continue;
      if (pointInRing(part.cx, part.cy, base.r) || ov.coverA >= 0.45) {
        let list = partsByBaseIdx.get(bIdx);
        if (!list) {
          list = [];
          partsByBaseIdx.set(bIdx, list);
        }
        list.push(part);
      }
    }
  }

  let replacedByPartsCount = 0;
  for (const [bIdx, parts] of partsByBaseIdx.entries()) {
    const base = baseBuildings[bIdx];
    const baseArea = polygonStats(base.r).area;
    let sumPartArea = 0;
    for (const p of parts) sumPartArea += p.area;
    if (parts.length >= 2 || sumPartArea >= baseArea * 0.35) {
      baseRemoved[bIdx] = 1;
      replacedByPartsCount++;
    }
  }

  // 2. Match OSM `building` ways (non-part) with explicit 3D roof shapes, heights, or colors
  //    Skip any OSM building outline that is already decomposed by `building:part` volumes!
  const partsSpatial = buildSpatialGrid(osmParts, 50);
  const baseGeometryUpgraded = new Uint8Array(baseBuildings.length);
  const addedOsmBuildings = [];
  let upgradedWith3DCount = 0;
  let enrichedStyleOnlyCount = 0;

  for (const ob of osmBuildings) {
    // Check if this OSM building outline is itself covered by >= 2 OSM building:parts
    const nearParts = queryGrid(partsSpatial, ob.b);
    let innerPartsCount = 0;
    let innerPartsArea = 0;
    for (const pIdx of nearParts) {
      const p = osmParts[pIdx];
      if (pointInRing(p.cx, p.cy, ob.r)) {
        innerPartsCount++;
        innerPartsArea += p.area;
      }
    }
    if (innerPartsCount >= 2 || innerPartsArea >= ob.area * 0.45) {
      // Its building:parts already represent it in full LoD2 detail — skip the parent envelope!
      continue;
    }

    // Find best matching base LoD1 building
    const candidates = queryGrid(baseSpatial, ob.b);
    let bestIdx = -1;
    let bestScore = 0;
    for (const bIdx of candidates) {
      if (baseRemoved[bIdx]) continue;
      const base = baseBuildings[bIdx];
      const ov = bboxOverlapRatio(ob.b, base.b);
      if (ov.inter <= 0) continue;
      const score =
        ov.iou +
        (pointInRing(ob.cx, ob.cy, base.r) ? 0.25 : 0) +
        (pointInRing((base.b[0] + base.b[2]) * 0.5, (base.b[1] + base.b[3]) * 0.5, ob.r) ? 0.15 : 0);
      if (score > bestScore && (ov.iou >= 0.22 || ov.coverA >= 0.5 || ov.coverB >= 0.5)) {
        bestScore = score;
        bestIdx = bIdx;
      }
    }

    const wantsGeometryUpgrade =
      ob.rs > 0 ||
      ob.mh > 0.2 ||
      (ob.hasExplicitHeight && (bestIdx < 0 || ob.h > baseBuildings[bestIdx].h * 1.18 + 2.5));

    if (bestIdx >= 0) {
      const base = baseUpgraded[bestIdx];
      if (wantsGeometryUpgrade && !baseGeometryUpgraded[bestIdx]) {
        const finalH = ob.hasExplicitHeight ? Math.max(ob.h, base.h) : base.h;
        let finalRoofH = ob.rh;
        if (ob.rs > 0 && finalRoofH <= 0) {
          const span = Math.min(ob.b[2] - ob.b[0], ob.b[3] - ob.b[1]);
          finalRoofH = Math.min(Math.max(1.8, span * 0.25), finalH * 0.45);
        }
        if (finalRoofH > finalH - ob.mh) finalRoofH = Math.max(0, finalH - ob.mh);

        baseUpgraded[bestIdx] = {
          h: Math.round(finalH * 10) / 10,
          mh: ob.mh,
          rs: ob.rs,
          rh: Math.round(finalRoofH * 10) / 10,
          ro: ob.ro,
          rd: ob.rd,
          rm: ob.rm,
          rc: ob.rc,
          wc: ob.wc,
          b: ob.b,
          r: ob.r,
          osm: 1,
        };
        baseGeometryUpgraded[bestIdx] = 1;
        upgradedWith3DCount++;
      } else if (wantsGeometryUpgrade && ob.h >= 3.0) {
        addedOsmBuildings.push({ ...ob, osm: 1 });
      } else {
        // Style/material enrichment only (keep base geometry + accurate base height)
        if (ob.rm && !base.rm) base.rm = ob.rm;
        if (ob.rc && !base.rc) base.rc = ob.rc;
        if (ob.wc && !base.wc) base.wc = ob.wc;
        enrichedStyleOnlyCount++;
      }
    } else if (wantsGeometryUpgrade && ob.h >= 3.0) {
      // OSM 3D landmark/tower missing from base dataset -> add directly
      addedOsmBuildings.push({ ...ob, osm: 1 });
    }
  }

  // Assemble final hybrid buildings array
  const finalBuildings = [];
  for (let i = 0; i < baseUpgraded.length; i++) {
    if (baseRemoved[i]) continue;
    finalBuildings.push(toStoredBuilding(baseUpgraded[i]));
  }
  for (const part of osmParts) {
    finalBuildings.push(toStoredBuilding({ ...part, osm: 1 }));
  }
  for (const extra of addedOsmBuildings) {
    finalBuildings.push(toStoredBuilding(extra));
  }

  const withRoofCount = finalBuildings.filter((b) => (b.rs ?? 0) > 0).length;
  let maxHeight = 0;
  for (let i = 0; i < finalBuildings.length; i++) {
    if (finalBuildings[i].h > maxHeight) maxHeight = finalBuildings[i].h;
  }

  const nextData = {
    meta: {
      ...meta,
      osm3dEnrichedAt: new Date().toISOString(),
    },
    buildings: finalBuildings,
  };

  await fs.writeFile(BUILDINGS_PATH, JSON.stringify(nextData));
  const elapsed = Math.round(performance.now() - t0);
  console.log(`\nDone in ${elapsed} ms!`);
  console.log(`  Base footprints replaced by OSM building:parts : ${replacedByPartsCount}`);
  console.log(`  OSM building:part volumes added                : ${osmParts.length}`);
  console.log(`  Base buildings upgraded to OSM 3D roofs/height : ${upgradedWith3DCount}`);
  console.log(`  Base buildings enriched with OSM colors/mat    : ${enrichedStyleOnlyCount}`);
  console.log(`  New OSM 3D landmarks added                     : ${addedOsmBuildings.length}`);
  console.log(`  Total hybrid buildings                         : ${finalBuildings.length}`);
  console.log(`  Buildings with pitched/3D roofs (LoD2)         : ${withRoofCount}`);
  console.log(`  Tallest structure in city                      : ${maxHeight} m`);
}

main().catch((err) => {
  console.error('OSM 3D enrichment failed:', err);
  process.exit(1);
});
