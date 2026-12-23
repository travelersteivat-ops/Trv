// sw.js — Service Worker aman untuk HanziCraft (GitHub Pages: /Trv/)
// Offline-first untuk aset aplikasi, bypass penuh untuk Firebase & API eksternal

const CACHE_NAME = "hanzicraft-cache-v14.12.02";
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.json",
  "./firebase-sync.js"
];

// Domain yang TIDAK BOLEH dicache oleh Service Worker agar sinkronisasi selalu real-time
const BYPASS_HOSTS = [
  "firestore.googleapis.com",
  "identitytoolkit.googleapis.com",
  "securetoken.googleapis.com",
  "firebase.googleapis.com",
  "firebaseinstallations.googleapis.com",
  "firebasestorage.googleapis.com",
  "www.gstatic.com"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(APP_SHELL).catch((err) => {
        console.warn("[SW] Sebagian aset gagal dicache saat install:", err);
      });
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // Bypass penuh untuk semua layanan Firebase & Google Auth
  if (BYPASS_HOSTS.some((host) => url.hostname.includes(host))) {
    return;
  }

  // Network-first untuk HTML agar pembaruan aplikasi cepat masuk
  if (req.mode === "navigate" || url.pathname.endsWith(".html")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match("./index.html")))
    );
    return;
  }

  // Stale-while-revalidate untuk aset lokal lainnya
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const fetchPromise = fetch(req)
          .then((res) => {
            if (res && res.status === 200) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
            }
            return res;
          })
          .catch(() => cached);
        return cached || fetchPromise;
      })
    );
  }
});
