import * as THREE from 'three';
import type { SkyCondition, SunPosition } from '../../../shared/types';
import { clamp01, computeSunDirectionVector, smoothstep } from './coordinates';

export interface SunEnvironmentParams {
  sun: SunPosition;
  skyCondition: SkyCondition;
  sunshineFactor: number;
  /** Foliage of deciduous trees: 0 = bare, 1 = full leaf */
  leafAmount: number;
  /** Leaves are turning (autumn) rather than budding (spring) */
  isAutumn: boolean;
}

// Physical sun / sky / atmosphere color anchors
const MIDDAY_SUN_COLOR = new THREE.Color(0xfff5dc);
const GOLDEN_SUN_COLOR = new THREE.Color(0xffac4d);

export const DAY_SKY_COLOR = new THREE.Color(0xe9f3ff);
export const DAY_GROUND_COLOR = new THREE.Color(0xd5c4ab);
const GOLDEN_SKY_COLOR = new THREE.Color(0xfde4bf);
const GOLDEN_GROUND_COLOR = new THREE.Color(0xb3987c);
const CLOUDY_SKY_COLOR = new THREE.Color(0xd6e4f0);
const CLOUDY_GROUND_COLOR = new THREE.Color(0xc0b4a4);
const OVERCAST_SKY_COLOR = new THREE.Color(0xcbd5e1);
const OVERCAST_GROUND_COLOR = new THREE.Color(0x94a3b8);
const RAIN_SKY_COLOR = new THREE.Color(0x94a3b8);
const RAIN_GROUND_COLOR = new THREE.Color(0x64748b);
const NIGHT_SKY_COLOR = new THREE.Color(0x7089b0);
const NIGHT_GROUND_COLOR = new THREE.Color(0x32435c);

const SKY_SHADOW_TINT_DAY = new THREE.Color(0x6f9ad1);
const SKY_SHADOW_TINT_GOLDEN = new THREE.Color(0x7c93c4);

const MIDDAY_SHADOW_COLOR = new THREE.Color(0x243857);
const GOLDEN_SHADOW_COLOR = new THREE.Color(0x2a4066);
export const SUNNY_SHADOW_OPACITY = 0.30;

const VEIL_NIGHT_COLOR = new THREE.Color(0x0f172a);
const VEIL_OVERCAST_COLOR = new THREE.Color(0x334155);
const VEIL_RAIN_COLOR = new THREE.Color(0x1e293b);

const BAYER_GLSL = `
float lezardeBayer4(vec2 p) {
  vec2 c = mod(floor(p), 4.0);
  int idx = int(c.x) + int(c.y) * 4;
  if (idx == 0) return 0.0625;
  if (idx == 1) return 0.5625;
  if (idx == 2) return 0.1875;
  if (idx == 3) return 0.6875;
  if (idx == 4) return 0.8125;
  if (idx == 5) return 0.3125;
  if (idx == 6) return 0.9375;
  if (idx == 7) return 0.4375;
  if (idx == 8) return 0.25;
  if (idx == 9) return 0.75;
  if (idx == 10) return 0.125;
  if (idx == 11) return 0.625;
  if (idx == 12) return 1.0;
  if (idx == 13) return 0.5;
  if (idx == 14) return 0.875;
  return 0.375;
}`;

export interface SharedSunUniforms {
  uFadeCenter: { value: THREE.Vector2 };
  uFadeStart: { value: number };
  uFadeEnd: { value: number };
  uEdgeFadeStart: { value: number };
  uEdgeFadeEnd: { value: number };
  uShadowCenter: { value: THREE.Vector2 };
  uShadowFadeStart: { value: number };
  uShadowFadeEnd: { value: number };
  uHorizonColor: { value: THREE.Color };
  uSunDir: { value: THREE.Vector3 };
  uSunActive: { value: number };
  uGoldenMix: { value: number };
  uNightMix: { value: number };
  uSkyShadowTint: { value: THREE.Color };
  uZoom: { value: number };
  uZoomClose: { value: number };
  uZoomFade: { value: number };
  uRouteMetersPerPx: { value: number };
  uCameraWorldPos: { value: THREE.Vector3 };
  uTerrainMix: { value: number };
  uMicroCraft: { value: number };
  uPreviewLiveSun: { value: number };
  uLeaf: { value: number };
  uAutumn: { value: number };
  uContactAoOpacity: { value: number };
}

export function createSharedSunUniforms(): SharedSunUniforms {
  return {
    uFadeCenter: { value: new THREE.Vector2(0, 0) },
    uFadeStart: { value: 1850 },
    uFadeEnd: { value: 2550 },
    uEdgeFadeStart: { value: 1100 },
    uEdgeFadeEnd: { value: 1750 },
    uShadowCenter: { value: new THREE.Vector2(0, 0) },
    uShadowFadeStart: { value: 1100 },
    uShadowFadeEnd: { value: 1650 },
    uHorizonColor: { value: new THREE.Color(0xf4efe4) },
    uSunDir: { value: new THREE.Vector3(0, 0.5, 0.866) },
    uSunActive: { value: 1.0 },
    uGoldenMix: { value: 0.0 },
    uNightMix: { value: 0.0 },
    uSkyShadowTint: { value: SKY_SHADOW_TINT_DAY.clone() },
    uZoom: { value: 15.6 },
    uZoomClose: { value: 1.0 },
    uZoomFade: { value: 1.0 },
    uRouteMetersPerPx: { value: 1.0 },
    uCameraWorldPos: { value: new THREE.Vector3(0, 350, 350) },
    uTerrainMix: { value: 1.0 },
    uMicroCraft: { value: 1.0 },
    uPreviewLiveSun: { value: 0.0 },
    uLeaf: { value: 1.0 },
    uAutumn: { value: 0.0 },
    uContactAoOpacity: { value: 0.10 },
  };
}

export interface SunMaterials {
  veilMaterial: THREE.MeshBasicMaterial;
  shadowPlaneMaterial: THREE.ShadowMaterial;
  buildingsMaterialSolid: THREE.MeshLambertMaterial;
  buildingsMaterialFade: THREE.MeshLambertMaterial;
  buildingDepthMaterial: THREE.MeshDepthMaterial;
  canopyMaterial: THREE.MeshLambertMaterial;
  /** Same shader for conifers, which ignore the season */
  evergreenMaterial: THREE.MeshLambertMaterial;
  treeShadowDepthMaterial: THREE.MeshDepthMaterial;
  edgesMaterial: THREE.LineBasicMaterial;
  contactAoMaterial: THREE.ShaderMaterial;
  routeXrayCasingMat: THREE.MeshBasicMaterial;
  routeXrayCoreMat: THREE.MeshBasicMaterial;
  routeOccCasingMat: THREE.MeshBasicMaterial;
  routeOccCoreMat: THREE.MeshBasicMaterial;
  routeCasingShadowMat: THREE.ShadowMaterial;
  routeCoreShadowMat: THREE.ShadowMaterial;
  dispose: () => void;
}

function createBuildingsMaterial(
  sharedUniforms: SharedSunUniforms,
  withHorizonFade: boolean
): THREE.MeshLambertMaterial {
  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uFadeCenter = sharedUniforms.uFadeCenter;
    shader.uniforms.uFadeStart = sharedUniforms.uFadeStart;
    shader.uniforms.uFadeEnd = sharedUniforms.uFadeEnd;
    shader.uniforms.uEdgeFadeEnd = sharedUniforms.uEdgeFadeEnd;
    shader.uniforms.uHorizonColor = sharedUniforms.uHorizonColor;
    shader.uniforms.uSunDir = sharedUniforms.uSunDir;
    shader.uniforms.uSunActive = sharedUniforms.uSunActive;
    shader.uniforms.uGoldenMix = sharedUniforms.uGoldenMix;
    shader.uniforms.uNightMix = sharedUniforms.uNightMix;
    shader.uniforms.uSkyShadowTint = sharedUniforms.uSkyShadowTint;
    shader.uniforms.uZoomClose = sharedUniforms.uZoomClose;
    shader.uniforms.uZoomFade = sharedUniforms.uZoomFade;
    shader.uniforms.uTerrainMix = sharedUniforms.uTerrainMix;
    shader.uniforms.uMicroCraft = sharedUniforms.uMicroCraft;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aTerrainY;
attribute float aRelHeight;
attribute float aBldgMeta;
uniform float uTerrainMix;
varying vec2 vBldgWorldXZ;
varying float vRelHeight;
varying float vBldgSeed;
varying vec3 vWorldNormal;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
transformed.y += aTerrainY * uTerrainMix;
vec4 bwPos = modelMatrix * vec4(transformed, 1.0);
vBldgWorldXZ = bwPos.xz;
vRelHeight = aRelHeight * 127.5;
vBldgSeed = aBldgMeta;
vWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec2 uFadeCenter;
uniform float uFadeStart;
uniform float uFadeEnd;
uniform float uEdgeFadeEnd;
uniform vec3 uHorizonColor;
uniform vec3 uSunDir;
uniform float uSunActive;
uniform float uGoldenMix;
uniform float uNightMix;
uniform vec3 uSkyShadowTint;
uniform float uZoomClose;
uniform float uZoomFade;
uniform float uMicroCraft;
varying vec2 vBldgWorldXZ;
varying float vRelHeight;
varying float vBldgSeed;
varying vec3 vWorldNormal;
${withHorizonFade ? BAYER_GLSL : ''}
float lezardeWinHash(vec3 p) {
  float h = dot(p, vec3(127.1, 311.7, 74.7));
  return fract(sin(h) * 43758.5453123);
}`
      )
      .replace(
        '#include <tonemapping_fragment>',
        `vec3 wN = normalize(vWorldNormal);
float wallMask = 1.0 - smoothstep(0.28, 0.58, abs(wN.y));
float bDist = length(vBldgWorldXZ - uFadeCenter);

// 1. Analytical contact ambient occlusion at the base of façades (terrain-aligned)
float contactAO = mix(0.75, 1.0, smoothstep(0.0, 3.5, vRelHeight));
gl_FragColor.rgb *= mix(1.0, contactAO, wallMask);

// 2. Sky-blue shadow bounce tint, sunlit sidewalk warm bounce & golden-hour rim lift
float ndl = dot(wN, uSunDir);
float shadeSide = smoothstep(0.18, -0.32, ndl) * uSunActive;
gl_FragColor.rgb = mix(
  gl_FragColor.rgb,
  gl_FragColor.rgb * vec3(0.87, 0.93, 1.05) + uSkyShadowTint * 0.032,
  shadeSide * 0.52
);
if (uMicroCraft > 0.5) {
  float sidewalkBounce = smoothstep(0.12, 0.55, ndl) * (1.0 - smoothstep(0.0, 4.5, vRelHeight)) * wallMask * uSunActive;
  gl_FragColor.rgb += vec3(1.0, 0.82, 0.56) * (0.028 * sidewalkBounce);
}
float goldenRim = smoothstep(-0.08, 0.65, ndl) * uGoldenMix * uSunActive * smoothstep(0.8, 7.5, vRelHeight);
gl_FragColor.rgb += vec3(0.98, 0.58, 0.22) * (0.11 * goldenRim);

// 3. Architectural micro-craft: 4-profile typology (windowless, houses, classic urban, modern)
float detailFade = 1.0 - smoothstep(uEdgeFadeEnd * 0.52, uEdgeFadeEnd * 0.98, bDist);
if (uMicroCraft > 0.5 && wallMask > 0.2 && detailFade > 0.01) {
  float hasWindows = step(-0.78, vBldgSeed);
  bool isHouse = vBldgSeed >= -0.78 && vBldgSeed < -0.26;
  bool isModern = vBldgSeed >= 0.38;

  float floorH = isHouse ? 2.85 : (isModern ? 3.35 : 3.2);
  float colW = isHouse ? 3.8 : (isModern ? 2.95 : 2.55);
  float uMin = isHouse ? 0.34 : (isModern ? 0.20 : 0.31);
  float uMax = isHouse ? 0.66 : (isModern ? 0.80 : 0.69);
  float vMin = isHouse ? 0.24 : (isModern ? 0.26 : 0.18);
  float vMax = isHouse ? 0.74 : (isModern ? 0.74 : 0.82);
  float plinthH = isHouse ? 0.0 : (isModern ? 3.6 : 3.55);
  float corniceStrength = isHouse ? 0.0 : (isModern ? 0.032 : 0.045);
  float winMinY = isHouse ? 1.6 : (isModern ? 3.6 : 3.55);
  float bayScale = isHouse ? 0.82 : 1.0;

  // Ground-floor stone plinth + crisp 12cm horizontal stringcourse shadow (urban & modern only)
  if (hasWindows > 0.5 && plinthH > 0.1) {
    float plinthTone = mix(0.975, 1.0, smoothstep(plinthH - 0.13, plinthH + 0.03, vRelHeight));
    float stringcourse = 1.0 - smoothstep(0.0, 0.14, abs(vRelHeight - plinthH));
    gl_FragColor.rgb *= mix(1.0, plinthTone, wallMask * detailFade * uZoomClose);
    gl_FragColor.rgb *= 1.0 - 0.055 * stringcourse * wallMask * detailFade * uZoomClose;
  }

  // Distance along the façade itself, whatever its orientation (evaluated before branch for clean derivatives)
  float horiz = dot(vBldgWorldXZ, normalize(vec2(-wN.z, wN.x)));
  float winSharpness = 1.0 - smoothstep(0.32, 1.05, max(fwidth(horiz), fwidth(vRelHeight)));

  if (hasWindows > 0.5 && vRelHeight > winMinY) {
    float floorIdx = floor(vRelHeight / floorH);
    float floorFrac = fract(vRelHeight / floorH);
    if (corniceStrength > 0.001) {
      float cornice = 1.0 - smoothstep(0.0, 0.085, floorFrac) * (1.0 - smoothstep(0.92, 1.0, floorFrac));
      gl_FragColor.rgb *= 1.0 - corniceStrength * cornice * wallMask * detailFade * (1.0 - uNightMix * 0.5);
    }

    float colIdx = floor(horiz / colW);
    float colFrac = fract(horiz / colW);
    float paneU = smoothstep(uMin, uMin + 0.07, colFrac) * (1.0 - smoothstep(uMax - 0.07, uMax, colFrac));
    float paneV = smoothstep(vMin, vMin + 0.07, floorFrac) * (1.0 - smoothstep(vMax - 0.07, vMax, floorFrac));
    float winMask = paneU * paneV * wallMask * detailFade * hasWindows;

    // Warm recessed architectural facade windows in daytime (derivative anti-aliased)
    float lintel = smoothstep(vMax - 0.08, vMax, floorFrac) * (1.0 - smoothstep(vMax, vMax + 0.05, floorFrac)) * paneU * wallMask * detailFade * hasWindows;
    float bayAmount = winMask * (1.0 - uNightMix) * mix(0.10, 0.52, winSharpness) * bayScale;
    vec3 recessTone = gl_FragColor.rgb * vec3(0.46, 0.49, 0.54);
    gl_FragColor.rgb = mix(gl_FragColor.rgb, recessTone, bayAmount);
    gl_FragColor.rgb *= 1.0 - 0.12 * lintel * winSharpness * (1.0 - uNightMix);

    if (uNightMix > 0.04 && winMask > 0.01) {
      float rnd = lezardeWinHash(vec3(colIdx, floorIdx, floor(fract(vBldgSeed * 19.7 + 1.3) * 53.0)));
      float lit = step(0.68, rnd);
      float warmth = fract(rnd * 17.3);
      vec3 winGlow = mix(vec3(1.0, 0.65, 0.26), vec3(1.0, 0.86, 0.54), warmth);
      gl_FragColor.rgb += winGlow * (lit * winMask * uNightMix * 1.15);
    }
  }
}

// 4. Pitched roof tile / slate / standing-seam micro-courses (smoothly faded to zero before Nyquist)
if (uMicroCraft > 0.5) {
  float pitchedMask = smoothstep(0.15, 0.28, wN.y) * (1.0 - smoothstep(0.86, 0.96, wN.y));
  float roofDetail = pitchedMask * detailFade * uZoomClose;
  if (roofDetail > 0.01) {
    vec2 downSlope = wN.xz / max(length(wN.xz), 0.001);
    vec2 acrossSlope = vec2(-downSlope.y, downSlope.x);
    float courseWave = sin(dot(vBldgWorldXZ, downSlope) * 4.2);
    float seamWave = sin(dot(vBldgWorldXZ, acrossSlope) * 2.4);
    gl_FragColor.rgb *= 1.0 + (courseWave * 0.65 + seamWave * 0.35) * 0.022 * roofDetail;
  }
}
#include <tonemapping_fragment>`
      );

    if (withHorizonFade) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <dithering_fragment>',
        `float bFade = max(smoothstep(uFadeStart, uFadeEnd, bDist), 1.0 - uZoomFade);
if (bFade > 0.001) {
  gl_FragColor.rgb = mix(gl_FragColor.rgb, uHorizonColor, bFade * 0.72);
  float ditherBand = smoothstep(0.24, 1.0, bFade);
  if (ditherBand > 0.01 && ditherBand >= lezardeBayer4(gl_FragCoord.xy)) discard;
}
#include <dithering_fragment>`
      );
    }
  };
  return mat;
}

const ROUTE_BASE_NIGHT_COLOR = new THREE.Color(0x1b2940);
const ROUTE_LINE_NIGHT_COLOR = new THREE.Color(0x9db2cc);
const ROUTE_LINE_SUN_LINEAR = new THREE.Vector3(0.807, 0.2874, 0.0103); // sRGB #E8921A

function createRouteShadowMaterial(
  sharedUniforms: SharedSunUniforms,
  isCasing: boolean
): THREE.ShadowMaterial {
  const mat = new THREE.ShadowMaterial({
    color: isCasing ? 0x1a2842 : 0x4a5d73,
    opacity: isCasing ? 0.3 : 0.94,
    transparent: true,
    depthTest: true,
    depthFunc: THREE.LessEqualDepth,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -6,
    polygonOffsetUnits: -12,
    side: THREE.DoubleSide,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRouteMetersPerPx = sharedUniforms.uRouteMetersPerPx;
    shader.uniforms.uZoomFade = sharedUniforms.uZoomFade;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec3 aExtrude;
uniform float uRouteMetersPerPx;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vec3 routeCenter = transformed;
transformed.xz += aExtrude.xz * (aExtrude.y * uRouteMetersPerPx);`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vec4 routeCenterClip = projectionMatrix * (modelViewMatrix * vec4(routeCenter, 1.0));
if (routeCenterClip.w > 0.001) {
  gl_Position.z = (routeCenterClip.z / routeCenterClip.w) * gl_Position.w;
}`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uZoomFade;')
      .replace(
        '#include <fog_fragment>',
        'gl_FragColor.a *= smoothstep(0.0, 0.1, uZoomFade);\n#include <fog_fragment>'
      );
  };
  mat.customProgramCacheKey = () => (isCasing ? 'route-casing-shadow' : 'route-core-shadow');
  return mat;
}

function createRouteXrayMaterial(
  sharedUniforms: SharedSunUniforms,
  isCasing: boolean,
  occluded: boolean
): THREE.MeshBasicMaterial {
  const mat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    vertexColors: true,
    transparent: true,
    opacity: isCasing ? 0.96 : 1.0,
    depthTest: true,
    depthFunc: occluded ? THREE.GreaterDepth : THREE.LessEqualDepth,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -6,
    polygonOffsetUnits: -12,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRouteMetersPerPx = sharedUniforms.uRouteMetersPerPx;
    shader.uniforms.uZoomFade = sharedUniforms.uZoomFade;
    shader.uniforms.uNightMix = sharedUniforms.uNightMix;
    shader.uniforms.uNightColor = { value: isCasing ? ROUTE_BASE_NIGHT_COLOR : ROUTE_LINE_NIGHT_COLOR };
    if (occluded) {
      shader.uniforms.uZoom = sharedUniforms.uZoom;
    }
    if (!isCasing) {
      shader.uniforms.uPreviewLiveSun = sharedUniforms.uPreviewLiveSun;
      shader.uniforms.uSunColor = { value: ROUTE_LINE_SUN_LINEAR };
    }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        occluded
          ? `#include <common>
attribute vec3 aExtrude;
attribute float aDist;
uniform float uRouteMetersPerPx;
uniform float uZoom;
varying float vRouteDist;`
          : `#include <common>
attribute vec3 aExtrude;
uniform float uRouteMetersPerPx;`
      )
      .replace(
        '#include <begin_vertex>',
        occluded
          ? `#include <begin_vertex>
vec3 routeCenter = transformed;
float slim = mix(1.0, 0.82, smoothstep(14.8, 15.8, uZoom));
transformed.xz += aExtrude.xz * (aExtrude.y * slim * uRouteMetersPerPx);
vRouteDist = aDist;`
          : `#include <begin_vertex>
vec3 routeCenter = transformed;
transformed.xz += aExtrude.xz * (aExtrude.y * uRouteMetersPerPx);`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vec4 routeCenterClip = projectionMatrix * (modelViewMatrix * vec4(routeCenter, 1.0));
if (routeCenterClip.w > 0.001) {
  gl_Position.z = (routeCenterClip.z / routeCenterClip.w) * gl_Position.w;
}`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uZoomFade;
uniform float uNightMix;
uniform vec3 uNightColor;${
          isCasing ? '' : '\nuniform float uPreviewLiveSun;\nuniform vec3 uSunColor;'
        }${
          occluded
            ? '\nuniform float uZoom;\nvarying float vRouteDist;'
            : ''
        }`
      )
      // After dark a white base glares: dim it, keep greenery readable, and let the line carry the route.
      // During live 3D Play preview with active sun shadows, show sunlit orange base so live GPU shadows paint shade.
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
${
  isCasing
    ? `float greenery = clamp((1.0 - vColor.r) / 0.85, 0.0, 1.0);
diffuseColor.rgb = mix(diffuseColor.rgb, mix(uNightColor, vColor.rgb * 0.6, greenery), uNightMix);`
    : `diffuseColor.rgb = mix(diffuseColor.rgb, uSunColor, uPreviewLiveSun);
diffuseColor.rgb = mix(diffuseColor.rgb, uNightColor, uNightMix);`
}`
      )
      // Opaque well before the buildings: the native 2D route line is already gone at that zoom
      .replace(
        '#include <fog_fragment>',
        occluded
          ? `gl_FragColor.a *= smoothstep(0.0, 0.1, uZoomFade);
float xrayMix = smoothstep(14.8, 15.8, uZoom);
float dashCycle = fract(vRouteDist / 10.0);
float dashMask = smoothstep(0.0, 0.06, dashCycle) * (1.0 - smoothstep(0.58, 0.64, dashCycle));
float occOpacity = mix(${isCasing ? '0.86' : '0.95'}, ${isCasing ? '0.40' : '0.80'}, xrayMix);
gl_FragColor.a *= mix(1.0, dashMask, xrayMix) * occOpacity;
#include <fog_fragment>`
          : 'gl_FragColor.a *= smoothstep(0.0, 0.1, uZoomFade);\n#include <fog_fragment>'
      );
  };
  // All 4 variants share this callback's source: distinct keys prevent Three.js from reusing one program
  mat.customProgramCacheKey = () =>
    `${isCasing ? 'route-base' : 'route-line'}-${occluded ? 'occ' : 'front'}`;
  return mat;
}

export function createSunMaterials(sharedUniforms: SharedSunUniforms): SunMaterials {
  const veilMaterial = new THREE.MeshBasicMaterial({
    color: VEIL_NIGHT_COLOR.getHex(),
    transparent: true,
    opacity: 0,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });

  const shadowPlaneMaterial = new THREE.ShadowMaterial({
    color: 0x243857,
    opacity: SUNNY_SHADOW_OPACITY,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -6,
    polygonOffsetUnits: -12,
  });
  shadowPlaneMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uShadowCenter = sharedUniforms.uShadowCenter;
    shader.uniforms.uShadowFadeStart = sharedUniforms.uShadowFadeStart;
    shader.uniforms.uShadowFadeEnd = sharedUniforms.uShadowFadeEnd;
    shader.uniforms.uFadeCenter = sharedUniforms.uFadeCenter;
    shader.uniforms.uFadeStart = sharedUniforms.uFadeStart;
    shader.uniforms.uFadeEnd = sharedUniforms.uFadeEnd;
    shader.uniforms.uZoomFade = sharedUniforms.uZoomFade;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vShadowWorldXZ;')
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvec4 swPos = modelMatrix * vec4(transformed, 1.0);\nvShadowWorldXZ = swPos.xz;'
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec2 uShadowCenter;
uniform float uShadowFadeStart;
uniform float uShadowFadeEnd;
uniform vec2 uFadeCenter;
uniform float uFadeStart;
uniform float uFadeEnd;
uniform float uZoomFade;
varying vec2 vShadowWorldXZ;`
      )
      .replace(
        '#include <fog_fragment>',
        `float shDist = length(vShadowWorldXZ - uShadowCenter);
float shFrustumFade = 1.0 - smoothstep(uShadowFadeStart, uShadowFadeEnd, shDist);
float shOuterDist = length(vShadowWorldXZ - uFadeCenter);
float shOuterFade = 1.0 - smoothstep(uFadeStart * 0.96, uFadeEnd * 0.99, shOuterDist);
gl_FragColor.a *= shFrustumFade * shOuterFade * uZoomFade;
#include <fog_fragment>`
      );
  };

  const buildingsMaterialSolid = createBuildingsMaterial(sharedUniforms, false);
  const buildingsMaterialFade = createBuildingsMaterial(sharedUniforms, true);

  // Matching depth material for building cast shadows so shadow maps follow uTerrainMix seamlessly
  const buildingDepthMaterial = new THREE.MeshDepthMaterial();
  buildingDepthMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uTerrainMix = sharedUniforms.uTerrainMix;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aTerrainY;
uniform float uTerrainMix;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
transformed.y += aTerrainY * uTerrainMix;`
      );
  };

  // Architectural GPU-instanced botanical tree material (32 B/inst, ZERO discard -> Hardware Early-Z intact!)
  const crownParams: THREE.MeshLambertMaterialParameters = {
    vertexColors: true,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  };
  const canopyMaterial = new THREE.MeshLambertMaterial(crownParams);
  const evergreenMaterial = new THREE.MeshLambertMaterial(crownParams);
  evergreenMaterial.defines = { EVERGREEN: '' };
  canopyMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uFadeCenter = sharedUniforms.uFadeCenter;
    shader.uniforms.uFadeStart = sharedUniforms.uFadeStart;
    shader.uniforms.uFadeEnd = sharedUniforms.uFadeEnd;
    shader.uniforms.uHorizonColor = sharedUniforms.uHorizonColor;
    shader.uniforms.uSunDir = sharedUniforms.uSunDir;
    shader.uniforms.uSunActive = sharedUniforms.uSunActive;
    shader.uniforms.uGoldenMix = sharedUniforms.uGoldenMix;
    shader.uniforms.uSkyShadowTint = sharedUniforms.uSkyShadowTint;
    shader.uniforms.uZoomClose = sharedUniforms.uZoomClose;
    shader.uniforms.uZoomFade = sharedUniforms.uZoomFade;
    shader.uniforms.uCameraWorldPos = sharedUniforms.uCameraWorldPos;
    shader.uniforms.uTerrainMix = sharedUniforms.uTerrainMix;
    shader.uniforms.uLeaf = sharedUniforms.uLeaf;
    shader.uniforms.uAutumn = sharedUniforms.uAutumn;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec4 aInstPosRad;
attribute vec4 aInstMeta;
uniform vec2 uFadeCenter;
uniform float uFadeStart;
uniform float uFadeEnd;
uniform float uZoomClose;
uniform float uZoomFade;
uniform float uTerrainMix;
varying vec3 vCanopyWorldPos;
varying float vTreeLocalY;
varying float vCrownMask;
varying float vCanopyDensity;
varying float vTreeHue;`
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
float tCrownMask = max(step(0.21, length(position.xz)), smoothstep(0.36, 0.44, position.y));
float tZRadInflate = mix(1.0 + 0.26 * aInstMeta.z, 1.0, uZoomClose);
float tZHScale = mix(0.88, 1.0, uZoomClose);
float tCos = cos(aInstMeta.y);
float tSin = sin(aInstMeta.y);
float tRadBase = max(0.25, aInstPosRad.w) * tZRadInflate;
float tHBase = max(0.5, aInstMeta.x) * tZHScale;
vec3 tScaledN = vec3(position.x * tRadBase, position.y * tHBase, position.z * tRadBase);
vec3 crownRelN = tScaledN - vec3(0.0, 0.52 * tHBase, 0.0);
vec3 domeN = normalize(vec3(
  crownRelN.x,
  max(crownRelN.y, -0.12 * tRadBase) + 0.38 * tRadBase,
  crownRelN.z
));
float safeAspect = clamp((tHBase * 0.55) / max(0.5, tRadBase), 0.7, 1.45);
vec3 geomN = normalize(vec3(objectNormal.x, objectNormal.y / safeAspect, objectNormal.z));
vec3 blendedN = normalize(mix(geomN, domeN, tCrownMask * 0.72));
objectNormal = vec3(
  blendedN.x * tCos + blendedN.z * tSin,
  blendedN.y,
  -blendedN.x * tSin + blendedN.z * tCos
);`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vTreeLocalY = transformed.y;
vCrownMask = tCrownMask;
vCanopyDensity = aInstMeta.z;
vTreeHue = aInstMeta.w;
vec3 instPos = vec3(aInstPosRad.x, aInstPosRad.y * uTerrainMix, aInstPosRad.z);
vec3 instWorldOrig = (modelMatrix * vec4(instPos, 1.0)).xyz;
float tScaleFade = (1.0 - smoothstep(uFadeStart * 0.88, uFadeEnd * 0.98, length(instWorldOrig.xz - uFadeCenter))) * uZoomFade;
vec3 tScaled = vec3(transformed.x * tRadBase, transformed.y * tHBase, transformed.z * tRadBase) * tScaleFade;
transformed = vec3(tScaled.x * tCos + tScaled.z * tSin, tScaled.y, -tScaled.x * tSin + tScaled.z * tCos) + instPos;
vec4 cwPos = modelMatrix * vec4(transformed, 1.0);
vCanopyWorldPos = cwPos.xyz;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec2 uFadeCenter;
uniform float uFadeStart;
uniform float uFadeEnd;
uniform vec3 uHorizonColor;
uniform vec3 uSunDir;
uniform float uSunActive;
uniform float uGoldenMix;
uniform vec3 uSkyShadowTint;
uniform float uZoomClose;
uniform float uZoomFade;
uniform vec3 uCameraWorldPos;
uniform float uLeaf;
uniform float uAutumn;
varying vec3 vCanopyWorldPos;
varying float vTreeLocalY;
varying float vCrownMask;
varying float vCanopyDensity;
varying float vTreeHue;`
      )
      .replace(
        '#include <lights_lambert_pars_fragment>',
        `#include <lights_lambert_pars_fragment>
#undef RE_Direct
void RE_Direct_Canopy(
  const in IncidentLight directLight,
  const in vec3 geometryPosition,
  const in vec3 geometryNormal,
  const in vec3 geometryViewDir,
  const in vec3 geometryClearcoatNormal,
  const in LambertMaterial material,
  inout ReflectedLight reflectedLight
) {
  float wrap = mix(0.58, 0.42, uZoomClose);
  float rawNL = dot(geometryNormal, directLight.direction);
  float wrapNL = saturate((rawNL + wrap) / (1.0 + wrap));
  float softNL = wrapNL * (0.74 + 0.26 * wrapNL);
  reflectedLight.directDiffuse += directLight.color * softNL * BRDF_Lambert(material.diffuseColor);

  vec3 viewDir = normalize(uCameraWorldPos - vCanopyWorldPos);
  vec3 scatterDir = normalize(directLight.direction + geometryNormal * 0.35);
  float backGlow = pow(saturate(dot(viewDir, -scatterDir)), 2.6);
  float crownRim = saturate(dot(-geometryNormal, directLight.direction) * 0.5 + 0.5);
  float thinLeaves = smoothstep(0.32, 0.88, vTreeLocalY) * vCrownMask;
  vec3 sssTint = mix(vec3(0.94, 0.96, 0.46), vec3(1.0, 0.68, 0.24), uGoldenMix);
  reflectedLight.directDiffuse += directLight.color * sssTint
    * (backGlow * 0.28 + crownRim * 0.11) * thinLeaves * BRDF_Lambert(material.diffuseColor);
}
#define RE_Direct RE_Direct_Canopy`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
vec3 coolTint = vec3(0.89, 0.98, 1.04);
vec3 warmTint = vec3(1.11, 1.04, 0.85);
vec3 botanicalTint = vTreeHue >= 0.0
  ? mix(vec3(1.0), warmTint, vTreeHue)
  : mix(vec3(1.0), coolTint, -vTreeHue);
diffuseColor.rgb *= mix(vec3(1.0), botanicalTint, vCrownMask);
#ifndef EVERGREEN
  // Gentle autumn gold while keeping winter parks soft and inviting
  float turning = uAutumn * 4.0 * uLeaf * (1.0 - uLeaf) * vCrownMask;
  float crownLuma = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 autumnCrown = mix(vec3(1.85, 1.05, 0.34), vec3(1.65, 0.78, 0.30), clamp(vTreeHue * 0.5 + 0.5, 0.0, 1.0)) * crownLuma;
  diffuseColor.rgb = mix(diffuseColor.rgb, autumnCrown, min(0.75, turning));
#endif

float baseAO = mix(mix(0.90, 0.82, uZoomClose), 1.0, smoothstep(0.18, 0.62, vTreeLocalY));
float valleyAO = mix(1.0, 0.80, vCanopyDensity * (1.0 - smoothstep(0.35, 0.85, vTreeLocalY)));
float topLift = mix(0.97, 1.06, smoothstep(0.45, 0.96, vTreeLocalY) * vCrownMask);
diffuseColor.rgb *= baseAO * valleyAO * topLift;

diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.24, 0.34, 0.22), (1.0 - uZoomClose) * 0.12 * vCrownMask);`
      )
      .replace(
        '#include <dithering_fragment>',
        `float cDist = length(vCanopyWorldPos.xz - uFadeCenter);
float cFade = max(smoothstep(uFadeStart * 0.88, uFadeEnd * 0.98, cDist), 1.0 - uZoomFade);
if (cFade > 0.001) {
  gl_FragColor.rgb = mix(gl_FragColor.rgb, uHorizonColor, cFade * 0.65);
}
#include <dithering_fragment>`
      );
  };

  evergreenMaterial.onBeforeCompile = canopyMaterial.onBeforeCompile;

  // Unified Layer-1 instanced shadow-proxy depth material (1 InstancedMesh per tile, respects uTerrainMix!)
  const treeShadowDepthMaterial = new THREE.MeshDepthMaterial();
  treeShadowDepthMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uFadeCenter = sharedUniforms.uFadeCenter;
    shader.uniforms.uFadeStart = sharedUniforms.uFadeStart;
    shader.uniforms.uFadeEnd = sharedUniforms.uFadeEnd;
    shader.uniforms.uZoomFade = sharedUniforms.uZoomFade;
    shader.uniforms.uTerrainMix = sharedUniforms.uTerrainMix;
    shader.uniforms.uMicroCraft = sharedUniforms.uMicroCraft;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aTerrainY;
uniform vec2 uFadeCenter;
uniform float uFadeStart;
uniform float uFadeEnd;
uniform float uZoomFade;
uniform float uTerrainMix;`
      )
      .replace(
        '#include <project_vertex>',
        `vec4 mvPosition = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  vec3 shInstOrig = instanceMatrix[3].xyz;
  vec3 shInstWorld = (modelMatrix * vec4(shInstOrig.x, shInstOrig.y + aTerrainY * uTerrainMix, shInstOrig.z, 1.0)).xyz;
  float shScaleFade = (1.0 - smoothstep(uFadeStart * 0.88, uFadeEnd * 0.98, length(shInstWorld.xz - uFadeCenter))) * uZoomFade;
  mvPosition = instanceMatrix * vec4(transformed * shScaleFade, 1.0);
  mvPosition.y += aTerrainY * uTerrainMix;
#endif
mvPosition = modelViewMatrix * mvPosition;
gl_Position = projectionMatrix * mvPosition;`
      );
  };

  // Architectural edge lines (world-space circular fade before the building horizon)
  const edgesMaterial = new THREE.LineBasicMaterial({
    color: 0x4a3f33,
    transparent: true,
    opacity: 0.16,
    depthWrite: false,
  });
  edgesMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uFadeCenter = sharedUniforms.uFadeCenter;
    shader.uniforms.uEdgeFadeStart = sharedUniforms.uEdgeFadeStart;
    shader.uniforms.uEdgeFadeEnd = sharedUniforms.uEdgeFadeEnd;
    shader.uniforms.uZoomFade = sharedUniforms.uZoomFade;
    shader.uniforms.uTerrainMix = sharedUniforms.uTerrainMix;
    shader.uniforms.uMicroCraft = sharedUniforms.uMicroCraft;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aTerrainY;\nuniform float uTerrainMix;\nvarying vec2 vEdgeWorldXZ;'
      )
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\ntransformed.y += aTerrainY * uTerrainMix;\nvec4 ewPos = modelMatrix * vec4(transformed, 1.0);\nvEdgeWorldXZ = ewPos.xz;'
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform vec2 uFadeCenter;\nuniform float uEdgeFadeStart;\nuniform float uEdgeFadeEnd;\nuniform float uZoomFade;\nvarying vec2 vEdgeWorldXZ;'
      )
      .replace(
        '#include <fog_fragment>',
        'float eDist = length(vEdgeWorldXZ - uFadeCenter);\nfloat eFade = (1.0 - smoothstep(uEdgeFadeStart, uEdgeFadeEnd, eDist)) * uZoomFade;\ngl_FragColor.a *= eFade;\n#include <fog_fragment>'
      );
  };

  const contactAoMaterial = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -8,
    uniforms: {
      uTerrainMix: sharedUniforms.uTerrainMix,
      uContactAoOpacity: sharedUniforms.uContactAoOpacity,
      uFadeCenter: sharedUniforms.uFadeCenter,
      uFadeStart: sharedUniforms.uFadeStart,
      uFadeEnd: sharedUniforms.uFadeEnd,
      uZoomFade: sharedUniforms.uZoomFade,
    },
    vertexShader: `
      attribute float aTerrainY;
      attribute float aAlpha;
      uniform float uTerrainMix;
      varying float vAlpha;
      varying vec2 vWorldXZ;
      void main() {
        vec3 transformed = position;
        transformed.y += aTerrainY * uTerrainMix;
        vec4 worldPos = modelMatrix * vec4(transformed, 1.0);
        vAlpha = aAlpha;
        vWorldXZ = worldPos.xz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform float uContactAoOpacity;
      uniform vec2 uFadeCenter;
      uniform float uFadeStart;
      uniform float uFadeEnd;
      uniform float uZoomFade;
      varying float vAlpha;
      varying vec2 vWorldXZ;
      void main() {
        float falloff = vAlpha * vAlpha;
        float distFade = 1.0 - smoothstep(uFadeStart * 0.85, uFadeEnd * 0.96, length(vWorldXZ - uFadeCenter));
        float alpha = falloff * uContactAoOpacity * distFade * uZoomFade;
        gl_FragColor = vec4(0.16, 0.22, 0.30, alpha);
      }
    `,
  });

  const routeXrayCasingMat = createRouteXrayMaterial(sharedUniforms, true, false);
  const routeXrayCoreMat = createRouteXrayMaterial(sharedUniforms, false, false);
  const routeOccCasingMat = createRouteXrayMaterial(sharedUniforms, true, true);
  const routeOccCoreMat = createRouteXrayMaterial(sharedUniforms, false, true);
  const routeCasingShadowMat = createRouteShadowMaterial(sharedUniforms, true);
  const routeCoreShadowMat = createRouteShadowMaterial(sharedUniforms, false);

  return {
    veilMaterial,
    shadowPlaneMaterial,
    buildingsMaterialSolid,
    buildingsMaterialFade,
    buildingDepthMaterial,
    canopyMaterial,
    evergreenMaterial,
    treeShadowDepthMaterial,
    edgesMaterial,
    contactAoMaterial,
    routeXrayCasingMat,
    routeXrayCoreMat,
    routeOccCasingMat,
    routeOccCoreMat,
    routeCasingShadowMat,
    routeCoreShadowMat,
    dispose() {
      buildingsMaterialSolid.dispose();
      buildingsMaterialFade.dispose();
      buildingDepthMaterial.dispose();
      canopyMaterial.dispose();
      evergreenMaterial.dispose();
      treeShadowDepthMaterial.dispose();
      edgesMaterial.dispose();
      contactAoMaterial.dispose();
      routeXrayCasingMat.dispose();
      routeXrayCoreMat.dispose();
      routeOccCasingMat.dispose();
      routeOccCoreMat.dispose();
      routeCasingShadowMat.dispose();
      routeCoreShadowMat.dispose();
      shadowPlaneMaterial.dispose();
      veilMaterial.dispose();
    },
  };
}

const tmpSunColor = new THREE.Color();
const tmpSkyColor = new THREE.Color();
const tmpGroundColor = new THREE.Color();
const tmpVeilColor = new THREE.Color();

export interface AtmosphereApplyResult {
  lightDir: [number, number, number];
  shadowsWanted: boolean;
  baseVeilOpacity: number;
}

/**
 * Updates lights, shared uniforms, shadow opacity, edges, and atmospheric veil
 * from physical sun position & weather conditions (0 shader recompilation on time scrub!).
 */
export function applyAtmosphereEnvironment(
  params: SunEnvironmentParams,
  sharedUniforms: SharedSunUniforms,
  materials: SunMaterials,
  hemiLight: THREE.HemisphereLight,
  sunLight: THREE.DirectionalLight
): AtmosphereApplyResult {
  const { sun, skyCondition, sunshineFactor } = params;
  const altDeg = sun.altitudeDeg;
  const sf = clamp01(sunshineFactor);

  const sunVisibility = smoothstep(-0.5, 4.0, altDeg);
  const goldenMix = 1 - smoothstep(2.0, 17.5, altDeg);
  let nightFactor = 1 - smoothstep(-5.5, 2.5, altDeg);
  if (skyCondition === 'night') {
    nightFactor = Math.max(nightFactor, 0.84);
  }

  sharedUniforms.uLeaf.value = params.leafAmount;
  sharedUniforms.uAutumn.value = params.isAutumn ? 1 : 0;

  const lightDir = computeSunDirectionVector(sun);
  sharedUniforms.uSunDir.value.set(lightDir[0], lightDir[1], lightDir[2]).normalize();
  sharedUniforms.uGoldenMix.value = goldenMix * sunVisibility;
  sharedUniforms.uNightMix.value = smoothstep(0.12, 0.78, nightFactor);
  sharedUniforms.uSkyShadowTint.value.lerpColors(
    SKY_SHADOW_TINT_DAY,
    SKY_SHADOW_TINT_GOLDEN,
    goldenMix
  );

  tmpSunColor.lerpColors(MIDDAY_SUN_COLOR, GOLDEN_SUN_COLOR, goldenMix);
  sunLight.color.copy(tmpSunColor);

  let nextCastShadow = false;
  let sunIntensity = 0;
  let shadowOpacity = 0;
  let hemiIntensity = 1.8;
  let veilOpacity = 0;

  if (skyCondition === 'night' || altDeg <= -0.5) {
    nextCastShadow = false;
    sunIntensity = 0;
    shadowOpacity = 0;

    tmpSkyColor.copy(NIGHT_SKY_COLOR);
    tmpGroundColor.copy(NIGHT_GROUND_COLOR);
    hemiIntensity = 2.1;

    tmpVeilColor.copy(VEIL_NIGHT_COLOR);
    veilOpacity = 0.62 * nightFactor;
    materials.edgesMaterial.opacity = 0.18;
    sharedUniforms.uContactAoOpacity.value = 0.0;
  } else if (skyCondition === 'rain') {
    nextCastShadow = false;
    sunIntensity = 0.25 * sunVisibility;
    shadowOpacity = 0;

    tmpSkyColor.copy(RAIN_SKY_COLOR).lerp(NIGHT_SKY_COLOR, nightFactor);
    tmpGroundColor.copy(RAIN_GROUND_COLOR).lerp(NIGHT_GROUND_COLOR, nightFactor);
    hemiIntensity = THREE.MathUtils.lerp(1.8, 0.82, nightFactor);

    tmpVeilColor.copy(VEIL_RAIN_COLOR).lerp(VEIL_NIGHT_COLOR, nightFactor);
    veilOpacity = Math.max(0.14, 0.54 * nightFactor);
    materials.edgesMaterial.opacity = 0.14;
    sharedUniforms.uContactAoOpacity.value = 0.16 * (1 - nightFactor);
  } else if (skyCondition === 'overcast') {
    nextCastShadow = false;
    sunIntensity = 0.35 * sunVisibility;
    shadowOpacity = 0;

    tmpSkyColor.copy(OVERCAST_SKY_COLOR).lerp(NIGHT_SKY_COLOR, nightFactor);
    tmpGroundColor.copy(OVERCAST_GROUND_COLOR).lerp(NIGHT_GROUND_COLOR, nightFactor);
    hemiIntensity = THREE.MathUtils.lerp(2.0, 0.82, nightFactor);

    tmpVeilColor.copy(VEIL_OVERCAST_COLOR).lerp(VEIL_NIGHT_COLOR, nightFactor);
    veilOpacity = Math.max(0.09, 0.54 * nightFactor);
    materials.edgesMaterial.opacity = 0.15;
    sharedUniforms.uContactAoOpacity.value = 0.16 * (1 - nightFactor);
  } else if (skyCondition === 'partly-cloudy') {
    nextCastShadow = sunVisibility > 0.05;
    sunIntensity = (0.95 + 1.55 * sf) * sunVisibility;
    shadowOpacity = (0.12 + 0.17 * sf) * sunVisibility;

    tmpSkyColor
      .copy(CLOUDY_SKY_COLOR)
      .lerp(GOLDEN_SKY_COLOR, goldenMix * 0.65)
      .lerp(NIGHT_SKY_COLOR, nightFactor);
    tmpGroundColor
      .copy(CLOUDY_GROUND_COLOR)
      .lerp(GOLDEN_GROUND_COLOR, goldenMix * 0.65)
      .lerp(NIGHT_GROUND_COLOR, nightFactor);
    hemiIntensity = THREE.MathUtils.lerp(1.85, 0.82, nightFactor);

    tmpVeilColor.copy(VEIL_NIGHT_COLOR);
    veilOpacity = 0.54 * nightFactor;
    materials.edgesMaterial.opacity = 0.16;
    sharedUniforms.uContactAoOpacity.value = THREE.MathUtils.lerp(0.14, 0.09, sf) * (1 - nightFactor);
  } else {
    nextCastShadow = sunVisibility > 0.05;
    sunIntensity = 2.75 * sunVisibility;
    shadowOpacity = SUNNY_SHADOW_OPACITY * sunVisibility;

    tmpSkyColor
      .copy(DAY_SKY_COLOR)
      .lerp(GOLDEN_SKY_COLOR, goldenMix)
      .lerp(NIGHT_SKY_COLOR, nightFactor);
    tmpGroundColor
      .copy(DAY_GROUND_COLOR)
      .lerp(GOLDEN_GROUND_COLOR, goldenMix)
      .lerp(NIGHT_GROUND_COLOR, nightFactor);
    hemiIntensity = THREE.MathUtils.lerp(1.8, 0.82, nightFactor);

    tmpVeilColor.copy(VEIL_NIGHT_COLOR);
    veilOpacity = 0.54 * nightFactor;
    materials.edgesMaterial.opacity = 0.16;
    sharedUniforms.uContactAoOpacity.value = 0.08 * (1 - nightFactor);
  }

  sharedUniforms.uSunActive.value = nextCastShadow ? sf * sunVisibility : 0;

  sunLight.intensity = sunIntensity;
  sunLight.shadow.intensity = nextCastShadow ? 1 : 0;
  const lowSunSoftness = 1 - smoothstep(4.0, 16.0, altDeg);
  sunLight.shadow.radius = 2.05 + lowSunSoftness * 0.85;

  hemiLight.color.copy(tmpSkyColor);
  hemiLight.groundColor.copy(tmpGroundColor);
  hemiLight.intensity = hemiIntensity;

  materials.shadowPlaneMaterial.color
    .copy(MIDDAY_SHADOW_COLOR)
    .lerp(GOLDEN_SHADOW_COLOR, goldenMix);
  materials.shadowPlaneMaterial.opacity = shadowOpacity;
  materials.routeCasingShadowMat.opacity = 0.3 * Math.min(1, shadowOpacity / SUNNY_SHADOW_OPACITY);
  materials.routeCoreShadowMat.opacity = 0.94 * Math.min(1, shadowOpacity / 0.2);
  materials.veilMaterial.color.copy(tmpVeilColor);
  materials.veilMaterial.opacity = veilOpacity * sharedUniforms.uZoomFade.value;

  sharedUniforms.uHorizonColor.value
    .setHex(0xf2ece0)
    .lerp(tmpSkyColor, skyCondition === 'night' ? 0.58 : 0.24)
    .lerp(VEIL_NIGHT_COLOR, nightFactor * 0.72);

  return {
    lightDir,
    shadowsWanted: nextCastShadow,
    baseVeilOpacity: veilOpacity,
  };
}
