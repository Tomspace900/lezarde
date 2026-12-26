import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  getWalkCameraPadding,
  leadPoint,
  shortestAngleDelta,
} from '../src/lib/walkCameraController.js';

test('shortestAngleDelta wraps cleanly across north (0° / 360°)', () => {
  assert.equal(shortestAngleDelta(350, 10), 20);
  assert.equal(shortestAngleDelta(10, 350), -20);
  assert.equal(shortestAngleDelta(90, 90), 0);
  assert.equal(shortestAngleDelta(0, 180), -180);
});

test('leadPoint projects north and east in geographic coordinates', () => {
  const [lonN, latN] = leadPoint(48.8, 2.2, 0, 100);
  assert.ok(Math.abs(lonN - 2.2) < 1e-6);
  assert.ok(latN > 48.8 && Math.abs((latN - 48.8) * 111132.92 - 100) < 0.1);

  const [lonE, latE] = leadPoint(48.8, 2.2, 90, 100);
  assert.ok(Math.abs(latE - 48.8) < 1e-6);
  const eastMeters = (lonE - 2.2) * 111319.49 * Math.cos((48.8 * Math.PI) / 180);
  assert.ok(Math.abs(eastMeters - 100) < 0.1);
});

test('getWalkCameraPadding returns distinct mobile/desktop and live/play insets', () => {
  const liveMobile = getWalkCameraPadding('live', true);
  const liveDesktop = getWalkCameraPadding('live', false);
  assert.deepEqual(liveMobile, { top: 72, bottom: 185, left: 16, right: 16 });
  assert.deepEqual(liveDesktop, { top: 72, bottom: 185, left: 16, right: 16 });

  const playMobile = getWalkCameraPadding('play', true);
  const playDesktop = getWalkCameraPadding('play', false);
  assert.deepEqual(playMobile, { top: 96, bottom: 165, left: 16, right: 16 });
  assert.deepEqual(playDesktop, { top: 56, bottom: 140, left: 400, right: 32 });
});
