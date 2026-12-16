import { registerSW } from 'virtual:pwa-register';

let isWalkActive = false;
let pendingUpdate = false;
let triggerSwUpdate: ((reloadPage?: boolean) => Promise<void>) | null = null;

/**
 * Registers the PWA Service Worker so updates apply automatically when idle,
 * but never force-reload the page mid-walk (walkingLoop !== null).
 */
export function initPwaUpdater(): void {
  triggerSwUpdate = registerSW({
    immediate: true,
    onNeedRefresh() {
      if (isWalkActive) {
        pendingUpdate = true;
        return;
      }
      pendingUpdate = false;
      void triggerSwUpdate?.(true);
    },
  });
}

export function setWalkActiveForPwa(active: boolean): void {
  isWalkActive = active;
  if (!active && pendingUpdate) {
    pendingUpdate = false;
    void triggerSwUpdate?.(true);
  }
}
