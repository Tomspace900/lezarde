import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextualWalkTitles, type WalkTitleContext } from '../server/walkTitles.js';

const sundayNoon: WalkTitleContext = {
  dateStr: '2026-06-21',
  hour: 12,
  isDay: true,
  hasDirectSun: true,
  skyCondition: 'sunny',
  preference: 'sun',
};

test('walk titles follow the moment, the weekday and the sky', () => {
  assert.deepEqual(contextualWalkTitles(sundayNoon).slice(0, 3), [
    'Balade du midi',
    'Sortie du dimanche',
    'Virée au soleil',
  ]);
  assert.equal(contextualWalkTitles({ ...sundayNoon, hour: 9 })[0], 'Balade du matin');
  assert.equal(contextualWalkTitles({ ...sundayNoon, preference: 'shade' })[2], 'Virée au frais');
});

test('night walks never mention the sun and stay distinct', () => {
  const night = { ...sundayNoon, hour: 22, isDay: false, hasDirectSun: false, skyCondition: 'night' as const };
  const titles = contextualWalkTitles(night);
  assert.equal(titles[0], 'Balade nocturne');
  assert.equal(titles[2], 'Virée nocturne');
  assert.equal(new Set(titles).size, titles.length);
  assert.equal(contextualWalkTitles({ ...night, hour: 7 })[0], 'Balade avant l’aube');
});
