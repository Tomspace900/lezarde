import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mainMaterialDigit,
  resolveIgnBuildingHeights,
  resolveOsmRoofHeight,
} from '../server/buildingTiles.js';

test('IGN null altitude_minimale_toit does not coerce to 0 m ASL and inflate measuredRise', () => {
  const res = resolveIgnBuildingHeights({
    hauteur: 24.0,
    nombre_d_etages: 7,
    altitude_minimale_sol: 368.9,
    altitude_minimale_toit: null,
    altitude_maximale_toit: 393.0,
  });
  assert.equal(res.eaveH, 24.0);
  assert.equal(res.measuredRise, 0);
  assert.equal(res.hasAltMaxToit, true);
});

test('IGN null altitude_minimale_sol with null hauteur falls back to floors, never roof altitude ASL', () => {
  const res = resolveIgnBuildingHeights({
    hauteur: null,
    nombre_d_etages: 4,
    altitude_minimale_sol: null,
    altitude_minimale_toit: 382.0,
    altitude_maximale_toit: 386.5,
  });
  assert.equal(res.eaveH, 12.4);
  assert.equal(res.measuredRise, 4.5);
});

test('IGN null hauteur and null floors and null altitude_minimale_sol uses default height instead of altitude ASL', () => {
  const res = resolveIgnBuildingHeights({
    hauteur: null,
    nombre_d_etages: null,
    altitude_minimale_sol: null,
    altitude_minimale_toit: null,
    altitude_maximale_toit: 412.0,
    construction_legere: false,
  });
  assert.equal(res.eaveH, 7.5);
  assert.equal(res.measuredRise, 0);
});

test('IGN sentinel or outlier hauteur and roof rise values are rejected cleanly', () => {
  const res = resolveIgnBuildingHeights({
    hauteur: 9999,
    nombre_d_etages: 3,
    altitude_minimale_sol: 350.0,
    altitude_minimale_toit: 359.0,
    altitude_maximale_toit: 420.0,
  });
  assert.equal(res.eaveH, 9.0);
  assert.equal(res.measuredRise, 0);
});

test('a tagged spire keeps its height, however tall', () => {
  const spire = { taggedM: 64, levels: NaN, shape: 1, totalM: 114, spanM: 21 };
  assert.equal(resolveOsmRoofHeight(spire), 64);
});

test('an impossible roof height falls back to the footprint', () => {
  const house = { taggedM: 900, levels: NaN, shape: 2, totalM: 9, spanM: 10 };
  assert.ok(resolveOsmRoofHeight(house) < 5);
});

test('a slender tower without a tagged roof height still tapers, a wide one gets a low cap', () => {
  const tower = { taggedM: NaN, levels: NaN, shape: 1, totalM: 90, spanM: 15 };
  assert.ok(resolveOsmRoofHeight(tower) > 30);
  assert.ok(resolveOsmRoofHeight({ ...tower, totalM: 20 }) <= 10);
});

test('mainMaterialDigit reads two-digit IGN material codes accurately', () => {
  assert.equal(mainMaterialDigit('01'), '1');
  assert.equal(mainMaterialDigit('14'), '1');
  assert.equal(mainMaterialDigit('00'), '0');
  assert.equal(mainMaterialDigit(null), '0');
});
