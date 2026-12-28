import assert from 'node:assert/strict';
import test from 'node:test';
import { facadeColor, mainMaterialDigit, sampleRoofColor } from '../server/facades.js';
import type { HeightRaster, InfraredRaster } from '../server/ignRasters.js';
import { coversWholeTile, detectTrees } from '../server/lidarTrees.js';
import { isLeafFall, leafAmount } from '../shared/season.js';

const SIZE = 128;
const M_PER_PX = 1.6;

type Paint = (x: number, y: number) => { h?: number; nir?: number; red?: number; green?: number } | null;

function rasters(...layers: Paint[]): { height: HeightRaster; infrared: InfraredRaster } {
  const heightM = new Float32Array(SIZE * SIZE);
  const data = new Uint8Array(SIZE * SIZE * 3).fill(120);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      for (const layer of layers) {
        const p = layer(x, y);
        if (!p) continue;
        const i = y * SIZE + x;
        heightM[i] = p.h ?? heightM[i];
        data.set([p.nir ?? 120, p.red ?? 120, p.green ?? 120], i * 3);
      }
    }
  }
  return { height: { size: SIZE, heightM }, infrared: { size: SIZE, channels: 3, data } };
}

const crown = (cx: number, cy: number, h: number, radiusPx: number): Paint => (x, y) => {
  const d = Math.hypot(x - cx, y - cy);
  return d <= radiusPx ? { h: h * (1 - 0.35 * (d / radiusPx) ** 2), nir: 200, red: 70 } : null;
};

test('each crown gives one tree, at its place, with its height and width', () => {
  const { height, infrared } = rasters(crown(30, 40, 15, 4), crown(60, 40, 8, 3), crown(90, 100, 22, 5));
  const trees = detectTrees(height, infrared, () => false, M_PER_PX, 100).sort((a, b) => a.px - b.px);
  assert.deepEqual(trees.map((t) => [t.px, t.py]), [[30, 40], [60, 40], [90, 100]]);
  assert.deepEqual(trees.map((t) => Math.round(t.heightM)), [15, 8, 22]);
  assert.ok(Math.abs(trees[2].radiusM - 5 * M_PER_PX) < 1.2);
});

test('bridges, buildings and lamp posts are not trees', () => {
  const bridge: Paint = (_x, y) => (y > 20 && y < 30 ? { h: 9 } : null);
  const lampPost: Paint = (x, y) => (x === 100 && y === 60 ? { h: 9, nir: 200, red: 70 } : null);
  const { height, infrared } = rasters(bridge, lampPost, crown(60, 90, 12, 4));
  const greenRoof = (i: number) => i % SIZE > 50 && Math.floor(i / SIZE) > 80;
  assert.equal(detectTrees(height, infrared, greenRoof, M_PER_PX, 100).length, 0);
  assert.equal(detectTrees(height, infrared, () => false, M_PER_PX, 100).length, 1);
});

test('a tile only half covered by LiDAR is not trusted', () => {
  const meadow = (measuredUpTo: number): Paint => (x) => ({ h: x < measuredUpTo ? 0.02 : 0, nir: 200, red: 70 });
  const isCovered = (upTo: number) => {
    const { height, infrared } = rasters(meadow(upTo));
    return coversWholeTile(height, infrared);
  };
  assert.equal(isCovered(SIZE), true);
  assert.equal(isCovered(SIZE / 2), false);
  // Open sea is flat and not green: it says nothing about coverage
  const sea = rasters(() => ({ h: 0, nir: 20, red: 60 }));
  assert.equal(coversWholeTile(sea.height, sea.infrared), true);
});

test('dense forests stay within the tree budget with wider crowns', () => {
  const forest: Paint = (x, y) => ({ h: 14 + 3 * Math.sin(x * 1.9) * Math.sin(y * 1.9), nir: 200, red: 70 });
  const { height, infrared } = rasters(forest);
  const dense = detectTrees(height, infrared, () => false, M_PER_PX, 500);
  const capped = detectTrees(height, infrared, () => false, M_PER_PX, 20);
  assert.ok(capped.length <= 80 && capped.length > 20);
  const meanRadius = (list: typeof dense) => list.reduce((s, t) => s + t.radiusM, 0) / list.length;
  assert.ok(meanRadius(capped) > meanRadius(dense));
});

test('BD TOPO material codes with a leading zero keep their material', () => {
  assert.equal(mainMaterialDigit('01'), '1');
  assert.equal(mainMaterialDigit('20'), '2');
  assert.equal(mainMaterialDigit('14'), '1');
  assert.equal(mainMaterialDigit('00'), '0');
  assert.equal(mainMaterialDigit(null), '0');
});

test('roof tone follows the imagery: tiles are warm, zinc is neutral, planted roofs are green', () => {
  const ring: [number, number][] = [[10, 10], [40, 10], [40, 40], [10, 40], [10, 10]];
  const tone = (nir: number, red: number, green: number) => {
    const c = sampleRoofColor(rasters(() => ({ nir, red, green })).infrared, ring);
    return { r: c >> 16, g: (c >> 8) & 255, b: c & 255 };
  };
  const tiles = tone(170, 170, 120);
  assert.ok(tiles.r > tiles.g + 25 && tiles.g > tiles.b);
  const zinc = tone(140, 140, 140);
  assert.ok(Math.abs(zinc.r - zinc.b) < 15);
  const planted = tone(210, 70, 90);
  assert.ok(planted.g > planted.r);
});

test('façade colors are stable for a building and vary between neighbours', () => {
  const input = { wallMaterial: '10', builtOn: '1880-01-01', eaveH: 18, isLight: false };
  assert.equal(facadeColor({ ...input, seed: 0.3 }), facadeColor({ ...input, seed: 0.3 }));
  assert.ok(new Set([0.05, 0.3, 0.6, 0.95].map((seed) => facadeColor({ ...input, seed }))).size > 1);
});

test('foliage follows the hemisphere', () => {
  assert.equal(leafAmount(7, 45), 1);
  assert.equal(leafAmount(1, 45), 0);
  assert.equal(leafAmount(1, -34), 1);
  assert.equal(leafAmount(7, -34), 0);
  assert.equal(leafAmount(1, 5), 1);
  assert.equal(isLeafFall(10, 45), true);
  assert.equal(isLeafFall(4, -34), true);
  assert.equal(isLeafFall(10, -34), false);
});
