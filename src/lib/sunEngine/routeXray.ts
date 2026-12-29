import type * as maplibregl from 'maplibre-gl';
import * as THREE from 'three';
import type { RouteLoop } from '../../../shared/types';
import { buildSmoothedRoute, routeBaseColor } from '../routeSmoothing';
import { sampleAbsoluteTerrainY, type FloatingOrigin } from './coordinates';
import type { SunMaterials } from './materials';

/**
 * 2-pass GPU depth-tested, terrain-conforming smooth 3D route ribbon:
 *  - Curved corners (`buildSmoothedRoute`) with round joins on their outer edge
 *  - Two layers: greenery on the wide base, sun / shade on the line above it
 *  - Soft vertex-color transitions along both layers
 *  - Pass 1 (occluded, `GreaterDepth`, renderOrder 8/9): slimmed screen-space dashed x-ray behind buildings, smoothly blending to near-solid when zoomed out (`z <= 14.8`)
 *  - Pass 2 (front, `LessEqualDepth`, renderOrder 10/12): full-width solid ribbon on open streets, with live-walk shadows painted only on the visible street pass (renderOrder 11/13)
 */
export class RouteXrayOverlay {
  readonly occCasingMesh: THREE.Mesh;
  readonly occCoreMesh: THREE.Mesh;
  readonly casingMesh: THREE.Mesh;
  readonly casingShadowMesh: THREE.Mesh;
  readonly coreMesh: THREE.Mesh;
  readonly coreShadowMesh: THREE.Mesh;

  private activeRoute: RouteLoop | null = null;
  private previewShadowsActive = false;
  private hasData = false;
  needsTerrainRefresh = false;

  private readonly origin: FloatingOrigin;
  private readonly samplePoolElev: (x: number, z: number) => number | null;

  constructor(
    scene: THREE.Scene,
    materials: SunMaterials,
    origin: FloatingOrigin,
    samplePoolElev: (x: number, z: number) => number | null
  ) {
    this.origin = origin;
    this.samplePoolElev = samplePoolElev;

    const initialCasingGeom = new THREE.BufferGeometry();
    const initialCoreGeom = new THREE.BufferGeometry();

    this.occCasingMesh = new THREE.Mesh(initialCasingGeom, materials.routeOccCasingMat);
    this.occCasingMesh.visible = false;
    this.occCasingMesh.renderOrder = 8;
    this.occCasingMesh.frustumCulled = false;
    scene.add(this.occCasingMesh);

    this.occCoreMesh = new THREE.Mesh(initialCoreGeom, materials.routeOccCoreMat);
    this.occCoreMesh.visible = false;
    this.occCoreMesh.renderOrder = 9;
    this.occCoreMesh.frustumCulled = false;
    scene.add(this.occCoreMesh);

    this.casingMesh = new THREE.Mesh(initialCasingGeom, materials.routeXrayCasingMat);
    this.casingMesh.visible = false;
    this.casingMesh.renderOrder = 10;
    this.casingMesh.frustumCulled = false;
    scene.add(this.casingMesh);

    this.casingShadowMesh = new THREE.Mesh(initialCasingGeom, materials.routeCasingShadowMat);
    this.casingShadowMesh.visible = false;
    this.casingShadowMesh.receiveShadow = true;
    this.casingShadowMesh.castShadow = false;
    this.casingShadowMesh.renderOrder = 11;
    this.casingShadowMesh.frustumCulled = false;
    scene.add(this.casingShadowMesh);

    this.coreMesh = new THREE.Mesh(initialCoreGeom, materials.routeXrayCoreMat);
    this.coreMesh.visible = false;
    this.coreMesh.renderOrder = 12;
    this.coreMesh.frustumCulled = false;
    scene.add(this.coreMesh);

    this.coreShadowMesh = new THREE.Mesh(initialCoreGeom, materials.routeCoreShadowMat);
    this.coreShadowMesh.visible = false;
    this.coreShadowMesh.receiveShadow = true;
    this.coreShadowMesh.castShadow = false;
    this.coreShadowMesh.renderOrder = 13;
    this.coreShadowMesh.frustumCulled = false;
    scene.add(this.coreShadowMesh);
  }

  setPreviewShadowActive(active: boolean): void {
    this.previewShadowsActive = active;
    const show = this.hasData && this.casingMesh.visible && active;
    this.casingShadowMesh.visible = show;
    this.coreShadowMesh.visible = show;
  }

  setActiveRoute(loop: RouteLoop | null): void {
    this.activeRoute = loop;
  }

  hide(): void {
    this.occCasingMesh.visible = false;
    this.occCoreMesh.visible = false;
    this.casingMesh.visible = false;
    this.casingShadowMesh.visible = false;
    this.coreMesh.visible = false;
    this.coreShadowMesh.visible = false;
  }

  private buildGeometry(
    map: maplibregl.Map | null,
    terrainEnabled: boolean,
    loop: RouteLoop,
    halfWidthPx: number,
    layer: 'base' | 'line'
  ): THREE.BufferGeometry | null {
    const smoothed = buildSmoothedRoute(loop);
    if (smoothed.points.length < 2) {
      return new THREE.BufferGeometry();
    }

    const positions: number[] = [];
    const normals: number[] = [];
    const extrudes: number[] = [];
    const colors: number[] = [];
    const dists: number[] = [];
    const elevLift = 0.65;

    const sampleY = (lon: number, lat: number, x: number, z: number): number | null => {
      const baseY = sampleAbsoluteTerrainY(
        map,
        terrainEnabled,
        lon,
        lat,
        x,
        z,
        this.samplePoolElev
      );
      if (baseY === null) return null;
      return baseY + elevLift;
    };

    const pushVert = (
      x: number,
      y: number,
      z: number,
      nx: number,
      nz: number,
      widthPx: number,
      r: number,
      g: number,
      b: number,
      dist: number
    ) => {
      positions.push(x, y, z);
      normals.push(0, 1, 0);
      extrudes.push(nx, widthPx, nz);
      colors.push(r, g, b);
      dists.push(dist);
    };

    const pushRoundCap = (
      cx: number,
      cy: number,
      cz: number,
      dirX: number,
      dirZ: number,
      r: number,
      g: number,
      b: number,
      dist: number
    ) => {
      const steps = 6;
      const baseAngle = Math.atan2(dirZ, dirX);
      for (let s = 0; s < steps; s++) {
        const a0 = baseAngle - Math.PI * 0.5 + (Math.PI * s) / steps;
        const a1 = baseAngle - Math.PI * 0.5 + (Math.PI * (s + 1)) / steps;
        pushVert(cx, cy, cz, 0, 0, 0, r, g, b, dist);
        pushVert(cx, cy, cz, Math.cos(a0), Math.sin(a0), halfWidthPx, r, g, b, dist);
        pushVert(cx, cy, cz, Math.cos(a1), Math.sin(a1), halfWidthPx, r, g, b, dist);
      }
    };

    const color = new THREE.Color();
    const pts: { x: number; y: number; z: number; r: number; g: number; b: number; dist: number }[] = [];
    for (let i = 0; i < smoothed.points.length; i++) {
      const sp = smoothed.points[i];
      const [x, z] = this.origin.geoToSceneXZ(sp.lat, sp.lon);
      const prev = pts[pts.length - 1];
      const segLen = prev ? Math.hypot(x - prev.x, z - prev.z) : 0;
      if (prev && segLen < 0.08) continue;
      const y = sampleY(sp.lon, sp.lat, x, z);
      if (y === null) return null;
      const [r, g, b] = layer === 'base' ? routeBaseColor(sp.green) : [sp.r, sp.g, sp.b];
      // Vertex colors are linear in Three.js: without this, the line renders paler than its legend
      color.setRGB(r, g, b, THREE.SRGBColorSpace);
      pts.push({
        x,
        y,
        z,
        r: color.r,
        g: color.g,
        b: color.b,
        dist: prev ? prev.dist + segLen : 0,
      });
    }

    if (pts.length < 2) {
      return new THREE.BufferGeometry();
    }

    const segNormals: { nx: number; nz: number; ux: number; uz: number }[] = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz) || 1;
      const ux = dx / len;
      const uz = dz / len;
      segNormals.push({ nx: -uz, nz: ux, ux, uz });
    }

    /** Fills the wedge that opens between two segments, on the outer edge of the turn. */
    const pushRoundJoin = (
      p: { x: number; y: number; z: number; r: number; g: number; b: number; dist: number },
      prevNx: number,
      prevNz: number,
      nx: number,
      nz: number
    ) => {
      const turn = Math.atan2(prevNx * nz - prevNz * nx, prevNx * nx + prevNz * nz);
      if (Math.abs(turn) < 1e-3) return;
      const outer = turn > 0 ? -1 : 1;
      const startAngle = Math.atan2(prevNz * outer, prevNx * outer);
      const steps = Math.ceil(Math.abs(turn) / 0.3);
      for (let s = 0; s < steps; s++) {
        const a0 = startAngle + (turn * s) / steps;
        const a1 = startAngle + (turn * (s + 1)) / steps;
        pushVert(p.x, p.y, p.z, 0, 0, 0, p.r, p.g, p.b, p.dist);
        pushVert(p.x, p.y, p.z, Math.cos(a0), Math.sin(a0), halfWidthPx, p.r, p.g, p.b, p.dist);
        pushVert(p.x, p.y, p.z, Math.cos(a1), Math.sin(a1), halfWidthPx, p.r, p.g, p.b, p.dist);
      }
    };

    for (let i = 0; i < segNormals.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const { nx, nz } = segNormals[i];

      if (i > 0) {
        const prevN = segNormals[i - 1];
        pushRoundJoin(a, prevN.nx, prevN.nz, nx, nz);
      }

      pushVert(a.x, a.y, a.z, -nx, -nz, halfWidthPx, a.r, a.g, a.b, a.dist);
      pushVert(a.x, a.y, a.z, nx, nz, halfWidthPx, a.r, a.g, a.b, a.dist);
      pushVert(b.x, b.y, b.z, nx, nz, halfWidthPx, b.r, b.g, b.b, b.dist);

      pushVert(a.x, a.y, a.z, -nx, -nz, halfWidthPx, a.r, a.g, a.b, a.dist);
      pushVert(b.x, b.y, b.z, nx, nz, halfWidthPx, b.r, b.g, b.b, b.dist);
      pushVert(b.x, b.y, b.z, -nx, -nz, halfWidthPx, b.r, b.g, b.b, b.dist);
    }

    if (smoothed.isClosed && segNormals.length >= 2) {
      const firstN = segNormals[0];
      const lastN = segNormals[segNormals.length - 1];
      pushRoundJoin(pts[0], lastN.nx, lastN.nz, firstN.nx, firstN.nz);
    } else if (segNormals.length >= 1) {
      const firstPt = pts[0];
      const firstN = segNormals[0];
      pushRoundCap(
        firstPt.x,
        firstPt.y,
        firstPt.z,
        -firstN.ux,
        -firstN.uz,
        firstPt.r,
        firstPt.g,
        firstPt.b,
        firstPt.dist
      );
      const lastPt = pts[pts.length - 1];
      const lastN = segNormals[segNormals.length - 1];
      pushRoundCap(
        lastPt.x,
        lastPt.y,
        lastPt.z,
        lastN.ux,
        lastN.uz,
        lastPt.r,
        lastPt.g,
        lastPt.b,
        lastPt.dist
      );
    }

    const geom = new THREE.BufferGeometry();
    if (positions.length === 0) return geom;
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geom.setAttribute('aExtrude', new THREE.Float32BufferAttribute(extrudes, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geom.setAttribute('aDist', new THREE.Float32BufferAttribute(dists, 1));
    return geom;
  }

  rebuild(map: maplibregl.Map | null, terrainEnabled: boolean, enable3D: boolean): void {
    const prevCasing = this.casingMesh.geometry;
    const prevCore = this.coreMesh.geometry;

    if (!this.activeRoute || !this.origin.hasOrigin || !enable3D) {
      this.needsTerrainRefresh = false;
      this.hasData = false;
      const emptyCasing = new THREE.BufferGeometry();
      const emptyCore = new THREE.BufferGeometry();
      this.occCasingMesh.geometry = emptyCasing;
      this.occCoreMesh.geometry = emptyCore;
      this.casingMesh.geometry = emptyCasing;
      this.casingShadowMesh.geometry = emptyCasing;
      this.coreMesh.geometry = emptyCore;
      this.coreShadowMesh.geometry = emptyCore;
      this.hide();
      prevCasing.dispose();
      prevCore.dispose();
      return;
    }

    const casingGeom = this.buildGeometry(map, terrainEnabled, this.activeRoute, 6.2, 'base');
    const coreGeom = casingGeom
      ? this.buildGeometry(map, terrainEnabled, this.activeRoute, 3.1, 'line')
      : null;
    if (!casingGeom || !coreGeom) {
      casingGeom?.dispose();
      coreGeom?.dispose();
      this.needsTerrainRefresh = true;
      this.hasData = false;
      const emptyCasing = new THREE.BufferGeometry();
      const emptyCore = new THREE.BufferGeometry();
      this.occCasingMesh.geometry = emptyCasing;
      this.occCoreMesh.geometry = emptyCore;
      this.casingMesh.geometry = emptyCasing;
      this.casingShadowMesh.geometry = emptyCasing;
      this.coreMesh.geometry = emptyCore;
      this.coreShadowMesh.geometry = emptyCore;
      this.hide();
      prevCasing.dispose();
      prevCore.dispose();
      return;
    }

    this.needsTerrainRefresh = false;
    const hasData = coreGeom.hasAttribute('position');
    this.hasData = hasData;
    this.occCasingMesh.geometry = casingGeom;
    this.occCoreMesh.geometry = coreGeom;
    this.casingMesh.geometry = casingGeom;
    this.casingShadowMesh.geometry = casingGeom;
    this.coreMesh.geometry = coreGeom;
    this.coreShadowMesh.geometry = coreGeom;
    this.occCasingMesh.visible = hasData;
    this.occCoreMesh.visible = hasData;
    this.casingMesh.visible = hasData;
    this.coreMesh.visible = hasData;
    this.casingShadowMesh.visible = hasData && this.previewShadowsActive;
    this.coreShadowMesh.visible = hasData && this.previewShadowsActive;
    prevCasing.dispose();
    prevCore.dispose();
  }

  dispose(): void {
    this.casingMesh.geometry.dispose();
    this.coreMesh.geometry.dispose();
  }
}
