import { registerSW } from 'virtual:pwa-register';

/** Shorter absences (copying an address, reading a message) must not cost the user their route. */
const AWAY_BEFORE_RELOAD_MS = 5 * 60_000;

let isWalkActive = false;
let isUpdateReady = false;
/** True once the user has touched the app since launch, or since coming back from a long absence. */
let isInUse = false;
let hiddenAt: number | null = null;
let registration: ServiceWorkerRegistration | undefined;
let reloadWithUpdate: (() => Promise<void>) | null = null;

/** A reload drops the destination, the chosen time and the selected route: only do it when nobody is using them. */
function applyUpdateIfIdle(): void {
  if (!isUpdateReady || isWalkActive || isInUse) return;
  isUpdateReady = false;
  void reloadWithUpdate?.();
}

function handleVisibilityChange(): void {
  if (document.visibilityState !== 'visible') {
    hiddenAt = Date.now();
    return;
  }
  if (hiddenAt !== null && Date.now() - hiddenAt >= AWAY_BEFORE_RELOAD_MS) isInUse = false;
  hiddenAt = null;
  applyUpdateIfIdle();
  // Browsers only look for a new version on page load, which a resumed PWA never does
  registration?.update().catch(() => {
    // Offline: the next return to the app checks again
  });
}

function markInUse(): void {
  isInUse = true;
}

/**
 * Registers the PWA Service Worker and looks for a new version at launch and on every return to the app.
 * An update applies by itself when the app is idle, otherwise after the next long absence or launch.
 */
export function initPwaUpdater(): void {
  reloadWithUpdate = registerSW({
    immediate: true,
    onRegisteredSW(_url, reg) {
      registration = reg;
    },
    onNeedRefresh() {
      isUpdateReady = true;
      applyUpdateIfIdle();
    },
  });
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pointerdown', markInUse, { capture: true, passive: true });
  window.addEventListener('keydown', markInUse, { capture: true });
}

export function setWalkActiveForPwa(active: boolean): void {
  isWalkActive = active;
}
