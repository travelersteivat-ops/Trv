/* HanziCraft (Sisteng) — Service Worker Aman v1.2.0 (hanziflashcard-6c3a3)
 * Dirancang untuk GitHub Pages (/Trv/) dan PWA/TWA Android (PWABuilder).
 *
 * Prinsip keamanan & keandalan:
 * - Hanya menangani GET same-origin di dalam scope folder sw.js (mis. /Trv/).
 * - Bypass penuh untuk Firebase Auth/Firestore, Gemini API, Google Translate,
 *   MyMemory, dan semua resource lintas origin agar login/API tidak pernah rusak.
 * - Tidak pernah menyentuh localStorage (progres SM-2/kartu) atau IndexedDB (sesi Auth).
 * - Tidak mem-cache sw.js, response error (non-200), opaque, private/no-store,
 *   atau hasil redirect.
 * - Cleanup cache memakai prefix khusus (hanzicraft-trv-) sehingga tidak menghapus
 *   cache aplikasi lain pada akun github.io yang sama.
 */
'use strict';

// Naikkan versi ini setiap kali merilis perubahan besar pada HTML/JS/ikon
const CACHE_VERSION = 'v1.2.0-6c3a3-20261224';
const CACHE_PREFIX = 'hanzicraft-trv-';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;

// Path absolut berbasis lokasi sw.js (aman untuk subfolder GitHub Pages seperti /Trv/)
const SCOPE_URL = new URL('./', self.location.href);
const SCOPE_PATH = SCOPE_URL.pathname;
const SW_PATH = new URL(self.location.href).pathname;
const INDEX_URL = new URL('./index.html', SCOPE_URL).href;

// Dicache satu per satu saat install agar 1 file opsional yang 404 tidak menggagalkan instalasi
const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './firebase-sync.js',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png',
];

// Timeout jaringan (ms) untuk menghindari layar putih lama saat koneksi tidak stabil
const NAV_TIMEOUT_MS = 8000;
const ASSET_TIMEOUT_MS = 6000;

// Path same-origin yang tidak boleh diintersep / dicache
const BYPASS_PATH_PATTERNS = [
  /\/__\//,              // Endpoint internal Firebase Hosting (jika suatu saat pindah host)
  /\/firebase-config/i,  // File konfigurasi eksternal jika dipisah
];

// Allowlist ekstensi file same-origin
const MUTABLE_EXT_RE = /\.(?:js|mjs|css|json|webmanifest)$/i;
const STATIC_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf)$/i;

/**
 * Pastikan URL berada di origin sama, protokol HTTP/HTTPS, dalam scope aplikasi,
 * bukan sw.js sendiri, dan bukan path terlarang.
 */
function isSameOriginInScope(url) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.origin !== self.location.origin) return false;
  if (!url.pathname.startsWith(SCOPE_PATH)) return false;
  if (url.pathname === SW_PATH) return false;
  if (BYPASS_PATH_PATTERNS.some((re) => re.test(url.pathname))) return false;
  return true;
}

/**
 * Validasi ketat sebelum menyimpan response ke Cache Storage.
 */
function isCacheableResponse(res) {
  if (!res || res.status !== 200) return false;
  if (res.type !== 'basic') return false;
  if (res.redirected) return false;
  const cc = (res.headers.get('Cache-Control') || '').toLowerCase();
  if (cc.includes('no-store') || cc.includes('private')) return false;
  return true;
}

/**
 * Normalisasi kunci cache agar query string acak (?source=pwa, ?v=1, dll.)
 * tidak menumpuk di Cache Storage.
 */
function canonicalAssetUrl(url) {
  const clean = new URL(url.href);
  clean.search = '';
  clean.hash = '';
  return clean.href;
}

/**
 * Fetch dari string URL dengan AbortController timeout.
 * Menggunakan string URL (bukan Request mode 'navigate') agar kompatibel
 * di semua browser Chromium/Android WebView/Safari tanpa TypeError.
 */
function fetchWithTimeout(urlStr, timeoutMs, fetchOpts) {
  return new Promise((resolve, reject) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const opts = Object.assign({}, fetchOpts || {});
    if (controller) opts.signal = controller.signal;

    fetch(urlStr, opts).then(
      (res) => {
        if (timer) clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Simpan response ke cache dengan perlindungan kuota (QuotaExceededError).
 */
async function safeCachePut(cacheKey, resClone) {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(cacheKey, resClone);
  } catch (_) {
    // Abaikan kegagalan storage agar aplikasi tetap berjalan normal
  }
}

/**
 * Halaman fallback offline darurat bila pengguna belum pernah memuat cache index.html.
 */
function offlineHtmlFallback() {
  const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="#0284c7" />
  <title>Offline — HanziCraft</title>
  <style>
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      font-family: system-ui, -apple-system, sans-serif;
      background: #f5f9fc; color: #0e1f30; padding: 24px; text-align: center;
    }
    .card {
      max-width: 360px; background: #fff; border: 1px solid #e1ecf4;
      border-radius: 18px; padding: 28px 22px;
      box-shadow: 0 12px 30px rgba(14, 48, 82, 0.08);
    }
    h1 { font-size: 19px; margin: 0 0 8px; }
    p { font-size: 14px; color: #647c93; margin: 0 0 18px; line-height: 1.5; }
    button {
      border: 0; background: #0284c7; color: #fff; font-weight: 600;
      padding: 10px 18px; border-radius: 10px; font-size: 14px; cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sedang Offline</h1>
    <p>Halaman aplikasi belum tersimpan di perangkat ini. Sambungkan ke internet lalu coba muat ulang.</p>
    <button onclick="location.reload()">Muat Ulang</button>
  </div>
</body>
</html>`;
  return new Response(html, {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

// ============================================================================
// 1. INSTALL — Precache aman satu per satu
// ============================================================================
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(
        PRECACHE_ASSETS.map(async (asset) => {
          const absUrl = new URL(asset, SCOPE_URL).href;
          try {
            const res = await fetchWithTimeout(absUrl, NAV_TIMEOUT_MS, {
              cache: 'no-store',
              credentials: 'same-origin',
            });
            if (isCacheableResponse(res)) {
              const key = asset === './' ? SCOPE_URL.href : canonicalAssetUrl(new URL(absUrl));
              await cache.put(key, res.clone());
            }
          } catch (_) {
            // Lewati aset opsional yang belum diunggah / gagal sementara
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

// ============================================================================
// 2. ACTIVATE — Hapus hanya cache lama ber-prefix hanzicraft-trv-
// ============================================================================
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

// ============================================================================
// 3. FETCH — Allowlist same-origin GET dalam scope
// ============================================================================
self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Abaikan POST/PUT/DELETE/dll.
  if (req.method !== 'GET') return;

  // Hindari bug Chrome DevTools (only-if-cached pada cross-origin)
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;

  // Abaikan Range request (partial content)
  if (req.headers.has('range')) return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  // Bypass penuh lintas origin (Firebase, Gemini, Translate, MyMemory, CDN),
  // sw.js sendiri, file di luar scope /Trv/, dan path terlarang
  if (!isSameOriginInScope(url)) return;

  // A. Navigasi HTML -> Network-First + fallback cache
  if (req.mode === 'navigate') {
    event.respondWith(handleNavigate(req.url, url));
    return;
  }

  // B. File JS/CSS/Manifest -> Network-First + fallback cache
  if (MUTABLE_EXT_RE.test(url.pathname)) {
    event.respondWith(handleNetworkFirst(req.url, canonicalAssetUrl(url), ASSET_TIMEOUT_MS));
    return;
  }

  // C. Gambar/Ikon/Font -> Stale-While-Revalidate
  if (STATIC_EXT_RE.test(url.pathname)) {
    const cacheKey = canonicalAssetUrl(url);
    const networkTask = fetchAndCache(req.url, cacheKey);
    event.waitUntil(networkTask);
    event.respondWith(handleStaleWhileRevalidate(cacheKey, networkTask));
    return;
  }

  // File lain di luar allowlist dibiarkan ditangani langsung oleh browser
});

async function handleNavigate(reqUrl, parsedUrl) {
  try {
    const netRes = await fetchWithTimeout(reqUrl, NAV_TIMEOUT_MS, {
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'follow',
    });

    if (netRes.redirected) {
      return Response.redirect(netRes.url, 302);
    }

    if (isCacheableResponse(netRes)) {
      const cacheKey =
        parsedUrl.pathname === SCOPE_PATH || parsedUrl.pathname === `${SCOPE_PATH}index.html`
          ? INDEX_URL
          : canonicalAssetUrl(parsedUrl);
      await safeCachePut(cacheKey, netRes.clone());
    }

    return netRes;
  } catch (_) {
    const cache = await caches.open(CACHE_NAME);
    const cached =
      (await cache.match(canonicalAssetUrl(parsedUrl))) ||
      (await cache.match(INDEX_URL)) ||
      (await cache.match(SCOPE_URL.href));
    return cached || offlineHtmlFallback();
  }
}

async function handleNetworkFirst(reqUrl, cacheKey, timeoutMs) {
  try {
    const netRes = await fetchWithTimeout(reqUrl, timeoutMs, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (isCacheableResponse(netRes)) {
      await safeCachePut(cacheKey, netRes.clone());
    }
    return netRes;
  } catch (_) {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    return new Response('', {
      status: 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function fetchAndCache(reqUrl, cacheKey) {
  try {
    const netRes = await fetch(reqUrl, { credentials: 'same-origin' });
    if (isCacheableResponse(netRes)) {
      await safeCachePut(cacheKey, netRes.clone());
    }
    return netRes;
  } catch (_) {
    return null;
  }
}

async function handleStaleWhileRevalidate(cacheKey, networkTask) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const netRes = await networkTask;
  return (
    netRes ||
    new Response('', {
      status: 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    })
  );
}

// ============================================================================
// 4. MESSAGE — Hanya menerima perintah terbatas dari origin yang sama
// ============================================================================
self.addEventListener('message', (event) => {
  if (!event.data || typeof event.data !== 'object') return;
  if (!event.source || !event.source.url) return;
  try {
    if (new URL(event.source.url).origin !== self.location.origin) return;
  } catch (_) {
    return;
  }

  switch (event.data.type) {
    case 'SKIP_WAITING':
      self.skipWaiting();
      break;
    case 'GET_VERSION':
      if (event.ports && event.ports[0]) {
        event.ports[0].postMessage({ version: CACHE_VERSION, cacheName: CACHE_NAME });
      }
      break;
    case 'CLEAR_CACHE':
      event.waitUntil(
        caches
          .keys()
          .then((keys) =>
            Promise.all(
              keys.filter((k) => k.startsWith(CACHE_PREFIX)).map((k) => caches.delete(k))
            )
          )
      );
      break;
    default:
      break;
  }
});
