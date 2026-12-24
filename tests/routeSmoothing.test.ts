import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RouteLoop } from '../shared/types.js';
import { buildSmoothedRoute, type SmoothedRoutePoint } from '../src/lib/routeSmoothing.js';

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
