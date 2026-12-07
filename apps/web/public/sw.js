/* eslint-disable no-restricted-globals */
/**
 * Apartment Maintenance Ledger — Static-Shell-Only Service Worker (WEB-03)
 *
 * STRICT SECURITY INVARIANT:
 * - ONLY caches the explicit static shell allowlist and same-origin immutable `/_next/static/*` assets.
 * - NEVER caches or intercepts HTML documents / navigations, cross-origin requests (Supabase / Google),
 *   `/api/*`, `/auth/*`, `/rest/*`, `/storage/*`, or non-GET requests.
 * - Purges all caches immediately on `{ type: 'CLEAR_CACHES' }` message (invoked during Sign Out).
 */

const STATIC_CACHE = 'apt-ledger-static-v1';

const STATIC_SHELL_ALLOWLIST = new Set([
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
]);

const FORBIDDEN_PATH_PREFIXES = ['/api/', '/auth/', '/rest/', '/storage/'];

function isCacheableStaticRequest(request) {
  if (request.method !== 'GET') {
    return false;
  }

  // Strictly network-only for all HTML documents, page navigations, and Next.js RSC payloads.
  if (request.mode === 'navigate' || request.destination === 'document') {
    return false;
  }

  const acceptHeader = (request.headers.get('accept') || '').toLowerCase();
  if (acceptHeader.includes('text/html') || acceptHeader.includes('text/x-component')) {
    return false;
  }

  if (request.headers.get('rsc') === '1') {
    return false;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }

  if (url.searchParams.has('_rsc')) {
    return false;
  }

  // Strictly network-only for all cross-origin requests (Supabase, Google OAuth, etc.).
  if (url.origin !== self.location.origin) {
    return false;
  }

  for (const prefix of FORBIDDEN_PATH_PREFIXES) {
    if (url.pathname.startsWith(prefix)) {
      return false;
    }
  }

  if (STATIC_SHELL_ALLOWLIST.has(url.pathname)) {
    return url.search === '';
  }

  return url.pathname.startsWith('/_next/static/');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => cache.addAll(Array.from(STATIC_SHELL_ALLOWLIST)))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.map((key) => (key === STATIC_CACHE ? Promise.resolve(false) : caches.delete(key))),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_CACHES') {
    const clearPromise = caches
      .keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ cleared: true });
        }
      });

    event.waitUntil(clearPromise);
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!isCacheableStaticRequest(request)) {
    return;
  }

  event.respondWith(
    caches.open(STATIC_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) {
        return cached;
      }

      const networkResponse = await fetch(request);
      const cacheControl = (networkResponse.headers.get('cache-control') || '').toLowerCase();
      if (
        networkResponse.status === 200 &&
        networkResponse.type === 'basic' &&
        !cacheControl.includes('no-store')
      ) {
        cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    }),
  );
});
