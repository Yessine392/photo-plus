// Service worker : rend le site installable et reçoit les fichiers partagés depuis Android
// (menu Partager → Photo +). Les fichiers sont gardés dans IndexedDB puis envoyés par la page.
// Mode hors ligne : l'app elle-même, la dernière liste de photos et les albums choisis (« ⬇︎ Hors ligne »)
// restent consultables sans réseau. Les aperçus hors ligne sont rangés par app.js dans le cache OFFLINE.
const SHELL = 'photoplus-shell-v2';
const DATA = 'photoplus-data-v1';
const OFFLINE = 'photoplus-offline-v1';
const CORE = ['/', '/style.css', '/errors.js', '/i18n.js', '/app.js', '/viewer.js', '/media.js', '/lock.js', '/analyze.js', '/labels.js', '/resumable.js', '/vendor/exifr.js', '/icon.svg', '/icon-192.png', '/manifest.webmanifest'];
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(CORE)).catch(() => {}));
});
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (/^photoplus-(shell|data)-/.test(k) && ![SHELL, DATA].includes(k)) await caches.delete(k);
  await self.clients.claim();
})()));

function saveFiles(files) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('photoplus-share', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files', { autoIncrement: true });
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('files', 'readwrite');
      const st = tx.objectStore('files');
      files.forEach((f) => st.add(f));
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    };
  });
}

// Réponses de l'API gardées pour le hors ligne (lecture seule)
const API_CACHED = /^\/api\/(list|meta|comments|state)$/;
const THUMB = /\/t\/(\d{8}-\d{6}_[a-z0-9]{16})\.jpg$/;

async function networkFirst(req, cacheName, key = req) {
  try {
    const res = await fetch(req);
    if (res.ok) { const c = await caches.open(cacheName); c.put(key, res.clone()).catch(() => {}); }
    return res;
  } catch (e) {
    const hit = await caches.match(key, { ignoreSearch: cacheName === SHELL });
    if (hit) return hit;
    throw e;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method === 'GET' && !req.headers.has('range')) {
    if (url.origin === location.origin) {
      if (url.pathname.startsWith('/offline/')) {
        event.respondWith(caches.open(OFFLINE).then((c) => c.match(url.pathname)).then((r) => r || new Response('', { status: 404 })));
        return;
      }
      if (API_CACHED.test(url.pathname)) {
        // la clé d'accès change la réponse : on la met dans la clé du cache (empreinte, pas la clé elle-même)
        event.respondWith((async () => {
          const auth = req.headers.get('authorization') || '';
          const h = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(auth))).slice(0, 8), (x) => x.toString(16).padStart(2, '0')).join('');
          return networkFirst(req, DATA, `${url.pathname}${url.search}${url.search ? '&' : '?'}__k=${h}`);
        })());
        return;
      }
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/vendor/ai/')) return;
      event.respondWith(networkFirst(req, SHELL, req.mode === 'navigate' ? '/' : req));
      return;
    }
    const m = THUMB.exec(url.pathname);
    if (m) {
      // vignette du stockage : réseau d'abord, sinon la copie hors ligne
      event.respondWith(fetch(req).catch(async (e) => {
        const hit = await caches.open(OFFLINE).then((c) => c.match(`/offline/t/${m[1]}`));
        if (hit) return hit;
        throw e;
      }));
      return;
    }
    return;
  }
  if (req.method === 'POST' && url.origin === location.origin && url.pathname === '/partage') {
    event.respondWith((async () => {
      const form = await event.request.formData();
      const files = form.getAll('media').filter((f) => f && typeof f === 'object' && f.size);
      await saveFiles(files);
      return Response.redirect('/?partage=1', 303);
    })());
  }
});

// Notifications (commentaires et réactions de la famille)
self.addEventListener('push', (event) => {
  let m = {};
  try { m = event.data ? event.data.json() : {}; } catch { m = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(m.title || 'Photo +', {
    body: m.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: m.url || 'photoplus', data: { url: m.url || '/' },
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === url.origin && 'navigate' in w) { await w.focus(); return w.navigate(url.href); }
    }
    return self.clients.openWindow(url.href);
  })());
});
