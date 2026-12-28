import assert from 'node:assert/strict';
import test from 'node:test';
import { ShadowEngine, type RawBuilding } from '../server/shadows.js';
import type { DatasetMeta, SunPosition } from '../shared/types.js';
import { buildPackedTileGeometry } from '../src/lib/tileGeometryBuilder.js';

/**
 * The walk planner and the 3D map compute shade separately. These tests cast the same sun rays
 * through both: the planner's volumes, and the triangles drawn on screen.
 */
const META = { center: { lat: 45, lon: 0 } } as DatasetMeta;
const EYE_M = 1.5;

type Ring = [number, number][];

const RECTANGLE: Ring = [[-20, -6], [20, -6], [20, 6], [-20, 6], [-20, -6]];
const L_SHAPE: Ring = [[-15, -12], [15, -12], [15, 0], [0, 0], [0, 14], [-15, 14], [-15, -12]];
const TOWER: Ring = [[-5, -5], [5, -5], [5, 5], [-5, 5], [-5, -5]];
const BLOCK: Ring = [[-25, -20], [25, -20], [25, 20], [-25, 20], [-25, -20]];
const COURTYARD: Ring = [[-14, -10], [14, -10], [14, 10], [-14, 10], [-14, -10]];

function rotate(ring: Ring, degrees: number): Ring {
  const a = (degrees * Math.PI) / 180;
  return ring.map(([x, y]) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]);
}

function building(ring: Ring, props: Partial<RawBuilding>): RawBuilding {
  const xs = ring.map((p) => p[0]);
  const ys = ring.map((p) => p[1]);
  return { h: 12, r: ring, b: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], ...props };
}

function sunAt(azimuthDeg: number, altitudeDeg: number): SunPosition {
  const azimuth = (azimuthDeg * Math.PI) / 180;
  const altitude = (altitudeDeg * Math.PI) / 180;
  return { altitude, altitudeDeg, azimuth, azimuthDeg, sunDir: [Math.sin(azimuth), Math.cos(azimuth)], isDay: true };
}

function drawnTriangles(b: RawBuilding): Float32Array {
  const open = (ring: Ring) => ring.slice(0, -1).flat();
  return buildPackedTileGeometry({
    schemaVersion: 2,
    buildings: [[b.h, b.mh ?? 0, b.rs ?? 0, b.rh ?? 0, b.rd ?? -1, 0, 0, 0, ...open(b.r)]],
    buildingHoles: (b.holes ?? []).map((hole) => [0, ...open(hole)]),
  }).bldgPositions;
}

/** Möller–Trumbore against every drawn triangle (x = East, y = up, z = South) */
function isShadedOnMap(tris: Float32Array, x: number, y: number, sun: SunPosition): boolean {
  const cosAlt = Math.cos(sun.altitude);
  const d = [sun.sunDir[0] * cosAlt, Math.sin(sun.altitude), -sun.sunDir[1] * cosAlt];
  const o = [x, EYE_M, -y];
  for (let i = 0; i < tris.length; i += 9) {
    const e1 = [tris[i + 3] - tris[i], tris[i + 4] - tris[i + 1], tris[i + 5] - tris[i + 2]];
    const e2 = [tris[i + 6] - tris[i], tris[i + 7] - tris[i + 1], tris[i + 8] - tris[i + 2]];
    const p = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
    const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
    if (Math.abs(det) < 1e-9) continue;
    const s = [o[0] - tris[i], o[1] - tris[i + 1], o[2] - tris[i + 2]];
    const u = (s[0] * p[0] + s[1] * p[1] + s[2] * p[2]) / det;
    if (u < 0 || u > 1) continue;
    const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
    const v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) / det;
    if (v < 0 || u + v > 1) continue;
    if ((e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det > 0) return true;
  }
  return false;
}

const CASES: { name: string; building: RawBuilding }[] = [
  { name: 'flat roof', building: building(RECTANGLE, {}) },
  { name: 'gabled roof', building: building(rotate(RECTANGLE, 27), { rs: 2, rh: 5 }) },
  { name: 'gabled roof with an explicit slope direction', building: building(RECTANGLE, { rs: 2, rh: 5, rd: 90 }) },
  { name: 'hipped roof', building: building(rotate(RECTANGLE, -40), { rs: 3, rh: 5 }) },
  { name: 'hipped roof on an L-shaped footprint', building: building(L_SHAPE, { rs: 3, rh: 4 }) },
  { name: 'mansard roof', building: building(rotate(RECTANGLE, 12), { h: 18, rs: 6, rh: 4 }) },
  { name: 'spire', building: building(TOWER, { h: 30, rs: 1, rh: 18 }) },
  { name: 'dome', building: building(TOWER, { h: 20, rs: 4, rh: 8 }) },
  { name: 'shed roof', building: building(RECTANGLE, { rs: 5, rh: 4 }) },
  { name: 'barrel roof', building: building(RECTANGLE, { rs: 7, rh: 4 }) },
  { name: 'overhang', building: building(RECTANGLE, { mh: 6 }) },
  { name: 'courtyard', building: building(rotate(BLOCK, 18), { h: 14, holes: [rotate(COURTYARD, 18)] }) },
  {
    name: 'two courtyards',
    building: building(BLOCK, {
      h: 10,
      holes: [
        [[-20, -12], [-4, -12], [-4, 12], [-20, 12], [-20, -12]],
        [[4, -12], [20, -12], [20, 12], [4, 12], [4, -12]],
      ],
    }),
  },
];

for (const { name, building: b } of CASES) {
  test(`walk planner and 3D map agree on shade: ${name}`, () => {
    const planner = new ShadowEngine([b], META);
    const tris = drawnTriangles(b);
    let compared = 0;
    let shaded = 0;
    const mismatches: string[] = [];
    for (const [azimuth, altitude] of [[180, 25], [235, 40], [120, 55], [75, 15]]) {
      const sun = sunAt(azimuth, altitude);
      for (let x = -48.3; x < 50; x += 2.9) {
        for (let y = -48.7; y < 50; y += 2.9) {
          if (planner.isInsideBuilding(x, y)) continue;
          compared++;
          const onMap = isShadedOnMap(tris, x, y, sun);
          if (onMap) shaded++;
          if (onMap !== (planner.getPointSunTransmission(x, y, sun) === 0)) {
            mismatches.push(`${x.toFixed(1)},${y.toFixed(1)} az${azimuth} alt${altitude} map=${onMap}`);
          }
        }
      }
    }
    assert.ok(shaded > 40, `only ${shaded} shaded points`);
    // Shadow outlines may differ by centimeters where a slope is sampled every meter
    assert.ok(
      mismatches.length <= compared * 0.004,
      `${mismatches.length}/${compared} points disagree: ${mismatches.slice(0, 5).join(' | ')}`
    );
  });
}

test('a courtyard is walkable open air, not the inside of a building', () => {
  const engine = new ShadowEngine([building(BLOCK, { h: 6, holes: [COURTYARD] })], META);
  assert.equal(engine.isInsideBuilding(0, 0), false);
  assert.equal(engine.isInsideBuilding(20, 0), true);
  assert.equal(engine.getPointSunTransmission(0, 0, sunAt(180, 60)), 1);
});

test('deciduous trees let more sun through in winter, evergreens do not', () => {
  const at = (sp: 0 | 1, month: number) =>
    new ShadowEngine([], META, { trees: [{ x: 0, y: -5, h: 12, rad: 4, sp }] }).getPointSunTransmission(
      0, 0, sunAt(180, 40), month
    );
  assert.ok(at(0, 1) > 0.5);
  assert.ok(at(0, 7) < 0.3);
  assert.equal(at(1, 1), at(1, 7));
});

test('surveyed areas are shaded by their trees, not by their outline', () => {
  const wood = { h: 14, leafType: 'broadleaved' as const, kind: 'wood' as const, b: [-50, -50, 50, 50] as [number, number, number, number], r: rotate([[-50, -50], [50, -50], [50, 50], [-50, 50], [-50, -50]], 0) };
  const shade = (surveyed: boolean) =>
    new ShadowEngine([], META, { canopies: [{ ...wood, surveyed }] }).getPointSunTransmission(0, 0, sunAt(180, 40), 7);
  assert.ok(shade(false) < 0.3);
  assert.equal(shade(true), 1);
});
