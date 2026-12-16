#!/usr/bin/env node
/**
 * Fetch and cache real Bordeaux data (Expanded V1 zone):
 * 1. IGN BD TOPO WFS buildings (real footprints + heights in meters)
 * 2. OpenStreetMap Overpass pedestrian network, plazas, parks, waterfront
 *    & multi-category stops: cafés, restaurants, bakeries/pastry, bars, parks.
 *
 * Covers: Saint-Michel, Victoire, Capucins, Sainte-Croix, Quais, Bourse,
 * Saint-Pierre, Quinconces, Jardin Public complet, Chartrons, Bacalan / Bassins à Flot,
 * Bastide / Parc aux Angéliques / Darwin, Pey-Berland, Mériadeck, Saint-Seurin, Nansouty.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');

// Reference origin: Bordeaux historic center (Place Saint-Michel)
export const CENTER = { lat: 44.8344, lon: -0.5653 };
const BBOX = {
  south: 44.8150,
  north: 44.8655,
  west: -0.6000,
  east: -0.5400,
};

const METERS_PER_DEG_LAT = 111132.92;
const METERS_PER_DEG_LON = 111319.49 * Math.cos((CENTER.lat * Math.PI) / 180);

function toLocal(lon, lat) {
  return [
    Math.round((lon - CENTER.lon) * METERS_PER_DEG_LON * 10) / 10,
    Math.round((lat - CENTER.lat) * METERS_PER_DEG_LAT * 10) / 10,
  ];
}

function roundCoord(v) {
  return Math.round(v * 1e6) / 1e6;
}

async function fetchWithRetry(url, options = {}, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      return res;
    } catch (err) {
      if (i === retries - 1) throw err;
      const wait = 1500 * (i + 1);
      console.warn(`  Retry ${i + 1}/${retries} after ${err.message} (waiting ${wait}ms)...`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

async function fetchIGNBuildings() {
  console.log('1/2 Fetching IGN BD TOPO buildings for expanded Bordeaux...');
  const gridX = 5;
  const gridY = 5;
  const stepLon = (BBOX.east - BBOX.west) / gridX;
  const stepLat = (BBOX.north - BBOX.south) / gridY;

  const tiles = [];
  for (let ix = 0; ix < gridX; ix++) {
    for (let iy = 0; iy < gridY; iy++) {
      tiles.push({
        west: BBOX.west + ix * stepLon,
        east: BBOX.west + (ix + 1) * stepLon,
        south: BBOX.south + iy * stepLat,
        north: BBOX.south + (iy + 1) * stepLat,
      });
    }
  }

  const seen = new Set();
  const buildings = [];

  const concurrency = 5;
  for (let i = 0; i < tiles.length; i += concurrency) {
    const batch = tiles.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(async (tile) => {
        const allFeatures = [];
        let startIndex = 0;
        const pageSize = 2500;
        while (true) {
          const url =
            `https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature` +
            `&TYPENAMES=BDTOPO_V3:batiment&OUTPUTFORMAT=application/json` +
            `&COUNT=${pageSize}&STARTINDEX=${startIndex}` +
            `&PROPERTYNAME=cleabs,hauteur,nombre_d_etages,geometrie` +
            `&BBOX=${tile.west.toFixed(6)},${tile.south.toFixed(6)},${tile.east.toFixed(6)},${tile.north.toFixed(6)},CRS:84`;
          const res = await fetchWithRetry(url);
          const json = await res.json();
          const feats = json.features || [];
          allFeatures.push(...feats);
          if (feats.length < pageSize) break;
          startIndex += pageSize;
        }
        return allFeatures;
      })
    );

    for (const feats of results) {
      for (const f of feats) {
        const id = f.properties?.cleabs || f.id;
        if (seen.has(id)) continue;
        seen.add(id);

        const props = f.properties || {};
        let h = Number(props.hauteur);
        if (!Number.isFinite(h) || h <= 0) {
          const floors = Number(props.nombre_d_etages);
          h = Number.isFinite(floors) && floors > 0 ? floors * 3.1 : 7.5;
        }
        if (h < 2.5) continue;

        const geom = f.geometry;
        if (!geom) continue;
        const polys =
          geom.type === 'MultiPolygon'
            ? geom.coordinates
            : geom.type === 'Polygon'
              ? [geom.coordinates]
              : [];

        for (const poly of polys) {
          const outer = poly[0];
          if (!outer || outer.length < 4) continue;

          const ring = [];
          let minX = Infinity,
            minY = Infinity,
            maxX = -Infinity,
            maxY = -Infinity;
          for (let k = 0; k < outer.length; k++) {
            const [lon, lat] = outer[k];
            const [x, y] = toLocal(lon, lat);
            ring.push([x, y]);
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
          if (maxX - minX < 1.5 && maxY - minY < 1.5) continue;

          buildings.push({
            h: Math.round(h * 10) / 10,
            b: [minX, minY, maxX, maxY],
            r: ring,
          });
        }
      }
    }
    console.log(
      `  Processed ${Math.min(i + concurrency, tiles.length)}/${tiles.length} tiles (${buildings.length} buildings)...`
    );
  }

  console.log(`  Total IGN buildings cached: ${buildings.length}`);
  return buildings;
}

async function fetchOSMData() {
  console.log('2/2 Fetching OpenStreetMap pedestrian network, plazas, parks & stops...');
  const bboxStr = `${BBOX.south},${BBOX.west},${BBOX.north},${BBOX.east}`;

  const query = `[out:json][timeout:90];
(
  // Walkable road/path network
  way["highway"~"^(pedestrian|footway|path|living_street|residential|unclassified|tertiary|secondary|primary|steps|cycleway|service)$"]["foot"!="no"]["access"!~"^(private|no)$"]["indoor"!="yes"](${bboxStr});

  // Plazas / Squares / Parks / Gardens
  way["place"="square"](${bboxStr});
  node["place"="square"](${bboxStr});
  way["highway"="pedestrian"]["area"="yes"](${bboxStr});
  way["leisure"~"^(park|garden)$"]["access"!="private"](${bboxStr});

  // Stops: Cafés, Restaurants, Bakeries/Pastry/Ice Cream, Bars/Pubs
  node["amenity"~"^(cafe|restaurant|bar|pub|ice_cream)$"](${bboxStr});
  way["amenity"~"^(cafe|restaurant|bar|pub|ice_cream)$"](${bboxStr});
  node["shop"~"^(coffee|bakery|pastry)$"](${bboxStr});
  way["shop"~"^(coffee|bakery|pastry)$"](${bboxStr});
);
out body;
>;
out skel qt;`;

  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];

  let osm = null;
  for (const ep of endpoints) {
    try {
      console.log(`  Querying ${ep}...`);
      const res = await fetchWithRetry(
        ep,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            Accept: 'application/json',
            'User-Agent': 'BordeauxSoleilV1/1.0 (personal sunny walking map)',
          },
          body: 'data=' + encodeURIComponent(query),
        },
        2
      );
      osm = await res.json();
      if (osm && osm.elements && osm.elements.length > 0) break;
    } catch (err) {
      console.warn(`  Endpoint failed (${ep}): ${err.message}`);
    }
  }
  if (!osm) throw new Error('All Overpass endpoints failed');

  console.log(`  OSM elements received: ${osm.elements.length}`);
  return osm;
}

function classifyStop(tags) {
  if (!tags || !tags.name) return null;
  if (tags.amenity === 'cafe' || tags.shop === 'coffee') return 'cafe';
  if (tags.amenity === 'restaurant') return 'restaurant';
  if (tags.shop === 'bakery' || tags.shop === 'pastry' || tags.amenity === 'ice_cream') return 'bakery';
  if (tags.amenity === 'bar' || tags.amenity === 'pub') return 'bar';
  return null;
}

function buildCompactData(buildings, osm) {
  const nodesById = new Map();
  for (const el of osm.elements) {
    if (el.type === 'node') {
      nodesById.set(el.id, {
        id: el.id,
        lat: roundCoord(el.lat),
        lon: roundCoord(el.lon),
        xy: toLocal(el.lon, el.lat),
        tags: el.tags || null,
      });
    }
  }

  const ways = [];
  const plazas = [];
  const parks = [];
  const stops = [];
  const seenStopKeys = new Set();

  const registerStop = (id, lat, lon, xy, tags) => {
    const category = classifyStop(tags);
    if (!category) return;
    const name = tags.name.trim();
    if (!name) return;
    const key = `${category}_${name.toLowerCase()}_${Math.round(lat * 2000)}_${Math.round(lon * 2000)}`;
    if (seenStopKeys.has(key)) return;
    seenStopKeys.add(key);
    stops.push({
      id,
      category,
      name,
      lat: roundCoord(lat),
      lon: roundCoord(lon),
      xy: [Math.round(xy[0] * 10) / 10, Math.round(xy[1] * 10) / 10],
      outdoor: tags.outdoor_seating === 'yes' || tags.outdoor_seating === 'terrace',
      cuisine: tags.cuisine ? String(tags.cuisine).split(';')[0].replace(/_/g, ' ') : null,
      hours: tags.opening_hours || null,
    });
  };

  for (const el of osm.elements) {
    if (el.type === 'node' && el.tags) {
      const t = el.tags;
      registerStop(el.id, el.lat, el.lon, toLocal(el.lon, el.lat), t);
      if (t.place === 'square' && t.name) {
        plazas.push({
          id: `n${el.id}`,
          name: t.name,
          type: 'plaza',
          lat: roundCoord(el.lat),
          lon: roundCoord(el.lon),
          xy: toLocal(el.lon, el.lat),
          radius: 38,
        });
      }
    }
  }

  for (const el of osm.elements) {
    if (el.type !== 'way' || !el.nodes || el.nodes.length < 2) continue;
    const t = el.tags || {};
    const pts = [];
    for (const nid of el.nodes) {
      const n = nodesById.get(nid);
      if (n) pts.push(n);
    }
    if (pts.length < 2) continue;

    // Stop way (café / restaurant / bakery / bar building)
    if (classifyStop(t)) {
      const cx = pts.reduce((s, p) => s + p.xy[0], 0) / pts.length;
      const cy = pts.reduce((s, p) => s + p.xy[1], 0) / pts.length;
      const clat = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
      const clon = pts.reduce((s, p) => s + p.lon, 0) / pts.length;
      registerStop(el.id, clat, clon, [cx, cy], t);
    }

    // Plazas & pedestrian squares
    if (t.place === 'square' || (t.highway === 'pedestrian' && t.area === 'yes')) {
      const ring = pts.map((p) => p.xy);
      const cx = ring.reduce((s, p) => s + p[0], 0) / ring.length;
      const cy = ring.reduce((s, p) => s + p[1], 0) / ring.length;
      const clat = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
      const clon = pts.reduce((s, p) => s + p.lon, 0) / pts.length;
      let maxR = 0;
      for (const p of ring) {
        const d = Math.hypot(p[0] - cx, p[1] - cy);
        if (d > maxR) maxR = d;
      }
      if (maxR >= 14) {
        plazas.push({
          id: `w${el.id}`,
          name: t.name || null,
          type: 'plaza',
          lat: roundCoord(clat),
          lon: roundCoord(clon),
          xy: [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10],
          radius: Math.min(Math.round(maxR), 140),
        });
      }
    }

    // Parks & gardens
    if (t.leisure === 'park' || t.leisure === 'garden') {
      const ring = pts.map((p) => p.xy);
      const cx = ring.reduce((s, p) => s + p[0], 0) / ring.length;
      const cy = ring.reduce((s, p) => s + p[1], 0) / ring.length;
      const clat = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
      const clon = pts.reduce((s, p) => s + p.lon, 0) / pts.length;
      let maxR = 0;
      for (const p of ring) {
        const d = Math.hypot(p[0] - cx, p[1] - cy);
        if (d > maxR) maxR = d;
      }
      if (maxR >= 18) {
        parks.push({
          id: `p${el.id}`,
          name: t.name || null,
          type: 'park',
          lat: roundCoord(clat),
          lon: roundCoord(clon),
          xy: [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10],
          radius: Math.min(Math.round(maxR), 260),
        });
      }
    }

    // Walkable ways
    if (t.highway) {
      if (t.highway === 'service' && (t.service === 'parking_aisle' || t.service === 'driveway' || t.service === 'alley')) {
        continue;
      }
      if (t.highway === 'cycleway' && t.foot === 'no') continue;
      if (t.area === 'yes' && t.highway !== 'pedestrian') continue;
      if (t.tunnel === 'yes' || t.layer === '-1') continue;

      ways.push({
        id: el.id,
        hw: t.highway,
        name: t.name || null,
        area: t.area === 'yes' ? 1 : 0,
        nodes: el.nodes,
      });
    }
  }

  // Deduplicate named plazas
  const mergedPlazas = [];
  const namedSeen = new Map();
  for (const p of plazas) {
    if (p.name) {
      const k = p.name.toLowerCase().trim();
      const existing = namedSeen.get(k);
      if (existing) {
        existing.radius = Math.max(existing.radius, p.radius);
        continue;
      }
      namedSeen.set(k, p);
    }
    mergedPlazas.push(p);
  }

  // Keep only nodes referenced by walkable ways
  const usedNodeIds = new Set();
  for (const w of ways) {
    for (const nid of w.nodes) usedNodeIds.add(nid);
  }
  const compactNodes = {};
  for (const nid of usedNodeIds) {
    const n = nodesById.get(nid);
    if (n) compactNodes[nid] = [n.xy[0], n.xy[1], n.lon, n.lat];
  }

  return {
    meta: {
      city: 'Bordeaux',
      zone: 'Bordeaux Centre, Chartrons, Bacalan, Bastide & Jardin Public',
      center: CENTER,
      bbox: BBOX,
      metersPerDegLat: METERS_PER_DEG_LAT,
      metersPerDegLon: METERS_PER_DEG_LON,
      fetchedAt: new Date().toISOString(),
    },
    buildings,
    nodes: compactNodes,
    ways,
    plazas: mergedPlazas,
    parks,
    stops,
  };
}

async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const buildingsPath = path.join(DATA_DIR, 'buildings.json');
  const networkPath = path.join(DATA_DIR, 'network.json');

  const buildings = await fetchIGNBuildings();
  const metaBase = {
    city: 'Bordeaux',
    zone: 'Bordeaux Centre, Chartrons, Bacalan, Bastide & Jardin Public',
    center: CENTER,
    bbox: BBOX,
    metersPerDegLat: METERS_PER_DEG_LAT,
    metersPerDegLon: METERS_PER_DEG_LON,
    fetchedAt: new Date().toISOString(),
  };
  await fs.writeFile(buildingsPath, JSON.stringify({ meta: metaBase, buildings }));

  const osm = await fetchOSMData();
  const dataset = buildCompactData(buildings, osm);

  await fs.writeFile(
    networkPath,
    JSON.stringify({
      meta: dataset.meta,
      nodes: dataset.nodes,
      ways: dataset.ways,
      plazas: dataset.plazas,
      parks: dataset.parks,
      stops: dataset.stops,
    })
  );

  const byCat = {};
  for (const s of dataset.stops) byCat[s.category] = (byCat[s.category] || 0) + 1;

  const bStat = await fs.stat(buildingsPath);
  const nStat = await fs.stat(networkPath);
  console.log('\nDone!');
  console.log(`  buildings.json: ${(bStat.size / 1024 / 1024).toFixed(2)} MB (${dataset.buildings.length} buildings)`);
  console.log(
    `  network.json:   ${(nStat.size / 1024 / 1024).toFixed(2)} MB (${Object.keys(dataset.nodes).length} nodes, ${dataset.ways.length} ways, ${dataset.plazas.length} plazas, ${dataset.parks.length} parks)`
  );
  console.log('  stops by category:', byCat);
}

main().catch((err) => {
  console.error('Failed:', err);
  process.exit(1);
});
