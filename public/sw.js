// Service worker : rend le site installable et reçoit les fichiers partagés depuis Android
// (menu Partager → Photo +). Les fichiers sont gardés dans IndexedDB puis envoyés par la page.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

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

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === 'POST' && url.origin === location.origin && url.pathname === '/partage') {
    event.respondWith((async () => {
      const form = await event.request.formData();
      const files = form.getAll('media').filter((f) => f && typeof f === 'object' && f.size);
      await saveFiles(files);
      return Response.redirect('/?partage=1', 303);
    })());
  }
});
