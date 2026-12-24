import * as THREE from 'three';
import type { SunPosition } from '../../../shared/types';
import { MIN_SHADOW_ALT_DEG } from './coordinates';
import type { SharedSunUniforms } from './materials';

export const SUN_DISTANCE_METERS = 2400;
export const SHADOW_MAP_SIZE_DESKTOP = 2048;
export const SHADOW_CACHE_MAX_DESKTOP = 3;
const SHADOW_THROTTLE_MS = 85;

export interface ShadowCacheEntry {
  target: THREE.RenderTarget;
  matrix: THREE.Matrix4;
}

export function computeSunCacheKey(sun: SunPosition): string {
  const azBucket = Math.round(sun.azimuthDeg * 2);
  const altBucket = Math.round(Math.max(MIN_SHADOW_ALT_DEG, sun.altitudeDeg) * 4);
  return `${azBucket}_${altBucket}`;
}

export function disposeRenderTarget(rt: THREE.RenderTarget | null | undefined): void {
  if (!rt) return;
  rt.depthTexture?.dispose();
  rt.depthTexture = null;
  rt.dispose();
}

/**
 * Manages the directional solar shadow camera, light-space texel-grid snapping,
 * pooled WebGLRenderTarget LRU cache, and scrub throttling (0 FBO stalls on pan).
 */
export class SolarShadowRig {
  readonly lightDir = new THREE.Vector3(0, 0.5, 0.866);
  readonly lightRight = new THREE.Vector3(1, 0, 0);
  readonly lightTrueUp = new THREE.Vector3(0, 0, -1);
  private readonly lightUpRef = new THREE.Vector3(0, 1, 0);

  private readonly shadowCache = new Map<string, ShadowCacheEntry>();
  private readonly reusableTargets: THREE.RenderTarget[] = [];

  shadowMapSize = SHADOW_MAP_SIZE_DESKTOP;
  maxShadowCacheEntries = SHADOW_CACHE_MAX_DESKTOP;
  shadowCenterX = 0;
  shadowCenterY = 0;
  shadowCenterZ = 0;
  shadowHalfSpan = 1150;
  shadowsWanted = false;
  pendingShadowPass = false;
  enableShadowCache = true;
  shadowRadiusOverride: number | null = null;
  cacheHits = 0;
  cacheMisses = 0;

  private desiredShadowKey: string | null = null;
  private activeShadowKey: string | null = null;
  private lastShadowRenderTime = 0;
  private shadowThrottleTimer: number | null = null;
  private streamShadowTimer: number | null = null;
  private lastShadowBand: 'close' | 'mid' | 'wide' = 'mid';

  private readonly sunLight: THREE.DirectionalLight;
  private readonly sharedUniforms: SharedSunUniforms;

  constructor(sunLight: THREE.DirectionalLight, sharedUniforms: SharedSunUniforms) {
    this.sunLight = sunLight;
    this.sharedUniforms = sharedUniforms;
  }

  setLightDirection(x: number, y: number, z: number): void {
    this.lightDir.set(x, y, z).normalize();
    if (Math.abs(this.lightDir.y) > 0.995) {
      this.lightUpRef.set(0, 0, 1);
    } else {
      this.lightUpRef.set(0, 1, 0);
    }
    this.lightRight.crossVectors(this.lightUpRef, this.lightDir).normalize();
    this.lightTrueUp.crossVectors(this.lightDir, this.lightRight).normalize();
  }

  getCacheEntryCount(): number {
    return this.shadowCache.size;
  }

  computeTargetShadowHalfSpan(circleR: number, zoom: number, isCoarseDevice: boolean): number {
    if (this.shadowRadiusOverride !== null) {
      return this.shadowRadiusOverride;
    }
    // 3-band hysteresis so panning stays cache-stable while overview zooms (e.g. 1h loops)
    // still cover the entire visible district without cutting off shadows around the edges.
    if (this.lastShadowBand === 'close') {
      if (zoom < 16.1) this.lastShadowBand = zoom < 15.0 ? 'wide' : 'mid';
    } else if (this.lastShadowBand === 'wide') {
      if (zoom > 15.35) this.lastShadowBand = zoom >= 16.55 ? 'close' : 'mid';
    } else {
      if (zoom >= 16.55) this.lastShadowBand = 'close';
      else if (zoom < 15.0) this.lastShadowBand = 'wide';
    }

    if (isCoarseDevice) {
      if (this.lastShadowBand === 'close') {
        return Math.min(820, Math.max(660, circleR * 0.46));
      }
      if (this.lastShadowBand === 'wide') {
        return Math.min(1480, Math.max(1160, circleR * 0.68));
      }
      return Math.min(1140, Math.max(900, circleR * 0.6));
    }

    if (this.lastShadowBand === 'close') {
      return Math.min(820, Math.max(660, circleR * 0.42));
    }
    if (this.lastShadowBand === 'wide') {
      return Math.min(1760, Math.max(1340, circleR * 0.74));
    }
    return Math.min(1280, Math.max(960, circleR * 0.58));
  }

  updateShadowCameraFrustum(activeCircleRadius: number): void {
    const cam = this.sunLight.shadow.camera;
    cam.left = -this.shadowHalfSpan;
    cam.right = this.shadowHalfSpan;
    cam.top = this.shadowHalfSpan;
    cam.bottom = -this.shadowHalfSpan;
    cam.updateProjectionMatrix();

    this.sharedUniforms.uShadowCenter.value.set(this.shadowCenterX, this.shadowCenterZ);
    const shadowOuter = Math.min(this.shadowHalfSpan * 0.98, activeCircleRadius * 0.96);
    this.sharedUniforms.uShadowFadeStart.value = shadowOuter * 0.84;
    this.sharedUniforms.uShadowFadeEnd.value = shadowOuter;
  }

  /**
   * Positions sunLight with light-space texel-grid snapping so shadow texels stay
   * rigidly locked to world space across pans (zero shadow edge shimmer).
   */
  updateSunRigPosition(): void {
    const texelSize = (this.shadowHalfSpan * 2) / Math.max(256, this.shadowMapSize);
    const u =
      this.shadowCenterX * this.lightRight.x +
      this.shadowCenterY * this.lightRight.y +
      this.shadowCenterZ * this.lightRight.z;
    const v =
      this.shadowCenterX * this.lightTrueUp.x +
      this.shadowCenterY * this.lightTrueUp.y +
      this.shadowCenterZ * this.lightTrueUp.z;
    const w =
      this.shadowCenterX * this.lightDir.x +
      this.shadowCenterY * this.lightDir.y +
      this.shadowCenterZ * this.lightDir.z;

    const uSnapped = Math.round(u / texelSize) * texelSize;
    const vSnapped = Math.round(v / texelSize) * texelSize;

    const tx =
      uSnapped * this.lightRight.x + vSnapped * this.lightTrueUp.x + w * this.lightDir.x;
    const ty =
      uSnapped * this.lightRight.y + vSnapped * this.lightTrueUp.y + w * this.lightDir.y;
    const tz =
      uSnapped * this.lightRight.z + vSnapped * this.lightTrueUp.z + w * this.lightDir.z;

    this.sunLight.target.position.set(tx, ty, tz);
    this.sunLight.position.set(
      tx + this.lightDir.x * SUN_DISTANCE_METERS,
      ty + this.lightDir.y * SUN_DISTANCE_METERS,
      tz + this.lightDir.z * SUN_DISTANCE_METERS
    );
    this.sunLight.target.updateMatrixWorld();
    this.sunLight.updateMatrixWorld();
  }

  clearThrottleTimer(): void {
    if (this.shadowThrottleTimer !== null) {
      window.clearTimeout(this.shadowThrottleTimer);
      this.shadowThrottleTimer = null;
    }
  }

  clearStreamShadowTimer(): void {
    if (this.streamShadowTimer !== null) {
      window.clearTimeout(this.streamShadowTimer);
      this.streamShadowTimer = null;
    }
  }

  resetLastRenderTime(): void {
    this.lastShadowRenderTime = 0;
  }

  hasActiveMap(): boolean {
    return this.sunLight.shadow.map !== null;
  }

  /** Invalidates cache keys while recycling matching-size GPU FBO/DepthTextures into pool (0 stalls). */
  invalidateKeepTargets(): void {
    this.clearThrottleTimer();
    const seen = new Set<THREE.RenderTarget>();
    for (const entry of this.shadowCache.values()) {
      if (seen.has(entry.target)) continue;
      seen.add(entry.target);
      if (
        entry.target.width === this.shadowMapSize &&
        entry.target.height === this.shadowMapSize &&
        this.reusableTargets.length < this.maxShadowCacheEntries + 1
      ) {
        this.reusableTargets.push(entry.target);
      } else {
        disposeRenderTarget(entry.target);
      }
    }
    this.shadowCache.clear();
    if (this.sunLight.shadow.map && !seen.has(this.sunLight.shadow.map)) {
      if (
        this.sunLight.shadow.map.width === this.shadowMapSize &&
        this.sunLight.shadow.map.height === this.shadowMapSize &&
        this.reusableTargets.length < this.maxShadowCacheEntries + 1
      ) {
        this.reusableTargets.push(this.sunLight.shadow.map);
      } else {
        disposeRenderTarget(this.sunLight.shadow.map);
      }
    }
    this.sunLight.shadow.map = null;
    this.activeShadowKey = null;
    this.pendingShadowPass = false;
  }

  dispose(): void {
    this.clearThrottleTimer();
    this.clearStreamShadowTimer();
    const activeTarget = this.sunLight.shadow.map;
    let activeDisposed = false;
    for (const entry of this.shadowCache.values()) {
      if (entry.target === activeTarget) activeDisposed = true;
      disposeRenderTarget(entry.target);
    }
    this.shadowCache.clear();
    while (this.reusableTargets.length > 0) {
      const t = this.reusableTargets.pop();
      if (t) {
        if (t === activeTarget) activeDisposed = true;
        disposeRenderTarget(t);
      }
    }
    if (activeTarget && !activeDisposed) {
      disposeRenderTarget(activeTarget);
    }
    this.sunLight.shadow.map = null;
    this.activeShadowKey = null;
    this.pendingShadowPass = false;
  }

  private bindCachedShadow(key: string, entry: ShadowCacheEntry): void {
    this.cacheHits++;
    this.shadowCache.delete(key);
    this.shadowCache.set(key, entry);
    this.sunLight.shadow.map = entry.target;
    this.sunLight.shadow.matrix.copy(entry.matrix);
    this.activeShadowKey = key;
    this.pendingShadowPass = false;
    this.clearThrottleTimer();
  }

  private acquireTargetForRender(): THREE.RenderTarget | null {
    while (this.reusableTargets.length > 0) {
      const recycled = this.reusableTargets.pop();
      if (!recycled) continue;
      if (recycled.width === this.shadowMapSize && recycled.height === this.shadowMapSize) {
        return recycled;
      }
      disposeRenderTarget(recycled);
    }
    if (this.shadowCache.size >= this.maxShadowCacheEntries) {
      let evictKey: string | null = null;
      let evictEntry: ShadowCacheEntry | null = null;
      for (const [k, v] of this.shadowCache.entries()) {
        if (v.target !== this.sunLight.shadow.map) {
          evictKey = k;
          evictEntry = v;
          break;
        }
      }
      if (evictKey !== null && evictEntry !== null) {
        this.shadowCache.delete(evictKey);
        if (
          evictEntry.target.width === this.shadowMapSize &&
          evictEntry.target.height === this.shadowMapSize
        ) {
          return evictEntry.target;
        }
        disposeRenderTarget(evictEntry.target);
      }
    }
    return null;
  }

  configureSize(targetShadowSize: number, targetShadowCache: number, hasBuildings: boolean): void {
    const shadowChanged = targetShadowSize !== this.shadowMapSize;
    this.shadowMapSize = targetShadowSize;
    this.maxShadowCacheEntries = targetShadowCache;
    if (shadowChanged) {
      this.dispose();
      this.sunLight.shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
      if (this.shadowsWanted && hasBuildings) {
        this.pendingShadowPass = true;
      }
    }
  }

  scheduleStreamShadowRefresh(hasBuildings: boolean, triggerRepaint: () => void): void {
    if (!this.shadowsWanted || !hasBuildings) return;
    if (this.sunLight.shadow.map === null) {
      this.pendingShadowPass = true;
      triggerRepaint();
      return;
    }
    if (this.streamShadowTimer !== null) return;
    this.streamShadowTimer = window.setTimeout(() => {
      this.streamShadowTimer = null;
      if (this.shadowsWanted && hasBuildings) {
        this.invalidateKeepTargets();
        this.pendingShadowPass = true;
        triggerRepaint();
      }
    }, 280);
  }

  requestShadowForSun(
    sun: SunPosition,
    hasBuildings: boolean,
    triggerRepaint: () => void
  ): void {
    if (!this.shadowsWanted || !hasBuildings) {
      this.pendingShadowPass = false;
      this.clearThrottleTimer();
      triggerRepaint();
      return;
    }

    const key = computeSunCacheKey(sun);
    this.desiredShadowKey = key;

    if (!this.enableShadowCache) {
      this.pendingShadowPass = true;
      this.clearThrottleTimer();
      triggerRepaint();
      return;
    }

    if (this.activeShadowKey === key && this.sunLight.shadow.map !== null) {
      this.cacheHits++;
      this.pendingShadowPass = false;
      this.clearThrottleTimer();
      triggerRepaint();
      return;
    }

    const cached = this.shadowCache.get(key);
    if (cached) {
      this.bindCachedShadow(key, cached);
      triggerRepaint();
      return;
    }

    const now = performance.now();
    const elapsed = now - this.lastShadowRenderTime;
    if (this.sunLight.shadow.map === null || elapsed >= SHADOW_THROTTLE_MS) {
      this.pendingShadowPass = true;
      this.clearThrottleTimer();
    } else if (this.shadowThrottleTimer === null) {
      const waitMs = Math.max(16, SHADOW_THROTTLE_MS - elapsed);
      this.shadowThrottleTimer = window.setTimeout(() => {
        this.shadowThrottleTimer = null;
        if (
          this.shadowsWanted &&
          hasBuildings &&
          this.desiredShadowKey &&
          this.activeShadowKey !== this.desiredShadowKey
        ) {
          const lateHit = this.shadowCache.get(this.desiredShadowKey);
          if (lateHit) {
            this.bindCachedShadow(this.desiredShadowKey, lateHit);
          } else {
            this.pendingShadowPass = true;
          }
          triggerRepaint();
        }
      }, waitMs);
    }

    triggerRepaint();
  }

  /**
   * Prepares Three.js shadowMap state before `renderer.render()`.
   * Returns the cache-miss key if a shadow map render pass will occur this frame, or `null`.
   */
  prepareShadowPass(
    gl: WebGLRenderingContext,
    renderer: THREE.WebGLRenderer,
    hasBuildings: boolean
  ): string | null {
    if (!this.enableShadowCache && this.shadowsWanted && hasBuildings) {
      const existing = this.sunLight.shadow.map;
      if (
        !existing ||
        existing.width !== this.shadowMapSize ||
        existing.height !== this.shadowMapSize
      ) {
        this.sunLight.shadow.map = this.acquireTargetForRender();
      }
      this.cacheMisses++;
      gl.depthMask(true);
      gl.clearDepth(1.0);
      gl.depthRange(0, 1);
      renderer.shadowMap.needsUpdate = true;
      return this.desiredShadowKey ?? 'uncached';
    }
    if (this.pendingShadowPass && this.shadowsWanted && hasBuildings && this.desiredShadowKey) {
      const key = this.desiredShadowKey;
      const cached = this.shadowCache.get(key);
      if (cached) {
        this.bindCachedShadow(key, cached);
        renderer.shadowMap.needsUpdate = false;
        return null;
      }
      this.cacheMisses++;
      this.sunLight.shadow.map = this.acquireTargetForRender();
      gl.depthMask(true);
      gl.clearDepth(1.0);
      gl.depthRange(0, 1);
      renderer.shadowMap.needsUpdate = true;
      return key;
    }
    renderer.shadowMap.needsUpdate = false;
    return null;
  }

  commitShadowPass(renderer: THREE.WebGLRenderer, cacheMissKey: string): void {
    renderer.shadowMap.needsUpdate = false;
    if (this.enableShadowCache) {
      const renderedTarget = this.sunLight.shadow.map;
      if (renderedTarget) {
        this.shadowCache.set(cacheMissKey, {
          target: renderedTarget,
          matrix: this.sunLight.shadow.matrix.clone(),
        });
        this.activeShadowKey = cacheMissKey;
      }
    }
    this.lastShadowRenderTime = performance.now();
    this.pendingShadowPass = false;
  }

  recoverShadowPassError(renderer: THREE.WebGLRenderer): void {
    renderer.shadowMap.needsUpdate = false;
    this.pendingShadowPass = false;
    const orphan = this.sunLight.shadow.map;
    if (orphan) {
      let inCache = false;
      for (const entry of this.shadowCache.values()) {
        if (entry.target === orphan) {
          inCache = true;
          break;
        }
      }
      if (!inCache) {
        disposeRenderTarget(orphan);
        this.sunLight.shadow.map = null;
        this.activeShadowKey = null;
      }
    }
  }
}
