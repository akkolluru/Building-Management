export const PWA_CLEAR_CACHES_MESSAGE = { type: 'CLEAR_CACHES' } as const;

interface MinimalCacheStorage {
  keys(): Promise<string[]>;
  delete(cacheName: string): Promise<boolean>;
}

interface MinimalServiceWorkerController {
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

interface MinimalServiceWorkerRegistration {
  unregister(): Promise<boolean>;
}

interface MinimalServiceWorkerContainer {
  controller: MinimalServiceWorkerController | null;
  getRegistrations?: () => Promise<readonly MinimalServiceWorkerRegistration[]>;
}

interface ClearPwaCachesDeps {
  cacheStorage?: MinimalCacheStorage | null;
  swController?: MinimalServiceWorkerController | null;
  swContainer?: MinimalServiceWorkerContainer | null;
}

/**
 * Purges all PWA Cache Storage entries via both the active Service Worker controller
 * (`CLEAR_CACHES` message) and direct `caches.delete()` calls as defense-in-depth,
 * then unregisters Service Worker registrations so the post-sign-out `/login` navigation
 * does not immediately re-populate Cache Storage.
 * Never throws so sign-out cannot be blocked by browser privacy modes or unsupported APIs.
 */
export async function clearPwaCaches(deps?: ClearPwaCachesDeps): Promise<number> {
  const swContainer =
    deps?.swContainer !== undefined
      ? deps.swContainer
      : typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : null;

  const swController =
    deps?.swController !== undefined ? deps.swController : (swContainer?.controller ?? null);

  if (swController) {
    try {
      swController.postMessage(PWA_CLEAR_CACHES_MESSAGE);
    } catch {
      // Best-effort SW notification; direct Cache Storage purge below is authoritative.
    }
  }

  if (swContainer && typeof swContainer.getRegistrations === 'function') {
    try {
      const registrations = await swContainer.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
    } catch {
      // Non-fatal: continue to delete Cache Storage directly.
    }
  }

  const cacheStorage =
    deps?.cacheStorage !== undefined
      ? deps.cacheStorage
      : typeof globalThis !== 'undefined' && 'caches' in globalThis
        ? globalThis.caches
        : null;

  if (!cacheStorage) {
    return 0;
  }

  try {
    const keys = await cacheStorage.keys();
    const results = await Promise.all(keys.map((key) => cacheStorage.delete(key)));
    return results.filter(Boolean).length;
  } catch {
    return 0;
  }
}
