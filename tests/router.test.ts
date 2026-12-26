import assert from 'node:assert/strict';
import test from 'node:test';
import { WalkRouter, type NetworkDataset } from '../server/router.ts';
import { ShadowEngine, type RawBuilding, type RawTree, type RawWood } from '../server/shadows.ts';
import type { ElevationGrid } from '../server/elevationTiles.ts';
import type { DatasetMeta, SolarWeatherState, SunPosition } from '../shared/types.ts';

function makeMeta(): DatasetMeta {
  return {
    center: { lat: 45.0, lon: 0.0 },
    bbox: { south: 44.99, north: 45.01, west: -0.01, east: 0.01 },
    metersPerDegLat: 111132.92,
    metersPerDegLon: 78714.0,
    fetchedAt: '2026-06-15T12:00:00Z',
  };
}

function makeSun(altDeg = 45, azDeg = 180): SunPosition {
  const alt = (altDeg * Math.PI) / 180;
  const az = (azDeg * Math.PI) / 180;
  // South sun shines from -Y -> sunDir points toward South (0, -1)
  return {
    altitude: alt,
    altitudeDeg: altDeg,
    azimuth: az,
    azimuthDeg: azDeg,
    sunDir: [Math.sin(az), Math.cos(az)],
    isDay: altDeg > 0,
  };
}

function makeWeather(feelsLike: number, overrides: Partial<SolarWeatherState> = {}): SolarWeatherState {
  return {
    skyCondition: 'sunny',
    hasDirectSun: true,
    sunshineFactor: 1,
    cloudCover: 0,
    rainMm: 0,
    rainProb: 0,
    weatherLabel: 'Ensoleillé',
    weatherIcon: 'sun',
    temp: feelsLike,
    feelsLike,
    wind: 8,
    summaryText: '',
    ...overrides,
  };
}

function nodeTuple(x: number, y: number, meta: DatasetMeta): [number, number, number, number] {
  return [x, y, meta.center.lon + x / meta.metersPerDegLon, meta.center.lat + y / meta.metersPerDegLat];
}

test('ShadowEngine evaluateStreetPointSun separates sunny and shaded sidewalks', () => {
  const meta = makeMeta();
  // Building along the SOUTH side of an east-west street at y = -10..-30, height 20 m
  const southBuilding: RawBuilding = {
    h: 20,
    b: [-60, -30, 60, -10],
    r: [
      [-60, -30],
      [60, -30],
      [60, -10],
      [-60, -10],
      [-60, -30],
    ],
  };
  const se = new ShadowEngine([southBuilding], meta);
  // Sun from the south (alt 45 deg -> shadow reaches 18.5 m north of y=-10, i.e., up to y=+8.5)
  const sun = makeSun(45, 180);
  // Street runs east-west at y = 0; left sidewalk is y = +8.8 (Wait: +y is north, sunDir is (0,-1))
  // With south facade at y = -10 (10 m south of centerline) -> south sidewalk is at y = -8.8 (shaded!)
  // Wait: north side with defaultHalfWidth=12 (no north facade) -> sunny!
  const res = se.evaluateStreetPointSun(0, 0, 1, 0, sun, 12.0, 6);
  assert.ok(res.shadeTransmission < 0.5, `expected shaded sidewalk < 0.5, got ${res.shadeTransmission}`);
  assert.ok(res.transmission >= 0.5, `expected sunny sidewalk >= 0.5, got ${res.transmission}`);
  assert.equal(res.inShade, true);
  assert.equal(res.inSun, true);
});

test('ShadowEngine respects forest clearings (holes) and individual tree shadows', () => {
  const meta = makeMeta();
  const woodWithHole: RawWood = {
    id: 'w1',
    name: 'Bois test',
    leafType: 'broadleaved',
    kind: 'wood',
    h: 14,
    b: [-50, -50, 50, 50],
    r: [
      [-50, -50],
      [50, -50],
      [50, 50],
      [-50, 50],
      [-50, -50],
    ],
    holes: [
      [
        [-20, -20],
        [20, -20],
        [20, 20],
        [-20, 20],
        [-20, -20],
      ],
    ],
  };
  const tree: RawTree = { x: 100, y: 0, h: 12, rad: 4, sp: 0 };
  const se = new ShadowEngine([], meta, { woods: [woodWithHole], trees: [tree] });
  const highSun = makeSun(75, 180);

  // Inside clearing hole -> sunlit (not shaded by enclosing wood)
  assert.ok(se.getPointSunTransmission(0, 0, highSun, 6) >= 0.9);
  // Inside wood body -> shaded in June
  assert.ok(se.getPointSunTransmission(35, 35, highSun, 6) <= 0.25);
  // Under individual tree crown -> shaded in June, lighter in January
  assert.ok(se.getPointSunTransmission(100, 0, highSun, 6) <= 0.3);
  assert.ok(se.getPointSunTransmission(100, 0, highSun, 1) >= 0.6);
});

test('Strict park polygon tagging never promotes perimeter car streets to park edges', async () => {
  const meta = makeMeta();
  // Park spans x=[100..300], y=[-100..100]
  const parkPoly: [number, number][] = [
    [100, -100],
    [300, -100],
    [300, 100],
    [100, 100],
    [100, -100],
  ];
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      2: nodeTuple(85, 0, meta), // outside park by 15 m
      3: nodeTuple(85, 120, meta),
      4: nodeTuple(320, 120, meta),
      5: nodeTuple(320, 0, meta),
      6: nodeTuple(120, 0, meta), // inside park
      7: nodeTuple(280, 0, meta), // inside park
      8: nodeTuple(200, 80, meta), // inside park
      9: nodeTuple(200, -80, meta), // inside park
    },
    ways: [
      // Perimeter residential/tertiary street 15 m outside the park
      { id: 1, hw: 'tertiary', name: 'Avenue du Bord', nodes: [1, 2, 3, 4, 5] },
      { id: 2, hw: 'residential', name: 'Rue Extérieure', nodes: [1, 2, 6] },
      // Real pedestrian park paths inside polygon
      { id: 3, hw: 'footway', name: null, nodes: [6, 8, 7, 9, 6] },
    ],
    plazas: [],
    parks: [
      {
        id: 'p1',
        name: 'Parc Test',
        type: 'park',
        lat: meta.center.lat,
        lon: meta.center.lon + 200 / meta.metersPerDegLon,
        xy: [200, 0],
        radius: 141,
        poly: parkPoly,
        polyBbox: [100, -100, 300, 100],
      },
    ],
    stops: [],
    woods: [],
  };

  const se = new ShadowEngine([], meta);
  const router = new WalkRouter(dataset, se);
  const internalEdges = (router as unknown as { edges: { hw: string; isParkEdge: boolean; name: string | null }[] }).edges;
  const perimeterTertiary = internalEdges.find((e) => e.hw === 'tertiary');
  const insideFootway = internalEdges.find((e) => e.hw === 'footway');

  assert.equal(perimeterTertiary?.isParkEdge, false, 'tertiary road outside park must NOT be tagged isParkEdge');
  assert.equal(insideFootway?.isParkEdge, true, 'footway inside park polygon MUST be tagged isParkEdge');
});

test('Dead-end / rural graph still returns 3 walks via fallback (never empty)', async () => {
  const meta = makeMeta();
  // Star-shaped dead-end network (0 cycles — old 2-core pruning would return 0 routes!)
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      2: nodeTuple(250, 0, meta),
      3: nodeTuple(500, 0, meta),
      4: nodeTuple(-250, 0, meta),
      5: nodeTuple(-500, 0, meta),
      6: nodeTuple(0, 250, meta),
      7: nodeTuple(0, 500, meta),
      8: nodeTuple(0, -250, meta),
      9: nodeTuple(0, -500, meta),
      10: nodeTuple(180, 180, meta),
      11: nodeTuple(360, 360, meta),
      12: nodeTuple(-180, -180, meta),
      13: nodeTuple(-360, -360, meta),
      14: nodeTuple(180, -180, meta),
      15: nodeTuple(360, -360, meta),
      16: nodeTuple(-180, 180, meta),
      17: nodeTuple(-360, 360, meta),
    },
    ways: [
      { id: 1, hw: 'residential', name: 'Est', nodes: [1, 2, 3] },
      { id: 2, hw: 'residential', name: 'Ouest', nodes: [1, 4, 5] },
      { id: 3, hw: 'footway', name: 'Nord', nodes: [1, 6, 7] },
      { id: 4, hw: 'footway', name: 'Sud', nodes: [1, 8, 9] },
      { id: 5, hw: 'path', name: 'NE', nodes: [1, 10, 11] },
      { id: 6, hw: 'path', name: 'SO', nodes: [1, 12, 13] },
      { id: 7, hw: 'path', name: 'SE', nodes: [1, 14, 15] },
      { id: 8, hw: 'path', name: 'NO', nodes: [1, 16, 17] },
    ],
    plazas: [],
    parks: [],
    stops: [],
    woods: [],
  };
  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 15,
    sun: makeSun(45, 180),
    weather: makeWeather(20),
    preference: 'sun',
    startDate: new Date('2026-06-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(res.loops.length >= 3, `expected >= 3 fallback walks, got ${res.loops.length}`);
  assert.ok(res.loops.some((l) => l.badge === 'Aller-retour'), 'expected Aller-retour badge on fallback route');
});

test('Temperature ranking favors pure sun at 5 °C and shaded parks at 32 °C while keeping both options', async () => {
  const meta = makeMeta();
  // West loop: sunny open street; East loop: shaded wooded park
  const parkPoly: [number, number][] = [
    [120, -180],
    [420, -180],
    [420, 180],
    [120, 180],
    [120, -180],
  ];
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      // West sunny square
      2: nodeTuple(-150, 150, meta),
      3: nodeTuple(-350, 150, meta),
      4: nodeTuple(-350, -150, meta),
      5: nodeTuple(-150, -150, meta),
      // East wooded park
      6: nodeTuple(150, 120, meta),
      7: nodeTuple(360, 120, meta),
      8: nodeTuple(360, -120, meta),
      9: nodeTuple(150, -120, meta),
      // North sunlit loop for diversity
      10: nodeTuple(-100, 260, meta),
      11: nodeTuple(100, 260, meta),
      12: nodeTuple(100, 420, meta),
      13: nodeTuple(-100, 420, meta),
    },
    ways: [
      { id: 1, hw: 'pedestrian', name: 'Allée du Soleil', nodes: [1, 2, 3, 4] },
      { id: 4, hw: 'pedestrian', name: 'Allée du Soleil', nodes: [4, 5, 1] },
      { id: 2, hw: 'footway', name: null, nodes: [1, 6, 7] },
      { id: 5, hw: 'footway', name: null, nodes: [7, 8, 9, 1] },
      { id: 3, hw: 'residential', name: 'Boucle Nord', nodes: [1, 10, 13, 12] },
      { id: 6, hw: 'residential', name: 'Boucle Nord', nodes: [12, 11, 1] },
    ],
    plazas: [],
    parks: [
      {
        id: 'park-east',
        name: 'Parc Boisé',
        type: 'park',
        lat: meta.center.lat,
        lon: meta.center.lon + 270 / meta.metersPerDegLon,
        xy: [270, 0],
        radius: 180,
        poly: parkPoly,
        polyBbox: [120, -180, 420, 180],
      },
    ],
    stops: [],
    woods: [
      {
        id: 'wood-east',
        name: 'Parc Boisé',
        leafType: 'broadleaved',
        kind: 'wood',
        h: 16,
        b: [120, -180, 420, 180],
        r: parkPoly,
      },
    ],
  };

  const se = new ShadowEngine([], meta, { woods: dataset.woods });
  const router = new WalkRouter(dataset, se);
  const sun = makeSun(50, 180);

  const coldRes = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 15,
    sun,
    weather: makeWeather(5),
    preference: 'auto',
    startDate: new Date('2026-05-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  const hotRes = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 15,
    sun,
    weather: makeWeather(32),
    preference: 'auto',
    startDate: new Date('2026-07-15T12:00:00Z'),
    timeZone: 'UTC',
  });

  assert.ok(coldRes.loops.length >= 2, 'cold should propose multiple routes');
  assert.ok(coldRes.loops[0].sunPct >= 80, `cold #1 should be sunny, got ${coldRes.loops[0].sunPct}%`);
  assert.ok(coldRes.loops.some((l) => (l.greenPct ?? 0) >= 20), 'cold should still keep park option');

  assert.equal(hotRes.effectivePreference, 'shade');
  assert.ok(hotRes.loops[0].sunPct <= 50, `hot #1 should prefer shaded park, got ${hotRes.loops[0].sunPct}% sun`);
  assert.ok((hotRes.loops[0].greenPct ?? 0) >= 30, `hot #1 should enter wooded park, got ${hotRes.loops[0].greenPct}% green`);
});

test('Point-to-point route badges contain no raw Unicode emojis', async () => {
  const meta = makeMeta();
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      2: nodeTuple(150, 0, meta),
      3: nodeTuple(300, 0, meta),
      4: nodeTuple(150, 120, meta),
    },
    ways: [
      { id: 1, hw: 'pedestrian', name: 'Rue Directe', nodes: [1, 2, 3] },
      { id: 2, hw: 'residential', name: 'Rue Café', nodes: [1, 4, 3] },
    ],
    plazas: [],
    parks: [],
    stops: [
      {
        id: 101,
        category: 'cafe',
        name: 'Café du Coin',
        lat: meta.center.lat + 120 / meta.metersPerDegLat,
        lon: meta.center.lon + 150 / meta.metersPerDegLon,
        xy: [150, 120],
        outdoor: true,
        cuisine: null,
        hours: null,
      },
    ],
    woods: [],
  };
  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generatePointToPoint({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    endLon: meta.center.lon + 300 / meta.metersPerDegLon,
    endLat: meta.center.lat,
    sun: makeSun(45, 180),
    weather: makeWeather(20),
    stopType: 'cafe',
    preference: 'sun',
    startDate: new Date('2026-06-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(res.loops.length >= 1);
  for (const l of res.loops) {
    assert.ok(!/\p{Extended_Pictographic}/u.test(l.badge ?? ''), `emoji found in badge: ${l.badge}`);
    assert.ok(!/\p{Extended_Pictographic}/u.test(l.title), `emoji found in title: ${l.title}`);
  }
});

test('Welds adjacent disconnected components across a tile seam (<= 14 m)', async () => {
  const meta = makeMeta();
  // Two separate components (e.g. Overpass positive IDs vs OpenFreeMap negative IDs) separated by 8 m
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      // Component A (positive IDs) on west side
      1: nodeTuple(-150, 0, meta),
      2: nodeTuple(-150, 120, meta),
      3: nodeTuple(-4, 120, meta),
      4: nodeTuple(-4, 0, meta),
      // Component B (negative IDs) on east side, 8 m gap at x=-4..+4
      [-1]: nodeTuple(4, 0, meta),
      [-2]: nodeTuple(4, 120, meta),
      [-3]: nodeTuple(180, 120, meta),
      [-4]: nodeTuple(180, 0, meta),
    },
    ways: [
      { id: 1, hw: 'residential', name: 'Ouest A', nodes: [1, 2, 3, 4] },
      { id: 2, hw: 'residential', name: 'Ouest B', nodes: [4, 1] },
      { id: -1, hw: 'residential', name: 'Est A', nodes: [-1, -2, -3] },
      { id: -2, hw: 'residential', name: 'Est B', nodes: [-3, -4, -1] },
    ],
    plazas: [],
    parks: [],
    stops: [],
    woods: [],
  };
  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generatePointToPoint({
    startLon: meta.center.lon - 150 / meta.metersPerDegLon,
    startLat: meta.center.lat,
    endLon: meta.center.lon + 180 / meta.metersPerDegLon,
    endLat: meta.center.lat,
    sun: makeSun(45, 180),
    weather: makeWeather(20),
    preference: 'sun',
    startDate: new Date('2026-06-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(!res.error, `expected welded components to route cleanly, got error: ${res.error}`);
  assert.ok(res.loops.length >= 1, 'expected at least 1 route crossing the welded tile seam');
});

test('Large forest with distant centroid anchors via nearest interior footpath and skips anonymous Parc titles', async () => {
  const meta = makeMeta();
  // Giant forest spanning x=[550..4450], y=[-1000..1000] -> centroid at (2500, 0), edge at x=550!
  const forestPoly: [number, number][] = [
    [550, -1000],
    [4450, -1000],
    [4450, 1000],
    [550, 1000],
    [550, -1000],
  ];
  const anonParkPoly: [number, number][] = [
    [-250, -120],
    [-80, -120],
    [-80, 120],
    [-250, 120],
    [-250, -120],
  ];
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      // Access road + loop inside the near edge of the giant forest (x=550..1050)
      2: nodeTuple(580, 0, meta),
      3: nodeTuple(920, 180, meta),
      4: nodeTuple(920, -180, meta),
      5: nodeTuple(580, 260, meta),
      6: nodeTuple(580, -260, meta),
      // Anonymous park loop on west side
      10: nodeTuple(-120, 90, meta),
      11: nodeTuple(-220, 90, meta),
      12: nodeTuple(-220, -90, meta),
      13: nodeTuple(-120, -90, meta),
    },
    ways: [
      { id: 1, hw: 'footway', name: null, nodes: [1, 2, 5, 3, 4, 6, 2, 1] },
      { id: 2, hw: 'residential', name: 'Rue Retour', nodes: [1, 6, 1] },
      { id: 3, hw: 'footway', name: null, nodes: [1, 10, 11, 12, 13, 1] },
    ],
    plazas: [],
    parks: [
      {
        id: 'forest-big',
        name: 'Grande Forêt',
        type: 'forest',
        lat: meta.center.lat,
        lon: meta.center.lon + 2500 / meta.metersPerDegLon,
        xy: [2500, 0],
        radius: 1950,
        poly: forestPoly,
        polyBbox: [550, -1000, 4450, 1000],
      },
      {
        id: 'anon-park',
        name: null,
        type: 'park',
        lat: meta.center.lat,
        lon: meta.center.lon - 165 / meta.metersPerDegLon,
        xy: [-165, 0],
        radius: 140,
        poly: anonParkPoly,
        polyBbox: [-250, -120, -80, 120],
      },
    ],
    stops: [],
    woods: [],
  };

  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 30,
    sun: makeSun(40, 180),
    weather: makeWeather(18),
    preference: 'sun',
    startDate: new Date('2026-06-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(res.loops.length >= 1);
  assert.ok(
    res.loops.some((l) => l.spots.some((s) => s.name === 'Grande Forêt')),
    `expected Grande Forêt in spots, got: ${res.loops.map((l) => l.title + ' [' + l.spots.map((s) => s.name).join(',') + ']').join(' | ')}`
  );
  for (const l of res.loops) {
    assert.ok(!/^Parc\b|& Parc$|^Boucle Parc$/i.test(l.title), `anonymous Parc leaked into title: ${l.title}`);
  }
});

test('Never names or pins a park that the route does not actually enter (e.g. across a river)', async () => {
  const meta = makeMeta();
  // Big park across the river at y=[80..320] (radius ~220 m, centroid at (0, 200))
  const acrossRiverParkPoly: [number, number][] = [
    [-200, 80],
    [200, 80],
    [200, 320],
    [-200, 320],
    [-200, 80],
  ];
  // Street loop stays entirely on south bank y=[-200..0], 80 m away from park edge (never crosses river)
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      2: nodeTuple(220, 0, meta),
      3: nodeTuple(220, -200, meta),
      4: nodeTuple(-220, -200, meta),
      5: nodeTuple(-220, 0, meta),
    },
    ways: [
      { id: 1, hw: 'residential', name: 'Quai Sud', nodes: [1, 2, 3] },
      { id: 2, hw: 'residential', name: 'Rue Sud', nodes: [3, 4, 5, 1] },
    ],
    plazas: [],
    parks: [
      {
        id: 'river-park',
        name: 'Parc de l’Autre Rive',
        type: 'park',
        lat: meta.center.lat + 200 / meta.metersPerDegLat,
        lon: meta.center.lon,
        xy: [0, 200],
        radius: 220,
        poly: acrossRiverParkPoly,
        polyBbox: [-200, 80, 200, 320],
      },
    ],
    stops: [],
    woods: [],
  };
  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 12,
    sun: makeSun(45, 180),
    weather: makeWeather(20),
    preference: 'sun',
    startDate: new Date('2026-06-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(res.loops.length >= 1);
  for (const l of res.loops) {
    assert.ok(
      !l.spots.some((s) => s.name === 'Parc de l’Autre Rive'),
      `park across river falsely listed in spots: ${l.spots.map((s) => s.name).join(', ')}`
    );
    assert.ok(
      !l.title.includes('Autre Rive'),
      `park across river falsely used in title: ${l.title}`
    );
  }
});

test('Unnamed park path alongside water counts as BOTH greenPct and waterfrontPct', async () => {
  const meta = makeMeta();
  const parkPoly: [number, number][] = [
    [0, -20],
    [300, -20],
    [300, 120],
    [0, 120],
    [0, -20],
  ];
  const waterPoly: [number, number][] = [
    [-50, -90],
    [350, -90],
    [350, -35], // shoreline 15 m from y=-20 and 25 m from footpath y=-10!
    [-50, -35],
    [-50, -90],
  ];
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(20, -10, meta),
      2: nodeTuple(280, -10, meta),
      3: nodeTuple(280, 100, meta),
      4: nodeTuple(20, 100, meta),
    },
    ways: [
      { id: 1, hw: 'footway', name: null, nodes: [1, 2, 3] },
      { id: 2, hw: 'footway', name: null, nodes: [3, 4, 1] },
    ],
    plazas: [],
    parks: [
      {
        id: 'riverfront-park',
        name: 'Parc des Berges',
        type: 'park',
        lat: meta.center.lat + 50 / meta.metersPerDegLat,
        lon: meta.center.lon + 150 / meta.metersPerDegLon,
        xy: [150, 50],
        radius: 170,
        poly: parkPoly,
        polyBbox: [0, -20, 300, 120],
      },
    ],
    stops: [],
    woods: [],
    waters: [
      {
        b: [-50, -90, 350, -35],
        r: waterPoly,
      },
    ],
  };

  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generateLoops({
    startLon: meta.center.lon + 20 / meta.metersPerDegLon,
    startLat: meta.center.lat - 10 / meta.metersPerDegLat,
    durationMin: 12,
    sun: makeSun(45, 180),
    weather: makeWeather(20),
    preference: 'sun',
    startDate: new Date('2026-06-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(res.loops.length >= 1);
  const top = res.loops[0];
  assert.ok((top.greenPct ?? 0) >= 80, `expected high greenPct, got ${top.greenPct}%`);
  assert.ok((top.waterfrontPct ?? 0) >= 20, `expected geometric waterfrontPct >= 20%, got ${top.waterfrontPct}%`);
});

test('Overcast cold walk ranks deep forest loop #1 over shorter-margin urban loop', async () => {
  const meta = makeMeta();
  // East forest loop: ~1350 m (+15% above 15 min targetDist=1125 m), 60%+ in forest
  // West urban loop: ~1120 m (exact target), 0% green, touches 2 small plazas
  const forestPoly: [number, number][] = [
    [150, -280],
    [520, -280],
    [520, 280],
    [150, 280],
    [150, -280],
  ];
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      // East forest loop
      2: nodeTuple(180, 180, meta),
      3: nodeTuple(460, 180, meta),
      4: nodeTuple(460, -180, meta),
      5: nodeTuple(180, -180, meta),
      // West urban loop touching 2 plazas
      10: nodeTuple(-140, 140, meta),
      11: nodeTuple(-380, 140, meta),
      12: nodeTuple(-380, -140, meta),
      13: nodeTuple(-140, -140, meta),
    },
    ways: [
      { id: 1, hw: 'footway', name: null, nodes: [1, 2, 3] },
      { id: 2, hw: 'footway', name: null, nodes: [3, 4, 5, 1] },
      { id: 3, hw: 'residential', name: 'Rue Ouest', nodes: [1, 10, 11] },
      { id: 4, hw: 'residential', name: 'Rue Retour', nodes: [11, 12, 13, 1] },
    ],
    plazas: [
      { id: 'pl1', name: 'Place Nord', type: 'plaza', lat: meta.center.lat + 140 / meta.metersPerDegLat, lon: meta.center.lon - 260 / meta.metersPerDegLon, xy: [-260, 140], radius: 28 },
      { id: 'pl2', name: 'Place Sud', type: 'plaza', lat: meta.center.lat - 140 / meta.metersPerDegLat, lon: meta.center.lon - 260 / meta.metersPerDegLon, xy: [-260, -140], radius: 28 },
    ],
    parks: [
      {
        id: 'forest-1',
        name: 'Bois Profond',
        type: 'forest',
        lat: meta.center.lat,
        lon: meta.center.lon + 335 / meta.metersPerDegLon,
        xy: [335, 0],
        radius: 300,
        poly: forestPoly,
        polyBbox: [150, -280, 520, 280],
      },
    ],
    stops: [],
    woods: [],
  };

  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 15,
    sun: makeSun(15, 180),
    weather: makeWeather(8, { skyCondition: 'overcast', hasDirectSun: false, sunshineFactor: 0, cloudCover: 95 }),
    preference: 'auto',
    startDate: new Date('2026-12-25T14:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(res.loops.length >= 2);
  assert.ok((res.loops[0].greenPct ?? 0) >= 45, `overcast #1 should be the forest loop, got ${res.loops[0].title} (${res.loops[0].greenPct}% green)`);
  assert.ok(res.loops[0].spots.some((s) => s.name === 'Bois Profond'));
});

test('Brushing a park edge (< 30 m) does not claim the park in spots or title', async () => {
  const meta = makeMeta();
  const parkPoly: [number, number][] = [
    [100, -120],
    [350, -120],
    [350, 120],
    [100, 120],
    [100, -120],
  ];
  // Footpath barely dips inside park edge by 10 m near (105, 0) -> ~20 m total inside (< minImmersion=75)
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      2: nodeTuple(92, 20, meta),
      3: nodeTuple(105, 0, meta),
      4: nodeTuple(92, -20, meta),
      5: nodeTuple(0, -240, meta),
      6: nodeTuple(-200, -240, meta),
      7: nodeTuple(-200, 0, meta),
    },
    ways: [
      { id: 1, hw: 'footway', name: null, nodes: [1, 2, 3] },
      { id: 2, hw: 'footway', name: null, nodes: [3, 4] },
      { id: 3, hw: 'residential', name: 'Rue Sud', nodes: [4, 5, 6] },
      { id: 4, hw: 'residential', name: 'Rue Ouest', nodes: [6, 7, 1] },
    ],
    plazas: [],
    parks: [
      {
        id: 'big-park',
        name: 'Grand Parc Effleuré',
        type: 'park',
        lat: meta.center.lat,
        lon: meta.center.lon + 225 / meta.metersPerDegLon,
        xy: [225, 0],
        radius: 170,
        poly: parkPoly,
        polyBbox: [100, -120, 350, 120],
      },
    ],
    stops: [],
    woods: [],
  };
  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 12,
    sun: makeSun(45, 180),
    weather: makeWeather(20),
    preference: 'sun',
    startDate: new Date('2026-06-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(res.loops.length >= 1);
  for (const l of res.loops) {
    assert.ok(
      !l.spots.some((s) => s.name === 'Grand Parc Effleuré'),
      `barely brushed park should not be listed in spots: ${l.spots.map((s) => s.name).join(', ')}`
    );
  }
});

test('Dense winter forest transmission is filtered (<= 0.45, not solid full sun)', () => {
  const meta = makeMeta();
  const denseWood: RawWood = {
    id: 'dense-wood-test',
    name: 'Bois Dense',
    b: [-80, -80, 80, 80],
    r: [
      [-80, -80],
      [80, -80],
      [80, 80],
      [-80, 80],
      [-80, -80],
    ],
    kind: 'wood',
    leafType: 'broadleaved',
    h: 14,
  };
  const se = new ShadowEngine([], meta, { woods: [denseWood] });
  const winterSun = makeSun(25, 180);
  const t = se.getPointSunTransmission(0, 0, winterSun, 1);
  assert.ok(t <= 0.45, `winter dense forest transmission should be <= 0.45, got ${t}`);
});

test('Geometric sunPct stays faithful to orange route on partly-cloudy days', async () => {
  const meta = makeMeta();
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      2: nodeTuple(220, 0, meta),
      3: nodeTuple(220, 220, meta),
      4: nodeTuple(0, 220, meta),
    },
    ways: [
      { id: 1, hw: 'residential', name: 'Rue A', nodes: [1, 2] },
      { id: 2, hw: 'residential', name: 'Rue B', nodes: [2, 3] },
      { id: 3, hw: 'residential', name: 'Rue C', nodes: [3, 4] },
      { id: 4, hw: 'residential', name: 'Rue D', nodes: [4, 1] },
    ],
    plazas: [],
    parks: [],
    stops: [],
    woods: [],
  };
  const router = new WalkRouter(dataset, new ShadowEngine([], meta));
  const res = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 12,
    sun: makeSun(35, 180),
    weather: makeWeather(12, {
      skyCondition: 'partly-cloudy',
      hasDirectSun: true,
      sunshineFactor: 0.36,
      cloudCover: 62,
    }),
    preference: 'sun',
    startDate: new Date('2026-12-26T14:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(res.loops.length >= 1);
  assert.ok(
    res.loops[0].sunPct >= 85,
    `open partly-cloudy route should report geometric exposure (>= 85%), got ${res.loops[0].sunPct}%`
  );
});

test('Cold sunny day with forest + open streets offers distinct urban sun and park badges with zero duplicates', async () => {
  const meta = makeMeta();
  const forestPoly: [number, number][] = [
    [-420, -60],
    [-40, -60],
    [-40, 320],
    [-420, 320],
    [-420, -60],
  ];
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      // West forest gate + interior loop
      2: nodeTuple(-110, 0, meta),
      3: nodeTuple(-310, 0, meta),
      4: nodeTuple(-310, 240, meta),
      5: nodeTuple(-110, 240, meta),
      // East open sunlit urban loop
      6: nodeTuple(220, 0, meta),
      7: nodeTuple(220, 240, meta),
      8: nodeTuple(0, 240, meta),
      // South-East urban loop
      9: nodeTuple(220, -220, meta),
      10: nodeTuple(0, -220, meta),
    },
    ways: [
      { id: 1, hw: 'footway', name: null, nodes: [1, 2] },
      { id: 2, hw: 'footway', name: null, nodes: [2, 3] },
      { id: 3, hw: 'footway', name: null, nodes: [3, 4] },
      { id: 4, hw: 'footway', name: null, nodes: [4, 5] },
      { id: 5, hw: 'footway', name: null, nodes: [5, 2] },
      { id: 6, hw: 'residential', name: 'Avenue Soleil', nodes: [1, 6] },
      { id: 7, hw: 'residential', name: 'Boulevard Sud', nodes: [6, 7] },
      { id: 8, hw: 'residential', name: 'Rue Claire', nodes: [7, 8] },
      { id: 9, hw: 'residential', name: 'Rue Est', nodes: [8, 1] },
      { id: 10, hw: 'residential', name: 'Rue Midi', nodes: [6, 9] },
      { id: 11, hw: 'residential', name: 'Avenue Lumière', nodes: [9, 10] },
      { id: 12, hw: 'residential', name: 'Rue Calme', nodes: [10, 1] },
    ],
    plazas: [],
    parks: [
      {
        id: 'forest-west',
        name: 'Bois Ouest',
        type: 'forest',
        lat: meta.center.lat + 120 / meta.metersPerDegLat,
        lon: meta.center.lon - 210 / meta.metersPerDegLon,
        xy: [-210, 120],
        radius: 180,
        poly: forestPoly,
        polyBbox: [-420, -60, -40, 320],
      },
    ],
    stops: [],
    woods: [
      {
        id: 'forest-west-wood',
        name: 'Bois Ouest',
        b: [-420, -60, -40, 320],
        r: forestPoly,
        kind: 'wood',
        leafType: 'broadleaved',
        h: 15,
      },
    ],
  };

  const router = new WalkRouter(dataset, new ShadowEngine([], meta, { woods: dataset.woods }));
  const res = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 12,
    sun: makeSun(18, 180),
    weather: makeWeather(6, {
      skyCondition: 'partly-cloudy',
      hasDirectSun: true,
      sunshineFactor: 0.45,
      wind: 8,
    }),
    preference: 'sun',
    startDate: new Date('2026-12-26T14:00:00Z'),
    timeZone: 'UTC',
  });

  assert.ok(res.loops.length >= 2);
  const badges = res.loops.map((l) => l.badge).filter((b): b is string => Boolean(b));
  assert.equal(new Set(badges).size, badges.length, `expected zero duplicate badges, got: ${badges.join(', ')}`);
  assert.ok(
    res.loops.some((l) => l.sunPct >= 80 && l.greenPct === 0),
    'expected an open sunlit urban option on cold sunny day alongside forest'
  );
  assert.ok(
    res.loops.some((l) => (l.greenPct ?? 0) >= 50),
    'expected a green forest option on cold sunny day'
  );
  assert.ok(!badges.includes('Abrité du vent'), 'calm day (8 km/h) must never show Abrité du vent');
  assert.ok(
    !badges.includes('Sans dénivelé') && !badges.includes('Dénivelé doux'),
    'flat terrain must never emit elevation badges'
  );
});

test('Wind-sheltered and flat archetypes activate only when weather/terrain warrant them', async () => {
  const meta = makeMeta();
  const elev = {
    hasRelief: () => true,
    sampleXY: (x: number) => (x > 50 ? 50 : 0),
  } as unknown as ElevationGrid;
  const dataset: NetworkDataset = {
    meta,
    nodes: {
      1: nodeTuple(0, 0, meta),
      // West flat loop (protected inside wood)
      2: nodeTuple(-200, 0, meta),
      3: nodeTuple(-200, 220, meta),
      4: nodeTuple(0, 220, meta),
      // East hilly loop (steep climb + open plaza/waterfront)
      5: nodeTuple(220, 0, meta),
      6: nodeTuple(220, 220, meta),
      7: nodeTuple(0, -220, meta),
      8: nodeTuple(220, -220, meta),
    },
    ways: [
      { id: 1, hw: 'residential', name: 'Allée Plate', nodes: [1, 2] },
      { id: 2, hw: 'residential', name: 'Rue Ouest', nodes: [2, 3] },
      { id: 3, hw: 'residential', name: 'Rue Calme', nodes: [3, 4] },
      { id: 4, hw: 'residential', name: 'Rue Retour', nodes: [4, 1] },
      { id: 5, hw: 'residential', name: 'Côte Est', nodes: [1, 5] },
      { id: 6, hw: 'residential', name: 'Rue Haute', nodes: [5, 6] },
      { id: 7, hw: 'residential', name: 'Descente', nodes: [6, 4] },
      { id: 8, hw: 'residential', name: 'Rue Sud', nodes: [1, 7] },
      { id: 9, hw: 'residential', name: 'Quai Est', nodes: [7, 8] },
      { id: 10, hw: 'residential', name: 'Montée Sud', nodes: [8, 5] },
    ],
    plazas: [],
    parks: [],
    stops: [],
    woods: [],
  };
  const router = new WalkRouter(dataset, new ShadowEngine([], meta, { elevation: elev }));
  const windyRes = await router.generateLoops({
    startLon: meta.center.lon,
    startLat: meta.center.lat,
    durationMin: 12,
    sun: makeSun(35, 180),
    weather: makeWeather(18, { wind: 26, windDirDeg: 0 }),
    preference: 'sun',
    startDate: new Date('2026-06-15T12:00:00Z'),
    timeZone: 'UTC',
  });
  assert.ok(windyRes.loops.length >= 2);
  const windyBadges = windyRes.loops.map((l) => l.badge).filter((b): b is string => Boolean(b));
  assert.equal(new Set(windyBadges).size, windyBadges.length);
  assert.ok(
    windyRes.loops.some((l) => (l.elevationGainM ?? 999) < 15),
    'expected a flat loop on hilly graph'
  );
});
