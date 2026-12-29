import * as maplibregl from 'maplibre-gl';
import * as THREE from 'three';
import type {
  BuildingsTilePack,
  LatLon,
  RouteLoop,
} from '../../shared/types';
import {
  QUALITY_PRESETS,
  type MapQualityTier,
  type QualityPreset,
} from './mapQuality';
import {
  DEFAULT_PERF_DEBUG_OVERRIDES,
  perfTelemetry,
  type PerfDebugOverrides,
  type ShadowFilterMode,
} from './perfDebug';
import { ZOOM_3D_FULL, ZOOM_3D_MIN } from './tileMath';
import {
  extractProjectionMatrix,
  FloatingOrigin,
  smoothstep,
  type MapLibreRenderMatrix,
} from './sunEngine/coordinates';
import {
  applyAtmosphereEnvironment,
  createSharedSunUniforms,
  createSunMaterials,
  DAY_GROUND_COLOR,
  DAY_SKY_COLOR,
  SUNNY_SHADOW_OPACITY,
  type SunEnvironmentParams,
} from './sunEngine/materials';
import { WalkerCursor3D, type WalkerCursorState } from './sunEngine/walkerCursor';
import { RouteXrayOverlay } from './sunEngine/routeXray';
import { SHADOW_MAP_SIZE_DESKTOP, SolarShadowRig } from './sunEngine/shadowMapCache';
import { SkyViewMap } from './sunEngine/skyView';
import { GpuTilePool } from './sunEngine/tilePool';
import { createTreeArchetypeGeometries } from './sunEngine/treeArchetypes';

export type { SunEnvironmentParams } from './sunEngine/materials';

export interface WebGLSunLayer extends maplibregl.CustomLayerInterface {
  id: 'lezarde-webgl-sun';
  type: 'custom';
  renderingMode: '3d';
  setFocusArea: (center: LatLon, radiusMeters: number) => void;
  setCameraFocus: (center: LatLon, radiusMeters: number, zoom: number, settled?: boolean) => void;
  setQualityTier: (tier: MapQualityTier) => void;
  setPerfDebugOverrides: (overrides: PerfDebugOverrides) => void;
  setActiveRoute: (loop: RouteLoop | null) => void;
  setLiveWalkVisuals: (active: boolean) => void;
  setWalkerCursor: (cursor: WalkerCursorState | null) => void;
  upsertTile: (pack: BuildingsTilePack, url: string) => void;
  fetchAndUpsertTile: (tileKey: string, url: string, signal?: AbortSignal) => Promise<boolean>;
  hasTile: (tileKey: string) => boolean;
  setEnvironment: (params: SunEnvironmentParams) => void;
  /** `onlyIfTilesMoved`: skip the route / shadow / visibility refresh when no tile was re-aligned */
  refreshTerrainAlignment: (onlyIfTilesMoved?: boolean) => void;
}

export function createWebGLSunLayer(): WebGLSunLayer {
  const origin = new FloatingOrigin();
  const camera = new THREE.Camera();
  const scene = new THREE.Scene();

  // Ambient sky/ground hemisphere illumination
  const hemiLight = new THREE.HemisphereLight(DAY_SKY_COLOR.getHex(), DAY_GROUND_COLOR.getHex(), 1.8);
  hemiLight.position.set(0, 600, 0);
  scene.add(hemiLight);

  // Physical solar directional light (castShadow stays true permanently to avoid shader recompiles)
  const sunLight = new THREE.DirectionalLight(0xfff5dc, 2.65);
  sunLight.castShadow = true;
  sunLight.shadow.intensity = 1;
  sunLight.shadow.mapSize.set(SHADOW_MAP_SIZE_DESKTOP, SHADOW_MAP_SIZE_DESKTOP);
  sunLight.shadow.bias = -0.00035;
  sunLight.shadow.normalBias = 0.28;
  sunLight.shadow.radius = 2.05;
  sunLight.shadow.camera.near = 50;
  sunLight.shadow.camera.far = 5600;
  sunLight.shadow.camera.left = -1350;
  sunLight.shadow.camera.right = 1350;
  sunLight.shadow.camera.top = 1350;
  sunLight.shadow.camera.bottom = -1350;
  sunLight.shadow.camera.layers.enable(0);
  sunLight.shadow.camera.layers.enable(1);
  sunLight.shadow.camera.updateProjectionMatrix();
  scene.add(sunLight);
  scene.add(sunLight.target);

  const sharedUniforms = createSharedSunUniforms();
  const materials = createSunMaterials(sharedUniforms);
  const treeGeoms = createTreeArchetypeGeometries();
  const shadowRig = new SolarShadowRig(sunLight, sharedUniforms);
  const skyView = new SkyViewMap(sharedUniforms);
  let skyTimer: number | null = null;

  // Full-city atmospheric ground veil
  const veilGeometry = new THREE.PlaneGeometry(24000, 24000);
  veilGeometry.rotateX(-Math.PI / 2);
  const veilMesh = new THREE.Mesh(veilGeometry, materials.veilMaterial);
  veilMesh.position.set(0, 0.02, 0);
  veilMesh.visible = false;
  veilMesh.renderOrder = 0;
  veilMesh.frustumCulled = false;
  scene.add(veilMesh);

  // Flat shadow-receiving ground plane (used when region has no 3D relief)
  const shadowPlaneGeometry = new THREE.PlaneGeometry(1, 1);
  shadowPlaneGeometry.rotateX(-Math.PI / 2);
  const shadowPlane = new THREE.Mesh(shadowPlaneGeometry, materials.shadowPlaneMaterial);
  shadowPlane.position.set(0, 0.08, 0);
  shadowPlane.scale.set(1000, 1, 1000);
  shadowPlane.receiveShadow = true;
  shadowPlane.castShadow = false;
  shadowPlane.renderOrder = 3;
  shadowPlane.frustumCulled = false;
  scene.add(shadowPlane);

  // Orchestrator state
  let mapRef: maplibregl.Map | null = null;
  let renderer: THREE.WebGLRenderer | null = null;
  let canvasEl: HTMLCanvasElement | null = null;
  let isContextLost = false;
  let isCoarseDevice = false;
  let maxGlTexSize = 4096;
  let qualityTier: MapQualityTier = '3d-plus';
  let qualityPreset: QualityPreset = QUALITY_PRESETS['3d-plus'];
  let perfOverrides: PerfDebugOverrides = { ...DEFAULT_PERF_DEBUG_OVERRIDES };
  let currentEnv: SunEnvironmentParams | null = null;
  let liveWalkVisualsActive = false;
  let hasBuildings = false;
  let focusX = 0;
  let focusZ = 0;
  let activeCircleRadius = 2800;
  let baseVeilOpacity = 0;
  let lastSyncFocusX = Infinity;
  let lastSyncFocusZ = Infinity;
  let cachedCanvasHeight = 800;

  let activeGl: WebGLRenderingContext | null = null;
  let activePrevDepthRange: Float32Array | null = null;
  let mainPassStartTs = 0;
  /** Terrain state the cached shadow maps were rendered with */
  let shadowTerrainEnabled = false;

  // Optional WebGL2 GPU timer query state (only active when debug panel is expanded)
  interface DisjointTimerExt {
    TIME_ELAPSED_EXT: number;
    GPU_DISJOINT_EXT: number;
  }
  let gpuTimerGl2: WebGL2RenderingContext | null = null;
  let gpuTimerExt: DisjointTimerExt | null = null;
  const pendingGpuQueries: WebGLQuery[] = [];

  const clearPendingGpuQueries = (): void => {
    if (!gpuTimerGl2) {
      pendingGpuQueries.length = 0;
      return;
    }
    while (pendingGpuQueries.length > 0) {
      const q = pendingGpuQueries.pop();
      if (q) {
        try {
          gpuTimerGl2.deleteQuery(q);
        } catch {
          // ignore
        }
      }
    }
  };

  const pollGpuQueries = (): void => {
    if (!gpuTimerGl2 || !gpuTimerExt || pendingGpuQueries.length === 0) return;
    try {
      const disjoint = Boolean(gpuTimerGl2.getParameter(gpuTimerExt.GPU_DISJOINT_EXT));
      if (disjoint) {
        clearPendingGpuQueries();
        return;
      }
      while (pendingGpuQueries.length > 0) {
        const oldest = pendingGpuQueries[0];
        const available = Boolean(
          gpuTimerGl2.getQueryParameter(oldest, gpuTimerGl2.QUERY_RESULT_AVAILABLE)
        );
        if (!available) break;
        const ns = Number(gpuTimerGl2.getQueryParameter(oldest, gpuTimerGl2.QUERY_RESULT));
        gpuTimerGl2.deleteQuery(oldest);
        pendingGpuQueries.shift();
        if (Number.isFinite(ns) && ns >= 0) {
          perfTelemetry.recordGpuMs(ns / 1_000_000);
        }
      }
    } catch {
      clearPendingGpuQueries();
    }
  };

  const resolveShadowFilterType = (mode: ShadowFilterMode): THREE.ShadowMapType => {
    if (mode === 'basic') return THREE.BasicShadowMap;
    if (mode === 'pcf-soft') return THREE.PCFSoftShadowMap;
    return THREE.PCFShadowMap;
  };

  const resolveShadowMapSize = (): number => {
    const raw =
      perfOverrides.shadowMapSize === 'auto'
        ? isCoarseDevice
          ? qualityPreset.shadowMapSizeMobile
          : qualityPreset.shadowMapSizeDesktop
        : perfOverrides.shadowMapSize;
    return Math.min(maxGlTexSize, raw);
  };

  const resolveEffectiveRadius = (baseRadius: number): number =>
    perfOverrides.renderRadiusM === 'auto' ? baseRadius : perfOverrides.renderRadiusM;

  const isRoute3DActive = (): boolean =>
    qualityPreset.enable3D && perfOverrides.enable3DEngine && perfOverrides.enableRoute3D;

  // 0-triangle sentinel drawn first in the main pass (AFTER shadowMap.render finishes):
  // restores MapLibre's depthRange ONCE before buildings & opaque route render,
  // and marks the exact CPU timestamp boundary between shadowMap.render and main pass.
  const mainPassDepthSentinel = new THREE.Mesh(
    new THREE.BufferGeometry(),
    new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: false })
  );
  mainPassDepthSentinel.renderOrder = -100;
  mainPassDepthSentinel.castShadow = false;
  mainPassDepthSentinel.receiveShadow = false;
  mainPassDepthSentinel.frustumCulled = false;
  mainPassDepthSentinel.onBeforeRender = () => {
    mainPassStartTs = performance.now();
    if (activeGl && activePrevDepthRange) {
      activeGl.depthRange(activePrevDepthRange[0], activePrevDepthRange[1]);
    }
  };
  scene.add(mainPassDepthSentinel);

  const isTerrainEnabled = (): boolean => {
    if (perfOverrides.enableTerrain3D === false) return false;
    if (perfOverrides.enableTerrain3D === true) return Boolean(mapRef?.getTerrain());
    return qualityPreset.enableTerrain3D && Boolean(mapRef?.getTerrain());
  };

  const hasSunShadowOnGround = (): boolean =>
    perfOverrides.enableShadows &&
    shadowRig.shadowsWanted &&
    materials.shadowPlaneMaterial.opacity > 0.01;

  const isGroundShaded = (): boolean =>
    perfOverrides.enableShadowPlane &&
    (hasSunShadowOnGround() || (skyView.isReady && sharedUniforms.uSkyStrength.value > 0.01));

  const applySkyViewSize = (): void => {
    skyView.setSize(
      !perfOverrides.enableSkyView
        ? 0
        : isCoarseDevice
          ? qualityPreset.skyMapSizeMobile
          : qualityPreset.skyMapSizeDesktop
    );
  };

  const triggerRepaint = (): void => {
    mapRef?.triggerRepaint();
  };

  const tilePool = new GpuTilePool({
    scene,
    origin,
    sharedUniforms,
    materials,
    treeGeoms,
    shadowRig,
    getMap: () => mapRef,
    getQualityPreset: () => qualityPreset,
    isTerrainEnabled,
    isGroundShaded,
    getFocusXZ: () => [focusX, focusZ],
    getActiveCircleRadius: () => activeCircleRadius,
    rebaseOriginTo: (center) => {
      origin.updateFromOrigin(center.lat, center.lon);
      tilePool.rebaseInPlace(isTerrainEnabled());
      hasBuildings = tilePool.tilePool.size > 0;
      const [cx, cz] = origin.geoToSceneXZ(center.lat, center.lon);
      focusX = cx;
      focusZ = cz;
      sharedUniforms.uFadeCenter.value.set(focusX, focusZ);
      routeXray.rebuild(mapRef, isTerrainEnabled(), isRoute3DActive());
      refreshLiveWalkVisuals();
      shadowRig.shadowCenterX = focusX;
      shadowRig.shadowCenterZ = focusZ;
      shadowRig.invalidateKeepTargets();
      shadowRig.updateSunRigPosition();
      skyView.invalidate();
    },
    onTileCommitted: (hasVisual, hasTerrain) => {
      if (routeXray.needsTerrainRefresh) {
        routeXray.rebuild(mapRef, isTerrainEnabled(), isRoute3DActive());
      }
      tilePool.evictFarthestIfNeeded(focusX, focusZ);
      syncTileVisibilityAndGround();
      if (!hasVisual && !hasTerrain) return;
      if (hasVisual) {
        hasBuildings = true;
        skyView.markDirty();
      }
      if (!shadowRig.hasActiveMap() && currentEnv) {
        applyEnvironment(currentEnv);
      } else {
        triggerRepaint();
      }
    },
  });

  const routeXray = new RouteXrayOverlay(scene, materials, origin, (x, z) =>
    tilePool.sampleElevation(x, z)
  );
  const walkerCursor = new WalkerCursor3D(scene, sharedUniforms, origin, (x, z) =>
    tilePool.sampleElevation(x, z)
  );

  function refreshLiveWalkVisuals(): void {
    const liveShadowsOn =
      liveWalkVisualsActive &&
      shadowRig.shadowsWanted &&
      hasBuildings &&
      perfOverrides.enableShadows &&
      qualityPreset.enable3D;
    sharedUniforms.uPreviewLiveSun.value = liveShadowsOn ? 1.0 : 0.0;
    routeXray.setPreviewShadowActive(liveShadowsOn);
    const shadowScale = Math.min(1, materials.shadowPlaneMaterial.opacity / SUNNY_SHADOW_OPACITY);
    const sunActive = sharedUniforms.uSunActive.value > 0.05;
    walkerCursor.update(
      mapRef,
      isTerrainEnabled(),
      walkerCursor.getState(),
      liveShadowsOn,
      sunActive,
      shadowScale
    );
  }

  const handleResize = (): void => {
    if (mapRef) cachedCanvasHeight = mapRef.getCanvas().clientHeight || 800;
  };

  const handleContextLost = (e: Event): void => {
    e.preventDefault();
    isContextLost = true;
    clearPendingGpuQueries();
    shadowRig.dispose();
    skyView.releaseTargets();
  };

  const handleContextRestored = (): void => {
    isContextLost = false;
  };

  function syncTileVisibilityAndGround(): void {
    lastSyncFocusX = focusX;
    lastSyncFocusZ = focusZ;

    const terrainEnabled = isTerrainEnabled();
    sharedUniforms.uTerrainMix.value = terrainEnabled ? 1.0 : 0.0;
    const sunAltDeg = currentEnv?.sun.altitudeDeg ?? 45;

    const effRadius = resolveEffectiveRadius(activeCircleRadius);
    tilePool.syncVisibilityAndShadows(
      focusX,
      focusZ,
      effRadius,
      terrainEnabled,
      sunAltDeg
    );

    const usePerTileTerrainShadow = terrainEnabled && tilePool.regionHasRelief;
    const flatBaseY = terrainEnabled ? shadowRig.shadowCenterY : 0;
    shadowPlane.position.set(shadowRig.shadowCenterX, flatBaseY + 0.08, shadowRig.shadowCenterZ);
    veilMesh.position.set(shadowRig.shadowCenterX, flatBaseY + 0.02, shadowRig.shadowCenterZ);
    const groundExtent = shadowRig.shadowHalfSpan * 2.15;
    shadowPlane.scale.set(groundExtent, 1, groundExtent);
    shadowPlane.visible = !usePerTileTerrainShadow && hasBuildings && isGroundShaded();
  }

  function applyFadeUniforms(effRadius: number): void {
    sharedUniforms.uFadeStart.value = Math.max(380, effRadius * 0.72);
    sharedUniforms.uFadeEnd.value = Math.max(520, effRadius * 0.96);
    sharedUniforms.uEdgeFadeStart.value = Math.max(320, effRadius * 0.45);
    sharedUniforms.uEdgeFadeEnd.value = Math.max(460, effRadius * 0.72);
  }

  function applyPoolBudget(neededEstimate?: number): void {
    if (perfOverrides.maxTilePool !== 'auto') {
      tilePool.baseTilePoolSize = perfOverrides.maxTilePool;
      tilePool.maxTilePoolSize = perfOverrides.maxTilePool;
      return;
    }
    tilePool.baseTilePoolSize = Math.max(
      16,
      isCoarseDevice ? qualityPreset.poolSizeMobile : qualityPreset.poolSizeDesktop
    );
    const est = neededEstimate !== undefined ? neededEstimate + 14 : tilePool.baseTilePoolSize + 12;
    tilePool.maxTilePoolSize = Math.max(tilePool.baseTilePoolSize, Math.min(110, est));
  }

  function applyQualityTier(tier: MapQualityTier): void {
    const prevPreset = qualityPreset;
    qualityTier = tier;
    qualityPreset = QUALITY_PRESETS[tier];

    const targetShadowSize = resolveShadowMapSize();
    const targetShadowCache = isCoarseDevice
      ? qualityPreset.shadowCacheMobile
      : qualityPreset.shadowCacheDesktop;

    applyPoolBudget();
    applySkyViewSize();

    if (!qualityPreset.enable3D) {
      veilMesh.visible = false;
      shadowPlane.visible = false;
      routeXray.hide();
      triggerRepaint();
      return;
    }

    shadowRig.configureSize(targetShadowSize, targetShadowCache, hasBuildings);

    const tEnabled = isTerrainEnabled();
    sharedUniforms.uTerrainMix.value = tEnabled ? 1.0 : 0.0;

    tilePool.applyQualityTier(prevPreset, qualityPreset, tEnabled);

    shadowRig.shadowCenterY = tEnabled ? (tilePool.sampleElevation(focusX, focusZ) ?? 0) : 0;
    if (prevPreset.enableTerrain3D !== qualityPreset.enableTerrain3D) {
      shadowRig.invalidateKeepTargets();
      if (perfOverrides.enableShadows && shadowRig.shadowsWanted && hasBuildings) {
        shadowRig.pendingShadowPass = true;
      }
    }

    if (isRoute3DActive()) {
      routeXray.rebuild(mapRef, tEnabled, true);
    } else {
      routeXray.hide();
    }
    syncTileVisibilityAndGround();
    shadowRig.updateSunRigPosition();
    tilePool.evictFarthestIfNeeded(focusX, focusZ);
    triggerRepaint();
  }

  function applyPerfDebugOverrides(next: PerfDebugOverrides): void {
    const prev = perfOverrides;
    perfOverrides = next;

    sharedUniforms.uMicroCraft.value = next.enableMicroCraft ? 1.0 : 0.0;
    applySkyViewSize();
    shadowRig.enableShadowCache = next.enableShadowCache;
    shadowRig.shadowRadiusOverride = next.shadowRadiusM === 'auto' ? null : next.shadowRadiusM;

    if (renderer) {
      renderer.shadowMap.enabled = next.enableShadows;
      if (prev.shadowFilter !== next.shadowFilter) {
        renderer.shadowMap.type = resolveShadowFilterType(next.shadowFilter);
        shadowRig.dispose();
        materials.buildingsMaterialSolid.needsUpdate = true;
        materials.buildingsMaterialFade.needsUpdate = true;
        materials.canopyMaterial.needsUpdate = true;
        materials.shadowPlaneMaterial.needsUpdate = true;
        if (next.enableShadows && shadowRig.shadowsWanted && hasBuildings) {
          shadowRig.pendingShadowPass = true;
        }
      }
    }

    const targetShadowSize = resolveShadowMapSize();
    const targetShadowCache = isCoarseDevice
      ? qualityPreset.shadowCacheMobile
      : qualityPreset.shadowCacheDesktop;
    shadowRig.configureSize(targetShadowSize, targetShadowCache, hasBuildings);

    const effRadius = resolveEffectiveRadius(activeCircleRadius);
    if (prev.renderRadiusM !== next.renderRadiusM) {
      applyFadeUniforms(effRadius);
    }

    if (prev.shadowRadiusM !== next.shadowRadiusM || prev.renderRadiusM !== next.renderRadiusM) {
      const zoom = mapRef ? mapRef.getZoom() : 15.6;
      shadowRig.shadowHalfSpan = shadowRig.computeTargetShadowHalfSpan(
        effRadius,
        zoom,
        isCoarseDevice
      );
      shadowRig.invalidateKeepTargets();
      shadowRig.updateShadowCameraFrustum(effRadius);
      shadowRig.updateSunRigPosition();
    }

    const tEnabled = isTerrainEnabled();
    sharedUniforms.uTerrainMix.value = tEnabled ? 1.0 : 0.0;
    shadowRig.shadowCenterY = tEnabled ? (tilePool.sampleElevation(focusX, focusZ) ?? 0) : 0;

    applyPoolBudget();
    tilePool.applyDebugOverrides(next, qualityPreset, tEnabled);
    tilePool.evictFarthestIfNeeded(focusX, focusZ);

    const shadowInvalidated =
      prev.enableShadows !== next.enableShadows ||
      prev.enableShadowCache !== next.enableShadowCache ||
      prev.bldgCastShadow !== next.bldgCastShadow ||
      prev.treeCastShadow !== next.treeCastShadow ||
      prev.terrainCastShadow !== next.terrainCastShadow ||
      prev.enableBuildings !== next.enableBuildings ||
      prev.enableTrees !== next.enableTrees ||
      prev.treeDensity !== next.treeDensity ||
      prev.enableTerrain3D !== next.enableTerrain3D ||
      prev.shadowRadiusM !== next.shadowRadiusM;

    if (shadowInvalidated && next.enableShadows && shadowRig.shadowsWanted && hasBuildings) {
      shadowRig.invalidateKeepTargets();
      shadowRig.pendingShadowPass = true;
    }

    if (isRoute3DActive()) {
      if (
        prev.enableRoute3D !== next.enableRoute3D ||
        prev.enable3DEngine !== next.enable3DEngine ||
        prev.enableTerrain3D !== next.enableTerrain3D
      ) {
        routeXray.rebuild(mapRef, tEnabled, true);
      }
    } else {
      routeXray.hide();
    }

    syncTileVisibilityAndGround();
    shadowRig.updateSunRigPosition();
    triggerRepaint();
  }

  function setCameraFocus(
    center: LatLon,
    radiusMeters: number,
    zoom: number,
    settled = true
  ): void {
    let rebased = false;
    if (!origin.hasOrigin) {
      origin.updateFromOrigin(center.lat, center.lon);
      rebased = true;
    } else if (origin.distanceFromAnchorMeters(center.lat, center.lon) > 4_500) {
      origin.updateFromOrigin(center.lat, center.lon);
      tilePool.rebaseInPlace(isTerrainEnabled());
      hasBuildings = tilePool.tilePool.size > 0;
      routeXray.rebuild(mapRef, isTerrainEnabled(), isRoute3DActive());
      shadowRig.invalidateKeepTargets();
      skyView.invalidate();
      rebased = true;
    }

    const [cx, cz] = origin.geoToSceneXZ(center.lat, center.lon);
    focusX = cx;
    focusZ = cz;
    activeCircleRadius = radiusMeters;
    const effRadius = resolveEffectiveRadius(radiusMeters);

    sharedUniforms.uFadeCenter.value.set(focusX, focusZ);
    applyFadeUniforms(effRadius);

    const targetHalfSpan = shadowRig.computeTargetShadowHalfSpan(effRadius, zoom, isCoarseDevice);
    const shadowShift = Math.hypot(
      focusX - shadowRig.shadowCenterX,
      focusZ - shadowRig.shadowCenterZ
    );
    const liveDeadzone = shadowRig.shadowHalfSpan * 0.42;
    const needsShadowAnchorUpdate =
      rebased ||
      Math.abs(targetHalfSpan - shadowRig.shadowHalfSpan) > 40 ||
      shadowShift > liveDeadzone ||
      (settled && shadowShift > 180);

    if (needsShadowAnchorUpdate) {
      shadowRig.shadowHalfSpan = targetHalfSpan;
      shadowRig.shadowCenterX = focusX;
      shadowRig.shadowCenterY = isTerrainEnabled()
        ? (tilePool.sampleElevation(focusX, focusZ) ?? 0)
        : 0;
      shadowRig.shadowCenterZ = focusZ;
      shadowRig.invalidateKeepTargets();
      shadowRig.updateShadowCameraFrustum(effRadius);
      shadowRig.updateSunRigPosition();
      if (perfOverrides.enableShadows && shadowRig.shadowsWanted && hasBuildings) {
        shadowRig.pendingShadowPass = true;
      }
    }

    veilMesh.position.set(focusX, shadowRig.shadowCenterY + 0.02, focusZ);

    const syncShift = Math.hypot(focusX - lastSyncFocusX, focusZ - lastSyncFocusZ);
    if (settled || rebased || needsShadowAnchorUpdate || syncShift > 60) {
      const tileSideMeters = Math.max(
        250,
        1222.992 * Math.max(0.12, Math.cos((center.lat * Math.PI) / 180))
      );
      const neededTileEstimate = Math.ceil(
        (Math.PI * (effRadius + tileSideMeters * 0.72) ** 2) / (tileSideMeters * tileSideMeters)
      );
      applyPoolBudget(neededTileEstimate);
      syncTileVisibilityAndGround();
      if (settled || rebased) {
        tilePool.evictFarthestIfNeeded(focusX, focusZ);
      }
    }

    if (rebased && currentEnv) {
      applyEnvironment(currentEnv);
    } else if (settled || needsShadowAnchorUpdate) {
      triggerRepaint();
    }
  }

  function applyEnvironment(params: SunEnvironmentParams): void {
    // Crowns drawn in the cached shadow maps depend on the foliage
    if (currentEnv && currentEnv.leafAmount !== params.leafAmount) shadowRig.invalidateKeepTargets();
    currentEnv = params;
    const atm = applyAtmosphereEnvironment(params, sharedUniforms, materials, hemiLight, sunLight);
    shadowRig.setLightDirection(atm.lightDir[0], atm.lightDir[1], atm.lightDir[2]);
    shadowRig.shadowsWanted = atm.shadowsWanted;
    baseVeilOpacity = atm.baseVeilOpacity;
    veilMesh.visible = materials.veilMaterial.opacity > 0.005;

    syncTileVisibilityAndGround();
    refreshLiveWalkVisuals();
    shadowRig.updateSunRigPosition();
    shadowRig.requestShadowForSun(params.sun, hasBuildings, triggerRepaint);
  }

  return {
    id: 'lezarde-webgl-sun',
    type: 'custom',
    renderingMode: '3d',

    onAdd(map, gl) {
      mapRef = map;
      isContextLost = gl.isContextLost();
      canvasEl = map.getCanvas();
      canvasEl.addEventListener('webglcontextlost', handleContextLost);
      canvasEl.addEventListener('webglcontextrestored', handleContextRestored);

      renderer = new THREE.WebGLRenderer({ canvas: canvasEl, context: gl, antialias: true });
      renderer.autoClear = false;
      renderer.setPixelRatio(1);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.NeutralToneMapping;
      renderer.toneMappingExposure = 1.04;
      renderer.shadowMap.enabled = perfOverrides.enableShadows;
      renderer.shadowMap.type = resolveShadowFilterType(perfOverrides.shadowFilter);
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = false;

      // Capture GPU renderer name & optional WebGL2 disjoint timer query extension
      try {
        const dbgInfo = gl.getExtension('WEBGL_debug_renderer_info');
        const gpuName = dbgInfo
          ? String(gl.getParameter(dbgInfo.UNMASKED_RENDERER_WEBGL) ?? '')
          : String(gl.getParameter(gl.RENDERER) ?? '');
        if (gpuName) perfTelemetry.setGlRenderer(gpuName);
      } catch {
        // ignore
      }
      try {
        if (typeof (gl as WebGL2RenderingContext).createQuery === 'function') {
          const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as DisjointTimerExt | null;
          if (ext) {
            gpuTimerGl2 = gl as WebGL2RenderingContext;
            gpuTimerExt = ext;
          }
        }
      } catch {
        gpuTimerGl2 = null;
        gpuTimerExt = null;
      }

      maxGlTexSize = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 2048;
      isCoarseDevice =
        typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
      cachedCanvasHeight = canvasEl.clientHeight || 800;
      map.on('resize', handleResize);
      const hwCores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
      tilePool.initWorkers(isCoarseDevice || hwCores < 4 ? 1 : 2);

      applyQualityTier(qualityTier);
      shadowRig.updateSunRigPosition();
      if (currentEnv) applyEnvironment(currentEnv);
      else map.triggerRepaint();
    },

    render(gl, options) {
      if (!renderer || !origin.hasOrigin || isContextLost || gl.isContextLost()) return;
      const telemetryOn = perfTelemetry.isActive();
      const zoom = mapRef ? mapRef.getZoom() : 15.6;
      const pitch = mapRef ? mapRef.getPitch() : 0;
      const canvasW = canvasEl ? canvasEl.width : 0;
      const canvasH = canvasEl ? canvasEl.height : 0;
      const effectiveDpr =
        canvasEl && canvasEl.clientWidth > 0 ? canvasEl.width / canvasEl.clientWidth : 1;

      if (!qualityPreset.enable3D || !perfOverrides.enable3DEngine) {
        if (telemetryOn) {
          perfTelemetry.recordThreeFrame({
            totalMs: 0,
            shadowMs: 0,
            cullMs: 0,
            mainMs: 0,
            drawCalls: 0,
            triangles: 0,
            programs: renderer.info.programs?.length ?? 0,
            geometries: renderer.info.memory.geometries,
            textures: renderer.info.memory.textures,
            tilesLoaded: tilePool.tilePool.size,
            tilesVisible: 0,
            tilesInShadow: 0,
            bldgMeshesVisible: 0,
            treeMeshesVisible: 0,
            treeShadowMeshesVisible: 0,
            terrainMeshesVisible: 0,
            shadowMapSize: shadowRig.shadowMapSize,
            shadowCacheHits: shadowRig.cacheHits,
            shadowCacheMisses: shadowRig.cacheMisses,
            shadowCacheEntries: shadowRig.getCacheEntryCount(),
            canvasWidth: canvasW,
            canvasHeight: canvasH,
            effectiveDpr,
            terrainActive: Boolean(mapRef?.getTerrain()),
            qualityTier,
            zoom,
            pitch,
          });
        }
        return;
      }

      const tTotalStart = telemetryOn ? performance.now() : 0;
      const zoomFade = smoothstep(ZOOM_3D_MIN, ZOOM_3D_FULL, zoom);
      sharedUniforms.uZoom.value = zoom;
      sharedUniforms.uZoomClose.value = smoothstep(14.1, 15.6, zoom);
      sharedUniforms.uZoomFade.value = zoomFade;
      if (zoomFade <= 0.001) return;

      materials.veilMaterial.opacity = baseVeilOpacity * zoomFade;
      veilMesh.visible = materials.veilMaterial.opacity > 0.004;

      const terrainEnabled = isTerrainEnabled();
      sharedUniforms.uTerrainMix.value = terrainEnabled ? 1.0 : 0.0;

      if (mapRef) {
        const baseMetersPerPx = origin.updateCameraWorldPose(
          mapRef,
          zoom,
          cachedCanvasHeight,
          terrainEnabled,
          shadowRig.shadowCenterY,
          sharedUniforms.uCameraWorldPos.value
        );
        // Mirror MapLibre's zoom-adaptive route width (exponential 1.35: z13=4.0, z15.6=6.2, z18=10.0)
        const base = 1.35;
        let widthPxAtZoom = 6.2;
        if (zoom <= 13) {
          widthPxAtZoom = 4.0;
        } else if (zoom < 15.6) {
          const t = (Math.pow(base, zoom - 13) - 1) / (Math.pow(base, 15.6 - 13) - 1);
          widthPxAtZoom = 4.0 + (6.2 - 4.0) * t;
        } else if (zoom < 18) {
          const t = (Math.pow(base, zoom - 15.6) - 1) / (Math.pow(base, 18 - 15.6) - 1);
          widthPxAtZoom = 6.2 + (10.0 - 6.2) * t;
        } else {
          widthPxAtZoom = 10.0;
        }
        sharedUniforms.uRouteMetersPerPx.value = baseMetersPerPx * (widthPxAtZoom / 6.2);
      }

      const rawMatrix = extractProjectionMatrix(options as unknown as MapLibreRenderMatrix);
      if (!rawMatrix) return;
      origin.updateCameraProjection(camera, rawMatrix, options, zoom);

      const nowPerf = tilePool.animatingReveal ? performance.now() : 0;
      const { stillAnimating, anyShadowTileFinishedReveal } = tilePool.animateReveals(nowPerf);
      if (
        anyShadowTileFinishedReveal &&
        perfOverrides.enableShadows &&
        shadowRig.shadowsWanted &&
        hasBuildings
      ) {
        shadowRig.scheduleStreamShadowRefresh(hasBuildings, triggerRepaint);
      }

      const showTerrainBase = terrainEnabled && tilePool.regionHasRelief && isGroundShaded();

      const tCullStart = telemetryOn ? performance.now() : 0;
      const tileStats = tilePool.cullForCamera(
        camera.projectionMatrix.elements,
        terrainEnabled,
        showTerrainBase,
        nowPerf
      );
      const cullMs = telemetryOn ? performance.now() - tCullStart : 0;

      // Save MapLibre GL state before handing control to Three.js
      const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const prevViewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
      const prevDepthRange = gl.getParameter(gl.DEPTH_RANGE) as Float32Array;
      const prevDepthFunc = gl.getParameter(gl.DEPTH_FUNC) as number;
      const prevScissorTest = gl.isEnabled(gl.SCISSOR_TEST);
      const prevPolygonOffset = gl.isEnabled(gl.POLYGON_OFFSET_FILL);
      const prevStencilTest = gl.isEnabled(gl.STENCIL_TEST);

      // Poll completed GPU timer queries and optionally start one for this Three.js pass
      let activeGpuQuery: WebGLQuery | null = null;
      if (gpuTimerGl2 && gpuTimerExt) {
        pollGpuQueries();
        if (perfTelemetry.isGpuTimingWanted() && pendingGpuQueries.length < 4) {
          try {
            const q = gpuTimerGl2.createQuery();
            if (q) {
              gpuTimerGl2.beginQuery(gpuTimerExt.TIME_ELAPSED_EXT, q);
              activeGpuQuery = q;
            }
          } catch {
            activeGpuQuery = null;
          }
        }
      }

      renderer.resetState();
      activeGl = gl;
      activePrevDepthRange = prevDepthRange;
      mainPassStartTs = 0;

      let cacheMissKey: string | null = null;
      let shadowMs = 0;
      let mainMs = 0;
      try {
        if (hasBuildings) {
          const wasReady = skyView.isReady;
          const retryMs = skyView.update(
            renderer,
            gl,
            scene,
            focusX,
            focusZ,
            shadowRig.shadowHalfSpan,
            (render) => tilePool.withAllBuildings(render)
          );
          if (retryMs !== null && skyTimer === null) {
            skyTimer = window.setTimeout(() => {
              skyTimer = null;
              triggerRepaint();
            }, retryMs + 5);
          }
          if (!wasReady && skyView.isReady) {
            syncTileVisibilityAndGround();
            triggerRepaint();
          }
        }

        cacheMissKey = perfOverrides.enableShadows
          ? shadowRig.prepareShadowPass(gl, renderer, hasBuildings)
          : null;
        if (!perfOverrides.enableShadows) {
          renderer.shadowMap.needsUpdate = false;
        }

        gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
        gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
        if (cacheMissKey === null) {
          gl.depthRange(prevDepthRange[0], prevDepthRange[1]);
        }
        renderer.setViewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);

        const tRenderStart = telemetryOn ? performance.now() : 0;
        renderer.render(scene, camera);
        const tRenderEnd = telemetryOn ? performance.now() : 0;

        if (telemetryOn) {
          if (cacheMissKey !== null && mainPassStartTs >= tRenderStart) {
            shadowMs = mainPassStartTs - tRenderStart;
            mainMs = tRenderEnd - mainPassStartTs;
          } else {
            shadowMs = 0;
            mainMs = tRenderEnd - tRenderStart;
          }
        }

        if (cacheMissKey !== null) {
          shadowRig.commitShadowPass(renderer, cacheMissKey);
        }
      } catch (err) {
        shadowRig.recoverShadowPassError(renderer);
        console.error('[Lézarde WebGL] render failed:', err);
      } finally {
        if (activeGpuQuery && gpuTimerGl2 && gpuTimerExt) {
          try {
            gpuTimerGl2.endQuery(gpuTimerExt.TIME_ELAPSED_EXT);
            pendingGpuQueries.push(activeGpuQuery);
          } catch {
            try {
              gpuTimerGl2.deleteQuery(activeGpuQuery);
            } catch {
              // ignore
            }
          }
        }
        activeGl = null;
        activePrevDepthRange = null;
      }

      // Restore MapLibre framebuffer, viewport, depthRange, depthFunc, masks, scissor, and stencil cleanly
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      gl.depthRange(prevDepthRange[0], prevDepthRange[1]);
      gl.depthFunc(prevDepthFunc);
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      if (prevScissorTest) gl.enable(gl.SCISSOR_TEST);
      else gl.disable(gl.SCISSOR_TEST);
      if (prevPolygonOffset) gl.enable(gl.POLYGON_OFFSET_FILL);
      else gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.stencilMask(0xff);
      gl.stencilFunc(gl.ALWAYS, 0, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      if (prevStencilTest) gl.enable(gl.STENCIL_TEST);
      else gl.disable(gl.STENCIL_TEST);

      if (telemetryOn) {
        const totalMs = performance.now() - tTotalStart;
        perfTelemetry.recordThreeFrame({
          totalMs,
          shadowMs,
          cullMs,
          mainMs,
          drawCalls: renderer.info.render.calls,
          triangles: renderer.info.render.triangles,
          programs: renderer.info.programs?.length ?? 0,
          geometries: renderer.info.memory.geometries,
          textures: renderer.info.memory.textures,
          ...tileStats,
          shadowMapSize: shadowRig.shadowMapSize,
          shadowCacheHits: shadowRig.cacheHits,
          shadowCacheMisses: shadowRig.cacheMisses,
          shadowCacheEntries: shadowRig.getCacheEntryCount(),
          canvasWidth: canvasW,
          canvasHeight: canvasH,
          effectiveDpr,
          terrainActive: Boolean(mapRef?.getTerrain()),
          qualityTier,
          zoom,
          pitch,
        });
      }

      if (stillAnimating) triggerRepaint();
    },

    onRemove() {
      mapRef?.off('resize', handleResize);
      canvasEl?.removeEventListener('webglcontextlost', handleContextLost);
      canvasEl?.removeEventListener('webglcontextrestored', handleContextRestored);
      canvasEl = null;
      isContextLost = false;
      clearPendingGpuQueries();
      gpuTimerGl2 = null;
      gpuTimerExt = null;
      tilePool.disposeWorkers();
      shadowRig.dispose();
      if (skyTimer !== null) window.clearTimeout(skyTimer);
      skyTimer = null;

      try {
        tilePool.disposeAllTiles();
        mainPassDepthSentinel.geometry.dispose();
        (mainPassDepthSentinel.material as THREE.Material).dispose();
        routeXray.dispose();
        walkerCursor.dispose();
        treeGeoms.dispose();
        skyView.dispose();
        materials.dispose();
        shadowPlaneGeometry.dispose();
        veilGeometry.dispose();
        renderer?.dispose();
      } catch {
        // Context may already be lost on iOS backgrounding
      }
      renderer = null;
      mapRef = null;
    },

    setFocusArea(center, radiusMeters) {
      setCameraFocus(center, radiusMeters, mapRef ? mapRef.getZoom() : 15.6, true);
    },

    setCameraFocus(center, radiusMeters, zoom, settled) {
      setCameraFocus(center, radiusMeters, zoom, settled);
    },

    setQualityTier(tier) {
      applyQualityTier(tier);
    },

    setPerfDebugOverrides(overrides) {
      applyPerfDebugOverrides(overrides);
    },

    setActiveRoute(loop) {
      routeXray.setActiveRoute(loop);
      routeXray.rebuild(mapRef, isTerrainEnabled(), isRoute3DActive());
      refreshLiveWalkVisuals();
      triggerRepaint();
    },

    setLiveWalkVisuals(active) {
      liveWalkVisualsActive = active;
      refreshLiveWalkVisuals();
      triggerRepaint();
    },

    setWalkerCursor(cursor) {
      const liveShadowsOn =
        liveWalkVisualsActive &&
        shadowRig.shadowsWanted &&
        hasBuildings &&
        perfOverrides.enableShadows &&
        qualityPreset.enable3D;
      const shadowScale = Math.min(1, materials.shadowPlaneMaterial.opacity / SUNNY_SHADOW_OPACITY);
      const sunActive = sharedUniforms.uSunActive.value > 0.05;
      walkerCursor.update(
        mapRef,
        isTerrainEnabled(),
        cursor,
        liveShadowsOn,
        sunActive,
        shadowScale
      );
      triggerRepaint();
    },

    upsertTile(pack, url) {
      tilePool.upsertTile(pack, url);
    },

    fetchAndUpsertTile(tileKey, url, signal) {
      return tilePool.fetchAndUpsertTile(tileKey, url, signal);
    },

    hasTile(tileKey) {
      return tilePool.hasTile(tileKey);
    },

    setEnvironment(params) {
      applyEnvironment(params);
    },

    refreshTerrainAlignment(onlyIfTilesMoved = false) {
      const terrainEnabled = isTerrainEnabled();
      sharedUniforms.uTerrainMix.value = terrainEnabled ? 1.0 : 0.0;
      const tilesMoved = tilePool.alignTileDatumsToMapTerrain(mapRef, terrainEnabled);
      if (onlyIfTilesMoved && !tilesMoved) return;
      shadowRig.shadowCenterY = terrainEnabled ? (tilePool.sampleElevation(focusX, focusZ) ?? 0) : 0;
      if (tilesMoved || terrainEnabled !== shadowTerrainEnabled) {
        // Tiles just moved vertically: shadow maps rendered before that are all stale
        shadowTerrainEnabled = terrainEnabled;
        shadowRig.invalidateKeepTargets();
        if (perfOverrides.enableShadows && shadowRig.shadowsWanted && hasBuildings) {
          shadowRig.pendingShadowPass = true;
        }
      }
      if (isRoute3DActive()) {
        routeXray.rebuild(mapRef, terrainEnabled, true);
      } else {
        routeXray.hide();
      }
      refreshLiveWalkVisuals();
      syncTileVisibilityAndGround();
      shadowRig.updateSunRigPosition();
      triggerRepaint();
    },
  };
}
