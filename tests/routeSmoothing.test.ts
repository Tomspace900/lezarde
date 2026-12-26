import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RouteLoop } from '../shared/types.js';
import {
  buildSmoothedRoute,
  computeDirectionChevronSamples,
  computeHorizonBearing,
  projectPointOntoSmoothedRoute,
  sampleSmoothedRouteAt,
  type SmoothedRoutePoint,
} from '../src/lib/routeSmoothing.js';

const M_PER_DEG = 111_320;

/** Route on the equator from meter coordinates, one segment per leg */
function routeFrom(meters: [number, number][]): RouteLoop {
  const coords = meters.map(([x, y]) => [x / M_PER_DEG, y / M_PER_DEG]);
  const segments = coords.slice(1).map((end, i) => ({ coords: [coords[i], end], inSun: true }));
  return { segments } as unknown as RouteLoop;
}

function sharpestTurnDeg(points: SmoothedRoutePoint[], isClosed: boolean): number {
  const headings = points.slice(1).map((p, i) => Math.atan2(p.lat - points[i].lat, p.lon - points[i].lon));
  if (isClosed) headings.push(headings[0]);
  const turns = headings.slice(1).map((h, i) => Math.abs(Math.atan2(Math.sin(h - headings[i]), Math.cos(h - headings[i]))));
  return (Math.max(...turns) * 180) / Math.PI;
}

test('corners and small jogs become even curves', () => {
  const { points } = buildSmoothedRoute(routeFrom([[0, 0], [60, 0], [61, 3], [64, 3], [64, 60]]));
  assert.ok(sharpestTurnDeg(points, false) < 15);
});

test('straight streets and open ends stay exact', () => {
  const { points, totalLengthM } = buildSmoothedRoute(routeFrom([[0, 0], [100, 0], [100, 100]]));
  const last = points[points.length - 1];
  assert.ok(Math.hypot(points[0].lon, points[0].lat) * M_PER_DEG < 0.01);
  assert.ok(Math.hypot(last.lon * M_PER_DEG - 100, last.lat * M_PER_DEG - 100) < 0.01);
  assert.ok(points.filter((p) => p.lon * M_PER_DEG < 85).every((p) => Math.abs(p.lat) * M_PER_DEG < 0.01));
  assert.ok(Math.abs(last.distM - totalLengthM) < 1e-6);
});

test('closed loops are smooth through their start', () => {
  const { points, isClosed } = buildSmoothedRoute(routeFrom([[0, 0], [80, 0], [80, 80], [0, 80], [0, 0]]));
  assert.equal(isClosed, true);
  assert.deepEqual([points[0].lon, points[0].lat], [points[points.length - 1].lon, points[points.length - 1].lat]);
  assert.ok(sharpestTurnDeg(points, true) < 15);
});

test('sampleSmoothedRouteAt returns cardinal compass bearings', () => {
  const north = buildSmoothedRoute(routeFrom([[0, 0], [0, 200]]));
  const east = buildSmoothedRoute(routeFrom([[0, 0], [200, 0]]));
  const nPose = sampleSmoothedRouteAt(north, 50, 14);
  const ePose = sampleSmoothedRouteAt(east, 50, 14);
  assert.ok(nPose && (nPose.bearingDeg < 2 || nPose.bearingDeg > 358));
  assert.ok(ePose && Math.abs(ePose.bearingDeg - 90) < 2);

  // Interpolates greenery blend smoothly along the route
  const mixed = {
    segments: [
      { coords: [[0, 0], [100 / M_PER_DEG, 0]], inSun: true, inGreenery: false },
      { coords: [[100 / M_PER_DEG, 0], [200 / M_PER_DEG, 0]], inSun: true, inGreenery: true },
    ],
  } as unknown as RouteLoop;
  const sm = buildSmoothedRoute(mixed);
  const pStreet = sampleSmoothedRouteAt(sm, 20, 14);
  const pPark = sampleSmoothedRouteAt(sm, 180, 14);
  assert.ok(pStreet && pStreet.green < 0.1);
  assert.ok(pPark && pPark.green > 0.9);
});

test('computeDirectionChevronSamples adds departure chevron, optional midpoint, and skips shared stem', () => {
  const shortLoop = buildSmoothedRoute(routeFrom([[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]]));
  const shortChevrons = computeDirectionChevronSamples(shortLoop);
  assert.equal(shortChevrons.length, 1);
  assert.equal(shortChevrons[0].isMidpoint, false);

  const longLoop = buildSmoothedRoute(routeFrom([[0, 0], [500, 0], [500, 500], [0, 500], [0, 0]]));
  const longChevrons = computeDirectionChevronSamples(longLoop);
  assert.equal(longChevrons.length, 2);
  assert.equal(longChevrons[0].isMidpoint, false);
  assert.equal(longChevrons[1].isMidpoint, true);

  // Shared 90 m stem before opening into a loop: departure chevron must skip past the stem
  const stemLoop = buildSmoothedRoute(
    routeFrom([[0, 0], [90, 0], [260, 0], [260, 140], [90, 140], [90, 0], [0, 0]])
  );
  const stemChevrons = computeDirectionChevronSamples(stemLoop);
  assert.equal(stemChevrons.length, 1);
  assert.ok(stemChevrons[0].lon * M_PER_DEG >= 90);
});

test('computeHorizonBearing stays straight on straight leg and anticipates curves', () => {
  const straight = buildSmoothedRoute(routeFrom([[0, 0], [0, 300]]));
  const hStraight = computeHorizonBearing(straight, 40, 99);
  assert.ok(hStraight < 2 || hStraight > 358);

  // Heading East then turning North at 80 m -> horizon at 20 m leans NE (< 90°)
  const bend = buildSmoothedRoute(routeFrom([[0, 0], [80, 0], [80, 200]]));
  const hBend = computeHorizonBearing(bend, 20, 90);
  assert.ok(hBend > 10 && hBend < 80, `Expected NE lookahead, got ${hBend}`);
});

test('projectPointOntoSmoothedRoute returns park greenery, off-track distance, and respects hintDistM', () => {
  const mixed = {
    segments: [
      { coords: [[0, 0], [150 / M_PER_DEG, 0]], inSun: true, inGreenery: false },
      { coords: [[150 / M_PER_DEG, 0], [300 / M_PER_DEG, 0]], inSun: true, inGreenery: true },
    ],
  } as unknown as RouteLoop;
  const sm = buildSmoothedRoute(mixed);

  const onStreet = projectPointOntoSmoothedRoute(sm, 0, 40 / M_PER_DEG);
  assert.ok(onStreet && onStreet.offTrackM < 2 && onStreet.green === 0);

  const inPark = projectPointOntoSmoothedRoute(sm, 0, 240 / M_PER_DEG);
  assert.ok(inPark && inPark.offTrackM < 2 && inPark.green > 0.5);

  const offTrack = projectPointOntoSmoothedRoute(sm, 80 / M_PER_DEG, 40 / M_PER_DEG);
  assert.ok(offTrack && offTrack.offTrackM > 75 && offTrack.offTrackM < 85);

  // Closed loop with near-overlapping outgoing/returning stem: hintDistM locks to the matching pass
  const loop = buildSmoothedRoute(
    routeFrom([[0, 0], [200, 0], [200, 120], [100, 120], [100, 8], [0, 8], [0, 0]])
  );
  const nearStem = projectPointOntoSmoothedRoute(loop, 4 / M_PER_DEG, 40 / M_PER_DEG, 50);
  const nearReturn = projectPointOntoSmoothedRoute(
    loop,
    4 / M_PER_DEG,
    40 / M_PER_DEG,
    loop.totalLengthM - 50
  );
  assert.ok(nearStem && nearReturn);
  assert.ok(nearStem.distM < 120, `Expected outgoing pass, got ${nearStem.distM}`);
  assert.ok(
    nearReturn.distM > loop.totalLengthM - 150,
    `Expected return pass, got ${nearReturn.distM}`
  );
});
