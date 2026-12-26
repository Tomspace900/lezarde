import type * as maplibregl from 'maplibre-gl';
import * as THREE from 'three';
import { sampleAbsoluteTerrainY, type FloatingOrigin } from './coordinates';
import type { SharedSunUniforms } from './materials';

export interface WalkerCursorState {
  lat: number;
  lon: number;
  /** Forward compass bearing (0 = North, clockwise), or null if heading is unknown */
  bearingDeg: number | null;
  /** 0 on streets, 1 inside parks/woods */
  green: number;
}

const STREET_RING_COLOR = new THREE.Color(0xffffff);
const PARK_RING_COLOR = new THREE.Color(0x6b9a7c);
const SUN_FILL_COLOR = new THREE.Color(0xfde68a);
const SHADE_FILL_COLOR = new THREE.Color(0xe2e8f0);
const NIGHT_FILL_COLOR = new THREE.Color(0x334155);
const ARROW_DAY_COLOR = new THREE.Color(0x1f1b16);
const ARROW_NIGHT_COLOR = new THREE.Color(0xfaf6ee);

function buildScreenSpaceDiskGeometry(radiusPx: number, segments = 28): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const offsets: number[] = [];

  for (let i = 0; i < segments; i++) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1) / segments) * Math.PI * 2;
    positions.push(0, 0, 0, 0, 0, 0, 0, 0, 0);
    normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
    offsets.push(
      0,
      0,
      Math.cos(a0) * radiusPx,
      Math.sin(a0) * radiusPx,
      Math.cos(a1) * radiusPx,
      Math.sin(a1) * radiusPx
    );
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('aCursorOffset', new THREE.Float32BufferAttribute(offsets, 2));
  return geom;
}

function buildScreenSpaceArrowGeometry(): THREE.BufferGeometry {
  // Symmetrical dart pointing forward (+Y offset -> forward along heading)
  const tip: [number, number] = [0, 8.4];
  const rightWing: [number, number] = [6.4, -6.2];
  const notch: [number, number] = [0, -2.2];
  const leftWing: [number, number] = [-6.4, -6.2];

  const verts = [tip, rightWing, notch, tip, notch, leftWing];
  const positions: number[] = [];
  const normals: number[] = [];
  const offsets: number[] = [];
  for (const [ox, oy] of verts) {
    positions.push(0, 0, 0);
    normals.push(0, 1, 0);
    offsets.push(ox, oy);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('aCursorOffset', new THREE.Float32BufferAttribute(offsets, 2));
  return geom;
}

function injectCursorTransform(
  shader: THREE.WebGLProgramParametersWithUniforms,
  sharedUniforms: SharedSunUniforms,
  uCursorRight: { value: THREE.Vector2 }
): void {
  shader.uniforms.uRouteMetersPerPx = sharedUniforms.uRouteMetersPerPx;
  shader.uniforms.uZoomFade = sharedUniforms.uZoomFade;
  shader.uniforms.uCursorRight = uCursorRight;
  shader.vertexShader = shader.vertexShader
    .replace(
      '#include <common>',
      `#include <common>
attribute vec2 aCursorOffset;
uniform float uRouteMetersPerPx;
uniform vec2 uCursorRight;`
    )
    .replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
vec2 rightXZ = vec2(uCursorRight.x, uCursorRight.y);
vec2 fwdXZ = vec2(uCursorRight.y, -uCursorRight.x);
transformed.xz += (rightXZ * aCursorOffset.x + fwdXZ * aCursorOffset.y) * uRouteMetersPerPx;`
    );
}

/**
 * Terrain-aligned, screen-space 3D walker cursor shared by Live GPS walk and Play 3D.
 * Rendered inside the WebGL scene so it physically receives live building/tree GPU shadows
 * and reflects park green outlines.
 */
export class WalkerCursor3D {
  private readonly group = new THREE.Group();
  private readonly outerGeom: THREE.BufferGeometry;
  private readonly innerGeom: THREE.BufferGeometry;
  private readonly arrowGeom: THREE.BufferGeometry;

  private readonly ringMat: THREE.MeshBasicMaterial;
  private readonly ringShadowMat: THREE.ShadowMaterial;
  private readonly fillMat: THREE.MeshBasicMaterial;
  private readonly fillShadowMat: THREE.ShadowMaterial;
  private readonly arrowMat: THREE.MeshBasicMaterial;

  private readonly ringMesh: THREE.Mesh;
  private readonly ringShadowMesh: THREE.Mesh;
  private readonly fillMesh: THREE.Mesh;
  private readonly fillShadowMesh: THREE.Mesh;
  private readonly arrowMesh: THREE.Mesh;

  private readonly uCursorRight = { value: new THREE.Vector2(1, 0) };
  private readonly uParkMix = { value: 0 };
  private readonly uSunLit = { value: 1 };

  private readonly origin: FloatingOrigin;
  private readonly samplePoolElev: (x: number, z: number) => number | null;
  private lastState: WalkerCursorState | null = null;

  constructor(
    scene: THREE.Scene,
    sharedUniforms: SharedSunUniforms,
    origin: FloatingOrigin,
    samplePoolElev: (x: number, z: number) => number | null
  ) {
    this.origin = origin;
    this.samplePoolElev = samplePoolElev;

    this.outerGeom = buildScreenSpaceDiskGeometry(16);
    this.innerGeom = buildScreenSpaceDiskGeometry(11.6);
    this.arrowGeom = buildScreenSpaceArrowGeometry();

    this.ringMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.98,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.ringMat.onBeforeCompile = (shader) => {
      injectCursorTransform(shader, sharedUniforms, this.uCursorRight);
      shader.uniforms.uParkMix = this.uParkMix;
      shader.uniforms.uNightMix = sharedUniforms.uNightMix;
      shader.uniforms.uStreetColor = { value: STREET_RING_COLOR };
      shader.uniforms.uParkColor = { value: PARK_RING_COLOR };
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform float uZoomFade;\nuniform float uParkMix;\nuniform float uNightMix;\nuniform vec3 uStreetColor;\nuniform vec3 uParkColor;'
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
vec3 ringCol = mix(uStreetColor, uParkColor, uParkMix);
diffuseColor.rgb = mix(ringCol, ringCol * 0.65, uNightMix);`
        )
        .replace(
          '#include <fog_fragment>',
          'gl_FragColor.a *= smoothstep(0.0, 0.1, uZoomFade);\n#include <fog_fragment>'
        );
    };
    this.ringMat.customProgramCacheKey = () => 'walker-cursor-ring';

    this.ringShadowMat = new THREE.ShadowMaterial({
      color: 0x1a2842,
      opacity: 0.32,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.ringShadowMat.onBeforeCompile = (shader) => {
      injectCursorTransform(shader, sharedUniforms, this.uCursorRight);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uZoomFade;')
        .replace(
          '#include <fog_fragment>',
          'gl_FragColor.a *= smoothstep(0.0, 0.1, uZoomFade);\n#include <fog_fragment>'
        );
    };
    this.ringShadowMat.customProgramCacheKey = () => 'walker-cursor-ring-shadow';

    this.fillMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.fillMat.onBeforeCompile = (shader) => {
      injectCursorTransform(shader, sharedUniforms, this.uCursorRight);
      shader.uniforms.uSunLit = this.uSunLit;
      shader.uniforms.uNightMix = sharedUniforms.uNightMix;
      shader.uniforms.uSunColor = { value: SUN_FILL_COLOR };
      shader.uniforms.uShadeColor = { value: SHADE_FILL_COLOR };
      shader.uniforms.uNightColor = { value: NIGHT_FILL_COLOR };
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform float uZoomFade;\nuniform float uSunLit;\nuniform float uNightMix;\nuniform vec3 uSunColor;\nuniform vec3 uShadeColor;\nuniform vec3 uNightColor;'
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
vec3 fillCol = mix(uShadeColor, uSunColor, uSunLit);
diffuseColor.rgb = mix(fillCol, uNightColor, uNightMix);`
        )
        .replace(
          '#include <fog_fragment>',
          'gl_FragColor.a *= smoothstep(0.0, 0.1, uZoomFade);\n#include <fog_fragment>'
        );
    };
    this.fillMat.customProgramCacheKey = () => 'walker-cursor-fill';

    this.fillShadowMat = new THREE.ShadowMaterial({
      color: 0x4a5d73,
      opacity: 0.86,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.fillShadowMat.onBeforeCompile = (shader) => {
      injectCursorTransform(shader, sharedUniforms, this.uCursorRight);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uZoomFade;')
        .replace(
          '#include <fog_fragment>',
          'gl_FragColor.a *= smoothstep(0.0, 0.1, uZoomFade);\n#include <fog_fragment>'
        );
    };
    this.fillShadowMat.customProgramCacheKey = () => 'walker-cursor-fill-shadow';

    this.arrowMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.arrowMat.onBeforeCompile = (shader) => {
      injectCursorTransform(shader, sharedUniforms, this.uCursorRight);
      shader.uniforms.uNightMix = sharedUniforms.uNightMix;
      shader.uniforms.uDayColor = { value: ARROW_DAY_COLOR };
      shader.uniforms.uNightColor = { value: ARROW_NIGHT_COLOR };
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform float uZoomFade;\nuniform float uNightMix;\nuniform vec3 uDayColor;\nuniform vec3 uNightColor;'
        )
        .replace(
          '#include <color_fragment>',
          '#include <color_fragment>\ndiffuseColor.rgb = mix(uDayColor, uNightColor, uNightMix);'
        )
        .replace(
          '#include <fog_fragment>',
          'gl_FragColor.a *= smoothstep(0.0, 0.1, uZoomFade);\n#include <fog_fragment>'
        );
    };
    this.arrowMat.customProgramCacheKey = () => 'walker-cursor-arrow';

    this.ringMesh = new THREE.Mesh(this.outerGeom, this.ringMat);
    this.ringMesh.renderOrder = 14;
    this.ringMesh.frustumCulled = false;

    this.ringShadowMesh = new THREE.Mesh(this.outerGeom, this.ringShadowMat);
    this.ringShadowMesh.receiveShadow = true;
    this.ringShadowMesh.castShadow = false;
    this.ringShadowMesh.renderOrder = 15;
    this.ringShadowMesh.frustumCulled = false;

    this.fillMesh = new THREE.Mesh(this.innerGeom, this.fillMat);
    this.fillMesh.renderOrder = 16;
    this.fillMesh.frustumCulled = false;

    this.fillShadowMesh = new THREE.Mesh(this.innerGeom, this.fillShadowMat);
    this.fillShadowMesh.receiveShadow = true;
    this.fillShadowMesh.castShadow = false;
    this.fillShadowMesh.renderOrder = 17;
    this.fillShadowMesh.frustumCulled = false;

    this.arrowMesh = new THREE.Mesh(this.arrowGeom, this.arrowMat);
    this.arrowMesh.renderOrder = 18;
    this.arrowMesh.frustumCulled = false;

    this.group.add(
      this.ringMesh,
      this.ringShadowMesh,
      this.fillMesh,
      this.fillShadowMesh,
      this.arrowMesh
    );
    this.group.visible = false;
    this.group.frustumCulled = false;
    scene.add(this.group);
  }

  getState(): WalkerCursorState | null {
    return this.lastState;
  }

  update(
    map: maplibregl.Map | null,
    terrainEnabled: boolean,
    cursor: WalkerCursorState | null,
    shadowsActive: boolean,
    sunActive: boolean,
    shadowScale: number
  ): void {
    this.lastState = cursor;
    if (!cursor || !this.origin.hasOrigin) {
      this.group.visible = false;
      return;
    }

    const [cx, cz] = this.origin.geoToSceneXZ(cursor.lat, cursor.lon);
    const baseY =
      sampleAbsoluteTerrainY(
        map,
        terrainEnabled,
        cursor.lon,
        cursor.lat,
        cx,
        cz,
        this.samplePoolElev
      ) ?? 0;
    this.group.position.set(cx, baseY + 0.45, cz);

    if (cursor.bearingDeg !== null && Number.isFinite(cursor.bearingDeg)) {
      const rad = (cursor.bearingDeg * Math.PI) / 180;
      this.uCursorRight.value.set(Math.cos(rad), Math.sin(rad));
      this.arrowMesh.visible = true;
    } else {
      this.arrowMesh.visible = false;
    }

    this.uParkMix.value = Math.max(0, Math.min(1, cursor.green));
    this.uSunLit.value = sunActive ? 1 : 0;

    const s = Math.max(0, Math.min(1, shadowScale));
    this.ringShadowMat.opacity = 0.32 * s;
    this.fillShadowMat.opacity = 0.86 * Math.min(1, s * 1.4);
    this.ringShadowMesh.visible = shadowsActive;
    this.fillShadowMesh.visible = shadowsActive;
    this.group.visible = true;
  }

  dispose(): void {
    this.outerGeom.dispose();
    this.innerGeom.dispose();
    this.arrowGeom.dispose();
    this.ringMat.dispose();
    this.ringShadowMat.dispose();
    this.fillMat.dispose();
    this.fillShadowMat.dispose();
    this.arrowMat.dispose();
  }
}
