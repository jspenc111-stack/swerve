// Swerve service worker: makes the game work offline.
//
// Strategy: NETWORK FIRST. When online, every file is fetched fresh from the
// site (so updates arrive right away) and a copy is saved. When offline, the
// saved copy is used. Do not switch this to cache-first.
// On a weak connection the network gets 3 seconds to answer before the saved
// copy is used, so the game never hangs on the loading screen.
//
// The cache name includes the app version, which main.js passes in the URL
// (sw.js?v=1.0.0). A new version means a new service worker and a new cache.

const VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
const CACHE_PREFIX = 'swerve-';
const CACHE_NAME = CACHE_PREFIX + VERSION;

// Every file the game needs, so the first offline launch works.
const PRECACHE = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './js/config.js',
  './js/main.js',
  './js/game.js',
  './js/flight.js',
  './js/flightSpawner.js',
  './js/chopper.js',
  './js/heli.js',
  './js/caveSpawner.js',
  './js/renderHeli.js',
  './js/render3d.js',
  './js/chopperModel.js',
  './js/levels.js',
  './js/spawner.js',
  './js/collision.js',
  './js/render.js',
  './js/input.js',
  './js/audio.js',
  './js/storage.js',
  './js/quality.js',
  './js/sprites.js',
  './js/scenery.js',
  './js/groundFx.js',
  './js/particles.js',
  './js/fx.js',
];

// addAll saves all the files or none, so a half-saved copy is never used.
function precache() {
  return caches.open(CACHE_NAME)
    .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' }))));
}

// A brief signal drop during the first download shouldn't leave the phone
// without an offline copy, so try the whole download once more after 2 s.
const PRECACHE_RETRY_MS = 2000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    precache()
      .catch(() => new Promise((resolve) => setTimeout(resolve, PRECACHE_RETRY_MS)).then(precache))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // never touch other sites
  event.respondWith(networkFirst(request, url));
});

// A weak or half-working connection can make a request hang for minutes
// instead of failing. So the network gets NETWORK_TIMEOUT_MS to answer; after
// that the saved copy is used, and for SLOW_MODE_MS afterwards the game loads
// straight from the saved copy (still refreshing it in the background).
const NETWORK_TIMEOUT_MS = 3000;
const SLOW_MODE_MS = 30000;
let slowUntil = 0;

async function networkFirst(request, url) {
  const cache = await caches.open(CACHE_NAME);
  const saved = await savedCopy(cache, request, url);
  // 'no-cache' asks the site whether the file changed, skipping stale browser copies.
  const network = fetch(new Request(url.href, { cache: 'no-cache', credentials: 'same-origin' }))
    .then((fresh) => {
      if (fresh.ok && !url.pathname.endsWith('/sw.js')) cache.put(stripSearch(url), fresh.clone());
      return fresh;
    });
  if (saved && Date.now() < slowUntil) {
    network.catch(() => {});          // keep refreshing quietly in the background
    return saved;
  }
  if (saved) {
    const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS, 'timeout'));
    let result;
    try { result = await Promise.race([network, timeout]); } catch (err) { return saved; } // offline
    if (result === 'timeout') {       // weak connection: stop waiting
      slowUntil = Date.now() + SLOW_MODE_MS;
      network.catch(() => {});
      return saved;
    }
    return result.ok ? result : saved; // site error (e.g. 404): keep playing
  }
  return network;                     // nothing saved yet: wait for the network
}

async function savedCopy(cache, request, url) {
  const cached = await cache.match(stripSearch(url));
  if (cached) return cached;
  if (request.mode === 'navigate') {
    return (await cache.match('./')) || (await cache.match('./index.html')) || null;
  }
  return null;
}

// "?debug=1" and similar shouldn't create separate cached copies.
function stripSearch(url) {
  const copy = new URL(url.href);
  copy.search = '';
  copy.hash = '';
  return copy.href;
}
