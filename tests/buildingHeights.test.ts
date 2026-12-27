import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveIgnBuildingHeights } from '../server/buildingTiles.js';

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
