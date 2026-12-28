import * as THREE from 'three';
import type { SharedSunUniforms } from './materials';

/** Render layer reserved for the building volumes seen from above */
export const SKY_OCCLUDER_LAYER = 2;

const MAX_HEIGHT_M = 127.5;
const EYE_M = 1.2;
const DIRECTIONS = 12;
const STEPS = 9;
const NEAREST_M = 2.5;
const STEP_GROWTH = 1.5;
const MIN_HALF_SPAN_M = 700;
const MAX_HALF_SPAN_M = 1300;
/** Tiles stream in bursts: one bake per burst is enough */
const REBAKE_DELAY_MS = 450;

/**
 * Bakes the share of sky seen from the ground (1 = open square, 0.2 = narrow street) around the
 * camera focus. Direct sun shadows cannot show it: a canyon street stays darker than a plaza at any
 * hour, even under clouds.
 *
 * Buildings only. Trees are left out on purpose: seen as walls, they would blacken every avenue.
 * Independent from the sun, so scrubbing time never triggers a bake.
 */
export class SkyViewMap {
  private readonly camera = new THREE.Camera();
  private readonly quadScene = new THREE.Scene();
  private readonly quad = new THREE.PlaneGeometry(2, 2);
  private readonly heightMaterial: THREE.ShaderMaterial;
  private readonly skyMaterial: THREE.ShaderMaterial;
  private readonly uniforms: SharedSunUniforms;
  private heightTarget: THREE.WebGLRenderTarget | null = null;
  private skyTarget: THREE.WebGLRenderTarget | null = null;
  private size = 0;
  private dirtySince: number | null = null;
  private bakedX = Infinity;
  private bakedZ = Infinity;
  private bakedHalfSpan = 0;

  constructor(uniforms: SharedSunUniforms) {
    this.uniforms = uniforms;
    this.camera.layers.set(SKY_OCCLUDER_LAYER);

    const frame = { uCenter: { value: new THREE.Vector2() }, uHalfSpan: { value: 1 } };
    this.heightMaterial = new THREE.ShaderMaterial({
      uniforms: frame,
      side: THREE.DoubleSide,
      vertexShader: `
uniform vec2 uCenter;
uniform float uHalfSpan;
varying float vHeight;
void main() {
  vec2 ground = (modelMatrix * vec4(position.x, 0.0, position.z, 1.0)).xz;
  vHeight = clamp(position.y / ${MAX_HEIGHT_M.toFixed(1)}, 0.0, 1.0);
  gl_Position = vec4((ground - uCenter) / uHalfSpan, 1.0 - 2.0 * vHeight, 1.0);
}`,
      fragmentShader: `
varying float vHeight;
void main() { gl_FragColor = vec4(vHeight, 0.0, 0.0, 1.0); }`,
    });

    this.skyMaterial = new THREE.ShaderMaterial({
      uniforms: { uHeight: { value: null }, uHalfSpan: frame.uHalfSpan },
      depthTest: false,
      depthWrite: false,
      vertexShader: `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: `
uniform sampler2D uHeight;
uniform float uHalfSpan;
varying vec2 vUv;
void main() {
  float open = 0.0;
  for (int k = 0; k < ${DIRECTIONS}; k++) {
    float a = (float(k) + 0.5) * ${((2 * Math.PI) / DIRECTIONS).toFixed(6)};
    vec2 dir = vec2(cos(a), sin(a)) / (2.0 * uHalfSpan);
    float horizon = 0.0;
    float dist = ${NEAREST_M.toFixed(1)};
    for (int s = 0; s < ${STEPS}; s++) {
      float h = texture2D(uHeight, vUv + dir * dist).r * ${MAX_HEIGHT_M.toFixed(1)};
      horizon = max(horizon, (h - ${EYE_M.toFixed(1)}) / dist);
      dist *= ${STEP_GROWTH.toFixed(2)};
    }
    // cos² of the horizon angle: light a flat ground gets from a uniform sky in that direction
    open += 1.0 / (1.0 + horizon * horizon);
  }
  gl_FragColor = vec4(vec3(open / ${DIRECTIONS.toFixed(1)}), 1.0);
}`,
    });

    const mesh = new THREE.Mesh(this.quad, this.skyMaterial);
    mesh.frustumCulled = false;
    mesh.layers.set(SKY_OCCLUDER_LAYER);
    this.quadScene.add(mesh);
  }

  get isReady(): boolean {
    return this.bakedHalfSpan > 0;
  }

  setSize(size: number): void {
    if (size === this.size) return;
    this.releaseTargets();
    this.size = size;
    if (size > 0) this.markDirty();
  }

  markDirty(): void {
    this.dirtySince ??= performance.now();
  }

  /** Forgets the baked map: scene coordinates moved, or the GL context was lost */
  invalidate(): void {
    this.bakedHalfSpan = 0;
    this.uniforms.uSkyReady.value = 0;
    this.markDirty();
  }

  releaseTargets(): void {
    this.heightTarget?.dispose();
    this.skyTarget?.dispose();
    this.heightTarget = null;
    this.skyTarget = null;
    this.uniforms.uSkyMap.value = null;
    this.invalidate();
  }

  dispose(): void {
    this.releaseTargets();
    this.quad.dispose();
    this.heightMaterial.dispose();
    this.skyMaterial.dispose();
  }

  /** True when the current focus is no longer well covered by the last bake */
  private hasDrifted(focusX: number, focusZ: number, halfSpan: number): boolean {
    return (
      Math.hypot(focusX - this.bakedX, focusZ - this.bakedZ) > this.bakedHalfSpan * 0.25 ||
      halfSpan > this.bakedHalfSpan * 1.3 ||
      halfSpan < this.bakedHalfSpan * 0.6
    );
  }

  /**
   * Bakes when needed, at most once per call. Returns the delay before another call is useful,
   * or `null`. The caller restores the framebuffer and viewport of MapLibre.
   */
  update(
    renderer: THREE.WebGLRenderer,
    gl: WebGLRenderingContext,
    scene: THREE.Scene,
    focusX: number,
    focusZ: number,
    wantedHalfSpan: number,
    withAllBuildings: (render: () => void) => void
  ): number | null {
    if (this.size === 0) return null;
    const halfSpan = Math.min(MAX_HALF_SPAN_M, Math.max(MIN_HALF_SPAN_M, wantedHalfSpan));
    if (this.dirtySince === null) {
      if (!this.hasDrifted(focusX, focusZ, halfSpan)) return null;
      this.markDirty();
    }
    const waitMs = REBAKE_DELAY_MS - (performance.now() - (this.dirtySince ?? 0));
    if (waitMs > 0) return waitMs;

    const options = { depthBuffer: false, stencilBuffer: false, generateMipmaps: false };
    this.heightTarget ??= new THREE.WebGLRenderTarget(this.size, this.size, {
      ...options,
      depthBuffer: true,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    });
    this.skyTarget ??= new THREE.WebGLRenderTarget(this.size, this.size, {
      ...options,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });

    // Snap to texels so the baked pattern does not crawl from one bake to the next
    const texel = (2 * halfSpan) / this.size;
    const centerX = Math.round(focusX / texel) * texel;
    const centerZ = Math.round(focusZ / texel) * texel;
    this.heightMaterial.uniforms.uCenter.value.set(centerX, centerZ);
    this.heightMaterial.uniforms.uHalfSpan.value = halfSpan;
    this.skyMaterial.uniforms.uHeight.value = this.heightTarget.texture;

    const toneMapping = renderer.toneMapping;
    renderer.toneMapping = THREE.NoToneMapping;
    const shadowUpdate = renderer.shadowMap.needsUpdate;
    renderer.shadowMap.needsUpdate = false;
    gl.depthRange(0, 1);
    gl.depthMask(true);
    gl.clearDepth(1);
    renderer.setClearColor(0x000000, 1);
    scene.overrideMaterial = this.heightMaterial;
    try {
      renderer.setRenderTarget(this.heightTarget);
      renderer.clear();
      withAllBuildings(() => renderer.render(scene, this.camera));
      scene.overrideMaterial = null;
      renderer.setRenderTarget(this.skyTarget);
      renderer.render(this.quadScene, this.camera);
    } finally {
      scene.overrideMaterial = null;
      renderer.setRenderTarget(null);
      renderer.toneMapping = toneMapping;
      renderer.shadowMap.needsUpdate = shadowUpdate;
    }

    this.dirtySince = null;
    this.bakedX = centerX;
    this.bakedZ = centerZ;
    this.bakedHalfSpan = halfSpan;
    this.uniforms.uSkyMap.value = this.skyTarget.texture;
    this.uniforms.uSkyFrame.value.set(centerX, centerZ, halfSpan);
    this.uniforms.uSkyReady.value = 1;
    return null;
  }
}

/** `skyOpenness(xz)`: 1 under open sky or outside the baked area */
export const SKY_VIEW_GLSL = `
uniform sampler2D uSkyMap;
uniform vec3 uSkyFrame;
uniform float uSkyReady;
float skyOpenness(vec2 worldXZ) {
  if (uSkyReady < 0.5) return 1.0;
  vec2 p = (worldXZ - uSkyFrame.xy) / uSkyFrame.z;
  float border = max(abs(p.x), abs(p.y));
  float open = texture2D(uSkyMap, p * 0.5 + 0.5).r;
  return mix(open, 1.0, smoothstep(0.82, 0.98, border));
}`;

export function bindSkyView(
  target: Record<string, THREE.IUniform>,
  uniforms: SharedSunUniforms
): void {
  target.uSkyMap = uniforms.uSkyMap;
  target.uSkyFrame = uniforms.uSkyFrame;
  target.uSkyReady = uniforms.uSkyReady;
}
