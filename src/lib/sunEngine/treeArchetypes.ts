import * as THREE from 'three';
import { clamp01 } from './coordinates';

/**
 * Per-archetype vertical crown center fraction and horizontal radius scale
 * for the unified 1-draw-call instanced tree shadow proxy:
 *  0 = broadleaf, 1 = conifer, 2 = grove clump, 3 = columnar
 */
export const TREE_SHADOW_PROXY_CROWN_CENTER: readonly [number, number, number, number] = [
  0.65,
  0.60,
  0.60,
  0.62,
];

export const TREE_SHADOW_PROXY_RAD_SCALE: readonly [number, number, number, number] = [
  1.0,
  0.90,
  1.06,
  0.72,
];

/**
 * Welds duplicate vertices of a part into a shared indexed mesh and computes silky-smooth
 * vertex normals (cutting vertex shader invocations by ~35% vs flat-shaded non-indexed meshes).
 */
function appendWeldedTreePart(
  g: THREE.BufferGeometry,
  colorFn: (y: number, out: THREE.Color) => void,
  positions: number[],
  normals: number[],
  colors: number[],
  indices: number[],
  tmpCol: THREE.Color
): void {
  const srcPos = g.getAttribute('position');
  const srcIdx = g.getIndex();
  const vertCount = srcIdx ? srcIdx.count : srcPos.count;

  const baseVertexOffset = positions.length / 3;
  const localMap = new Map<string, number>();
  const localPos: number[] = [];
  const localIdx: number[] = [];

  for (let i = 0; i < vertCount; i++) {
    const vi = srcIdx ? srcIdx.getX(i) : i;
    const x = srcPos.getX(vi);
    const y = srcPos.getY(vi);
    const z = srcPos.getZ(vi);
    const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    let mapped = localMap.get(key);
    if (mapped === undefined) {
      mapped = localPos.length / 3;
      localMap.set(key, mapped);
      localPos.push(x, y, z);
    }
    localIdx.push(mapped);
  }

  const welded = new THREE.BufferGeometry();
  welded.setAttribute('position', new THREE.Float32BufferAttribute(localPos, 3));
  welded.setIndex(localIdx);
  welded.computeVertexNormals();

  const wPos = welded.getAttribute('position');
  const wNorm = welded.getAttribute('normal');
  for (let i = 0; i < wPos.count; i++) {
    const x = wPos.getX(i);
    const y = wPos.getY(i);
    const z = wPos.getZ(i);
    positions.push(x, y, z);
    normals.push(wNorm.getX(i), wNorm.getY(i), wNorm.getZ(i));
    colorFn(y, tmpCol);
    colors.push(tmpCol.r, tmpCol.g, tmpCol.b);
  }
  for (let i = 0; i < localIdx.length; i++) {
    indices.push(baseVertexOffset + localIdx[i]);
  }

  welded.dispose();
  g.dispose();
}

function finalizeIndexedTreeBaseGeometry(
  positions: number[],
  normals: number[],
  colors: number[],
  indices: number[]
): THREE.BufferGeometry {
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  merged.setIndex(indices);
  return merged;
}

/**
 * Archetype 0 — Sculpted Broadleaf maquette tree (indexed smooth dome + 5-sided open trunk).
 */
export function buildBroadleafTreeGeometry(lowPoly = false): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const tmpCol = new THREE.Color();

  const barkCol = new THREE.Color(0x9a8570);
  const crownLow = new THREE.Color(0x5e836b);
  const crownMid = new THREE.Color(0x789e74);
  const crownTop = new THREE.Color(0xa6be82);

  const trunk = new THREE.CylinderGeometry(0.09, 0.15, 0.4, lowPoly ? 4 : 5, 1, true);
  trunk.translate(0, 0.2, 0);
  appendWeldedTreePart(trunk, (_y, out) => out.copy(barkCol), positions, normals, colors, indices, tmpCol);

  const crown = new THREE.IcosahedronGeometry(0.92, lowPoly ? 0 : 1);
  const cPos = crown.getAttribute('position');
  for (let i = 0; i < cPos.count; i++) {
    const x = cPos.getX(i);
    const y = cPos.getY(i);
    const z = cPos.getZ(i);
    const lobe = 1 + 0.12 * Math.sin(x * 3.1 + y * 1.4) + 0.08 * Math.cos(z * 2.4 - x * 2.1);
    const ySculpt = y < 0 ? y * 0.42 : y * 0.56;
    cPos.setXYZ(i, x * lobe, ySculpt, z * lobe * 0.96);
  }
  crown.translate(0, 0.65, 0);
  appendWeldedTreePart(
    crown,
    (y, out) => {
      const t = clamp01((y - 0.3) / 0.68);
      if (t < 0.5) out.lerpColors(crownLow, crownMid, t * 2);
      else out.lerpColors(crownMid, crownTop, (t - 0.5) * 2);
    },
    positions,
    normals,
    colors,
    indices,
    tmpCol
  );

  return finalizeIndexedTreeBaseGeometry(positions, normals, colors, indices);
}

/**
 * Archetype 1 — Conifer (Pine / Spruce) maquette tree: 3 stacked rotated welded cones + trunk.
 */
export function buildConiferTreeGeometry(lowPoly = false): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const tmpCol = new THREE.Color();

  const barkCol = new THREE.Color(0x8c6f5a);
  const pineLow = new THREE.Color(0x45685d);
  const pineMid = new THREE.Color(0x557d6d);
  const pineTop = new THREE.Color(0x769b82);

  const sides = lowPoly ? 5 : 7;
  const trunk = new THREE.CylinderGeometry(0.08, 0.14, 0.34, lowPoly ? 4 : 5, 1, true);
  trunk.translate(0, 0.17, 0);
  appendWeldedTreePart(trunk, (_y, out) => out.copy(barkCol), positions, normals, colors, indices, tmpCol);

  const c1 = new THREE.ConeGeometry(0.92, 0.44, sides, 1, false);
  c1.translate(0, 0.46, 0);
  appendWeldedTreePart(
    c1,
    (y, out) => out.lerpColors(pineLow, pineMid, clamp01((y - 0.24) / 0.44)),
    positions,
    normals,
    colors,
    indices,
    tmpCol
  );

  const c2 = new THREE.ConeGeometry(0.72, 0.42, sides, 1, true);
  c2.rotateY(Math.PI / sides);
  c2.translate(0, 0.66, 0);
  appendWeldedTreePart(
    c2,
    (y, out) => out.lerpColors(pineMid, pineTop, clamp01((y - 0.45) / 0.42) * 0.65),
    positions,
    normals,
    colors,
    indices,
    tmpCol
  );

  const c3 = new THREE.ConeGeometry(0.46, 0.36, sides, 1, true);
  c3.rotateY((2 * Math.PI) / sides);
  c3.translate(0, 0.84, 0);
  appendWeldedTreePart(
    c3,
    (y, out) => out.lerpColors(pineMid, pineTop, 0.45 + clamp01((y - 0.66) / 0.36) * 0.55),
    positions,
    normals,
    colors,
    indices,
    tmpCol
  );

  return finalizeIndexedTreeBaseGeometry(positions, normals, colors, indices);
}

/**
 * Archetype 2 — Multi-crown woodland grove clump (3 overlapping welded organic domes).
 */
export function buildGroveClumpGeometry(lowPoly = false): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const tmpCol = new THREE.Color();

  const crownLow = new THREE.Color(0x5c8068);
  const crownMid = new THREE.Color(0x769c72);
  const crownTop = new THREE.Color(0xa3bc80);

  const colorCrown = (y: number, out: THREE.Color) => {
    const t = clamp01((y - 0.18) / 0.82);
    if (t < 0.5) out.lerpColors(crownLow, crownMid, t * 2);
    else out.lerpColors(crownMid, crownTop, (t - 0.5) * 2);
  };

  const mainDome = new THREE.IcosahedronGeometry(0.88, lowPoly ? 0 : 1);
  const mPos = mainDome.getAttribute('position');
  for (let i = 0; i < mPos.count; i++) {
    const x = mPos.getX(i);
    const y = mPos.getY(i);
    const z = mPos.getZ(i);
    const lobe = 1 + 0.1 * Math.sin(x * 2.9 + z * 2.5);
    mPos.setXYZ(i, x * 1.04 * lobe, y < 0 ? y * 0.44 : y * 0.58, z * 0.98 * lobe);
  }
  mainDome.translate(0, 0.62, 0);
  appendWeldedTreePart(mainDome, colorCrown, positions, normals, colors, indices, tmpCol);

  const lobeA = new THREE.IcosahedronGeometry(0.62, 0);
  lobeA.scale(1.12, 0.52, 1.04);
  lobeA.rotateY(0.5);
  lobeA.translate(0.54, 0.48, 0.34);
  appendWeldedTreePart(lobeA, colorCrown, positions, normals, colors, indices, tmpCol);

  const lobeB = new THREE.IcosahedronGeometry(0.54, 0);
  lobeB.scale(1.08, 0.48, 1.12);
  lobeB.rotateY(-0.7);
  lobeB.translate(-0.48, 0.44, -0.36);
  appendWeldedTreePart(lobeB, colorCrown, positions, normals, colors, indices, tmpCol);

  return finalizeIndexedTreeBaseGeometry(positions, normals, colors, indices);
}

/**
 * Archetype 3 — Columnar / Slender tree (Peupleraie / Poplar / Cypress / Birch).
 */
export function buildColumnarTreeGeometry(lowPoly = false): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const tmpCol = new THREE.Color();

  const barkCol = new THREE.Color(0x9a8874);
  const colLow = new THREE.Color(0x63896b);
  const colMid = new THREE.Color(0x87aa7a);
  const colTop = new THREE.Color(0xb2c68a);

  const trunk = new THREE.CylinderGeometry(0.07, 0.12, 0.28, lowPoly ? 4 : 5, 1, true);
  trunk.translate(0, 0.14, 0);
  appendWeldedTreePart(trunk, (_y, out) => out.copy(barkCol), positions, normals, colors, indices, tmpCol);

  const crown = new THREE.IcosahedronGeometry(0.62, lowPoly ? 0 : 1);
  const cPos = crown.getAttribute('position');
  for (let i = 0; i < cPos.count; i++) {
    const x = cPos.getX(i);
    const y = cPos.getY(i);
    const z = cPos.getZ(i);
    const taper = 1 - 0.18 * clamp01((y + 0.62) / 1.24);
    const lobe = 1 + 0.08 * Math.sin(y * 4.5 + x * 3.0);
    cPos.setXYZ(i, x * taper * lobe, y * 0.64, z * taper * lobe);
  }
  crown.translate(0, 0.61, 0);
  appendWeldedTreePart(
    crown,
    (y, out) => {
      const t = clamp01((y - 0.22) / 0.78);
      if (t < 0.5) out.lerpColors(colLow, colMid, t * 2);
      else out.lerpColors(colMid, colTop, (t - 0.5) * 2);
    },
    positions,
    normals,
    colors,
    indices,
    tmpCol
  );

  return finalizeIndexedTreeBaseGeometry(positions, normals, colors, indices);
}

/**
 * Shared welded low-poly inset dome/ellipsoid shadow proxy (8 tris, 6 verts, centered at origin).
 * Used by the unified 1-draw-call `THREE.InstancedMesh` per tile so instance matrices encode each
 * tree's exact position, canopy radius, height, and archetype vertical crown center.
 */
export function buildUnifiedTreeShadowProxyGeometry(): THREE.BufferGeometry {
  const g = new THREE.OctahedronGeometry(0.82, 0);
  g.scale(1.0, 0.44, 1.0);

  const pos = g.getAttribute('position');
  const srcIdx = g.getIndex();
  const count = srcIdx ? srcIdx.count : pos.count;
  const map = new Map<string, number>();
  const outPos: number[] = [];
  const outIdx: number[] = [];
  for (let i = 0; i < count; i++) {
    const vi = srcIdx ? srcIdx.getX(i) : i;
    const x = pos.getX(vi);
    const y = pos.getY(vi);
    const z = pos.getZ(vi);
    const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    let idx = map.get(key);
    if (idx === undefined) {
      idx = outPos.length / 3;
      map.set(key, idx);
      outPos.push(x, y, z);
    }
    outIdx.push(idx);
  }
  g.dispose();

  const res = new THREE.BufferGeometry();
  res.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  res.setIndex(outIdx);
  return res;
}

export function createInstancedTreeBufferGeometry(
  baseGeom: THREE.BufferGeometry,
  posRadAttr: THREE.InstancedBufferAttribute,
  metaAttr: THREE.InstancedBufferAttribute,
  instanceCount: number
): THREE.InstancedBufferGeometry {
  const geom = new THREE.InstancedBufferGeometry();
  if (baseGeom.index) {
    geom.setIndex(baseGeom.index);
  }
  geom.setAttribute('position', baseGeom.getAttribute('position'));
  if (baseGeom.hasAttribute('normal')) {
    geom.setAttribute('normal', baseGeom.getAttribute('normal'));
  }
  if (baseGeom.hasAttribute('color')) {
    geom.setAttribute('color', baseGeom.getAttribute('color'));
  }
  geom.setAttribute('aInstPosRad', posRadAttr);
  geom.setAttribute('aInstMeta', metaAttr);
  geom.instanceCount = instanceCount;
  return geom;
}

export interface TreeArchetypeGeometries {
  high: [
    THREE.BufferGeometry,
    THREE.BufferGeometry,
    THREE.BufferGeometry,
    THREE.BufferGeometry,
  ];
  low: [
    THREE.BufferGeometry,
    THREE.BufferGeometry,
    THREE.BufferGeometry,
    THREE.BufferGeometry,
  ];
  shadowProxy: THREE.BufferGeometry;
  dispose: () => void;
}

export function createTreeArchetypeGeometries(): TreeArchetypeGeometries {
  const high: TreeArchetypeGeometries['high'] = [
    buildBroadleafTreeGeometry(false),
    buildConiferTreeGeometry(false),
    buildGroveClumpGeometry(false),
    buildColumnarTreeGeometry(false),
  ];
  const low: TreeArchetypeGeometries['low'] = [
    buildBroadleafTreeGeometry(true),
    buildConiferTreeGeometry(true),
    buildGroveClumpGeometry(true),
    buildColumnarTreeGeometry(true),
  ];
  const shadowProxy = buildUnifiedTreeShadowProxyGeometry();

  return {
    high,
    low,
    shadowProxy,
    dispose() {
      for (const g of high) g.dispose();
      for (const g of low) g.dispose();
      shadowProxy.dispose();
    },
  };
}
