import assert from 'node:assert/strict';
import test from 'node:test';
import { harmonizeRoofMaterials, mainMaterialDigit } from '../server/buildingTiles.js';
import type { HeightRaster, InfraredRaster } from '../server/ignRasters.js';
import { coversWholeTile, detectTrees } from '../server/lidarTrees.js';
import { mergeTrees } from '../server/vegetationTiles.js';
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

test('OSM trees missed by the survey are kept, matched ones only lend their species', () => {
  const at = (lonU6: number, latU6: number, sp: 0 | 1 | 2 | 3, h = 10) => ({ lonU6, latU6, h, rad: 3, sp });
  const merged = mergeTrees([at(0, 0, 0, 15)], [at(20, 10, 2, 8), at(400, 0, 1, 7)], () => false, 78_000);
  assert.deepEqual(merged.map((t) => [t.lonU6, t.h, t.sp]), [[0, 15, 2], [400, 7, 1]]);
});

test('a district keeps one roof family: unknown and stray roofs follow their street', () => {
  const house = (i: number, rm?: number, sizeU6 = 90) => {
    const x = i * 60;
    return { h: 9, rs: 2, r: [x, 0, x + sizeU6, 0, x + sizeU6, sizeU6, x, sizeU6, x, 0], ...(rm ? { rm } : {}) };
  };
  const street = [house(0, 3), house(1, 3), house(2, 3), house(3, 2), house(4), house(5, 3), house(6, 3), house(7, 3)];
  const church = house(8, 1, 1200);
  harmonizeRoofMaterials([...street, church], 45);
  assert.deepEqual(street.map((b) => b.rm), new Array(8).fill(3));
  assert.equal(church.rm, 1);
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
