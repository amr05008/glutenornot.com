/**
 * Service Worker for GlutenOrNot PWA
 * Handles caching and offline fallback
 */

// Bump on any change to precached assets so returning PWA users get the new
// files instead of stale cache (e.g. the V2 redesign). v3: V2 "Clinic" redesign.
// v4: ship the api.js that sends the X-Client header (PostHog platform split).
// v5: api.js surfaces the backend's distinct 503 message + retryable hint.
// v6: api.js timeout 30s → 60s to match mobile (pre-release review 2026-07-27 #6).
// v7: privacy policy discloses app_version + model. NB this file is not in
// PRECACHE_FILES — the fetch handler is cache-first and runtime-caches every
// same-origin page, so a visited policy is pinned until CACHE_NAME changes.
// Any user-facing HTML edit needs this bump, not just the precached assets.
// v8: privacy policy discloses the barcode-recovery funnel events + flow ID.
// v9: privacy policy discloses the review_prompt event (rating ask / write-review tap).
// v10: privacy policy discloses the barcode flow + databases, the missed-barcode log
//      line, Vercel serving both apps, and the gf-claim / cut-off-list event fields.
// v11: privacy policy discloses caution_reason (which kind of reason a caution gave);
//      the verdict legend in index.html describes decision 006.
// v12: privacy policy discloses TypeSafe's Jev (barcode fast first check, ingredient
//      text only), the engine/fast-path scan fields and the engine_audit event (decision 007).
// v15: privacy policy discloses claude_speed (whether the analysis ran in Claude's
//      faster mode, decision 010).
// v16: privacy policy discloses the weekly return-visit identifier (PR #66) and that an
//      empty product record is looked up in other databases (USDA fall-through).
const CACHE_NAME = 'glutenornot-v16';

// Files to cache for offline use
const PRECACHE_FILES = [
  '/',
  '/index.html',
  '/manifest.json',
  '/css/styles.css',
  '/js/app.js',
  '/js/ui.js',
  '/js/camera.js',
  '/js/api.js',
  '/js/config.js'
];

/**
 * Install event - precache static assets
 */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => {
        console.log('Precaching app shell');
        return cache.addAll(PRECACHE_FILES);
      })
      .then(() => {
        // Activate immediately
        return self.skipWaiting();
      })
  );
});

/**
 * Activate event - clean up old caches
 */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((cacheNames) => {
        return Promise.all(
          cacheNames
            .filter((name) => name !== CACHE_NAME)
            .map((name) => caches.delete(name))
        );
      })
      .then(() => {
        // Take control of all pages immediately
        return self.clients.claim();
      })
  );
});

/**
 * Fetch event - serve from cache, fallback to network
 */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip cross-origin requests
  if (url.origin !== location.origin) {
    return;
  }

  // API calls - network only (don't cache)
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(request).catch(() => {
        return new Response(
          JSON.stringify({
            error: 'Offline',
            message: "You're offline. Connect to scan labels."
          }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json' }
          }
        );
      })
    );
    return;
  }

  // Static assets - cache first, fallback to network
  event.respondWith(
    caches.match(request)
      .then((cachedResponse) => {
        if (cachedResponse) {
          return cachedResponse;
        }

        return fetch(request)
          .then((response) => {
            // Don't cache non-successful responses
            if (!response || response.status !== 200 || response.type !== 'basic') {
              return response;
            }

            // Clone the response as it can only be consumed once
            const responseToCache = response.clone();

            caches.open(CACHE_NAME)
              .then((cache) => {
                cache.put(request, responseToCache);
              });

            return response;
          })
          .catch(() => {
            // Return the cached index.html for navigation requests
            if (request.mode === 'navigate') {
              return caches.match('/index.html');
            }
            return null;
          });
      })
  );
});
