import type * as maplibregl from 'maplibre-gl';
import * as THREE from 'three';
import type { RouteLoop } from '../../../shared/types';
import { buildSmoothedRoute } from '../routeSmoothing';
import { sampleAbsoluteTerrainY, type FloatingOrigin } from './coordinates';
import type { SunMaterials } from './materials';

/**
 * Always-opaque, terrain-conforming smooth 3D route ribbon:
 *  - Rounded corners via distance-clamped quadratic Bézier fillets (`buildSmoothedRoute`)
 *  - Soft vertex-color transitions across Sun / Park / Shade boundaries
 *  - Always rendered 100% opaque (`depthTest: false`) so buildings never break or fade legibility
 */
export class RouteXrayOverlay {
  readonly casingMesh: THREE.Mesh;
  readonly coreMesh: THREE.Mesh;

  private activeRoute: RouteLoop | null = null;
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

    this.casingMesh = new THREE.Mesh(new THREE.BufferGeometry(), materials.routeXrayCasingMat);
    this.casingMesh.visible = false;
    this.casingMesh.renderOrder = 10;
    this.casingMesh.frustumCulled = false;
    scene.add(this.casingMesh);

    this.coreMesh = new THREE.Mesh(new THREE.BufferGeometry(), materials.routeXrayCoreMat);
    this.coreMesh.visible = false;
    this.coreMesh.renderOrder = 11;
    this.coreMesh.frustumCulled = false;
    scene.add(this.coreMesh);
  }

  setActiveRoute(loop: RouteLoop | null): void {
    this.activeRoute = loop;
  }

  hide(): void {
    this.casingMesh.visible = false;
    this.coreMesh.visible = false;
  }

  private buildGeometry(
    map: maplibregl.Map | null,
    terrainEnabled: boolean,
    loop: RouteLoop,
    halfWidthPx: number,
    includeColors: boolean
  ): THREE.BufferGeometry | null {
    const smoothed = buildSmoothedRoute(loop);
    if (smoothed.points.length < 2) {
      return new THREE.BufferGeometry();
    }

    const positions: number[] = [];
    const extrudes: number[] = [];
    const colors: number[] = [];
    const elevLift = 0.25;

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
      b: number
    ) => {
      positions.push(x, y, z);
      extrudes.push(nx, widthPx, nz);
      if (includeColors) colors.push(r, g, b);
    };

    const pushRoundCap = (
      cx: number,
      cy: number,
      cz: number,
      dirX: number,
      dirZ: number,
      r: number,
      g: number,
      b: number
    ) => {
      const steps = 6;
      const baseAngle = Math.atan2(dirZ, dirX);
      for (let s = 0; s < steps; s++) {
        const a0 = baseAngle - Math.PI * 0.5 + (Math.PI * s) / steps;
        const a1 = baseAngle - Math.PI * 0.5 + (Math.PI * (s + 1)) / steps;
        pushVert(cx, cy, cz, 0, 0, 0, r, g, b);
        pushVert(cx, cy, cz, Math.cos(a0), Math.sin(a0), halfWidthPx, r, g, b);
        pushVert(cx, cy, cz, Math.cos(a1), Math.sin(a1), halfWidthPx, r, g, b);
      }
    };

    const pts: { x: number; y: number; z: number; r: number; g: number; b: number }[] = [];
    for (let i = 0; i < smoothed.points.length; i++) {
      const sp = smoothed.points[i];
      const [x, z] = this.origin.geoToSceneXZ(sp.lat, sp.lon);
      const prev = pts[pts.length - 1];
      if (prev && Math.hypot(x - prev.x, z - prev.z) < 0.08) continue;
      const y = sampleY(sp.lon, sp.lat, x, z);
      if (y === null) return null;
      pts.push({ x, y, z, r: sp.r, g: sp.g, b: sp.b });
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

    const pushBevelJoin = (
      p: { x: number; y: number; z: number; r: number; g: number; b: number },
      prevNx: number,
      prevNz: number,
      nx: number,
      nz: number
    ) => {
      const cross = prevNx * nz - prevNz * nx;
      if (Math.abs(cross) <= 0.02) return;
      const sign = cross > 0 ? 1 : -1;
      const mx = prevNx + nx;
      const mz = prevNz + nz;
      const mLen = Math.hypot(mx, mz) || 1;
      pushVert(p.x, p.y, p.z, 0, 0, 0, p.r, p.g, p.b);
      pushVert(p.x, p.y, p.z, prevNx * sign, prevNz * sign, halfWidthPx, p.r, p.g, p.b);
      pushVert(p.x, p.y, p.z, (mx / mLen) * sign, (mz / mLen) * sign, halfWidthPx, p.r, p.g, p.b);

      pushVert(p.x, p.y, p.z, 0, 0, 0, p.r, p.g, p.b);
      pushVert(p.x, p.y, p.z, (mx / mLen) * sign, (mz / mLen) * sign, halfWidthPx, p.r, p.g, p.b);
      pushVert(p.x, p.y, p.z, nx * sign, nz * sign, halfWidthPx, p.r, p.g, p.b);
    };

    for (let i = 0; i < segNormals.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const { nx, nz } = segNormals[i];

      if (i > 0) {
        const prevN = segNormals[i - 1];
        pushBevelJoin(a, prevN.nx, prevN.nz, nx, nz);
      }

      pushVert(a.x, a.y, a.z, -nx, -nz, halfWidthPx, a.r, a.g, a.b);
      pushVert(a.x, a.y, a.z, nx, nz, halfWidthPx, a.r, a.g, a.b);
      pushVert(b.x, b.y, b.z, nx, nz, halfWidthPx, b.r, b.g, b.b);

      pushVert(a.x, a.y, a.z, -nx, -nz, halfWidthPx, a.r, a.g, a.b);
      pushVert(b.x, b.y, b.z, nx, nz, halfWidthPx, b.r, b.g, b.b);
      pushVert(b.x, b.y, b.z, -nx, -nz, halfWidthPx, b.r, b.g, b.b);
    }

    if (smoothed.isClosed && segNormals.length >= 2) {
      const firstN = segNormals[0];
      const lastN = segNormals[segNormals.length - 1];
      pushBevelJoin(pts[0], lastN.nx, lastN.nz, firstN.nx, firstN.nz);
    } else if (segNormals.length >= 1) {
      const firstPt = pts[0];
      const firstN = segNormals[0];
      pushRoundCap(firstPt.x, firstPt.y, firstPt.z, -firstN.ux, -firstN.uz, firstPt.r, firstPt.g, firstPt.b);
      const lastPt = pts[pts.length - 1];
      const lastN = segNormals[segNormals.length - 1];
      pushRoundCap(lastPt.x, lastPt.y, lastPt.z, lastN.ux, lastN.uz, lastPt.r, lastPt.g, lastPt.b);
    }

    const geom = new THREE.BufferGeometry();
    if (positions.length === 0) return geom;
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('aExtrude', new THREE.Float32BufferAttribute(extrudes, 3));
    if (includeColors) {
      geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    }
    return geom;
  }

  rebuild(map: maplibregl.Map | null, terrainEnabled: boolean, enable3D: boolean): void {
    const prevCasing = this.casingMesh.geometry;
    const prevCore = this.coreMesh.geometry;

    if (!this.activeRoute || !this.origin.hasOrigin || !enable3D) {
      this.needsTerrainRefresh = false;
      this.casingMesh.geometry = new THREE.BufferGeometry();
      this.coreMesh.geometry = new THREE.BufferGeometry();
      this.casingMesh.visible = false;
      this.coreMesh.visible = false;
      prevCasing.dispose();
      prevCore.dispose();
      return;
    }

    const casingGeom = this.buildGeometry(map, terrainEnabled, this.activeRoute, 5.4, false);
    const coreGeom = casingGeom
      ? this.buildGeometry(map, terrainEnabled, this.activeRoute, 3.1, true)
      : null;
    if (!casingGeom || !coreGeom) {
      casingGeom?.dispose();
      coreGeom?.dispose();
      this.needsTerrainRefresh = true;
      this.casingMesh.geometry = new THREE.BufferGeometry();
      this.coreMesh.geometry = new THREE.BufferGeometry();
      this.casingMesh.visible = false;
      this.coreMesh.visible = false;
      prevCasing.dispose();
      prevCore.dispose();
      return;
    }

    this.needsTerrainRefresh = false;
    const hasData = coreGeom.hasAttribute('position');
    this.casingMesh.geometry = casingGeom;
    this.coreMesh.geometry = coreGeom;
    this.casingMesh.visible = hasData;
    this.coreMesh.visible = hasData;
    prevCasing.dispose();
    prevCore.dispose();
  }

  dispose(): void {
    this.casingMesh.geometry.dispose();
    this.coreMesh.geometry.dispose();
  }
}
