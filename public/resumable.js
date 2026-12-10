// Envoi des gros fichiers (vidéos…) en morceaux de 16 Mo qui reprend après une coupure.
// L'état de chaque envoi (identifiant, morceaux déjà reçus) est gardé dans IndexedDB : si la page est fermée,
// il suffit d'ajouter à nouveau le même fichier pour repartir du dernier morceau reçu.
export const BIG = 48 * 1024 * 1024;
const DB = 'photoplus-uploads';
const MAX_AGE = 6 * 86400000; // les envois inachevés sont gardés par le stockage ~7 jours
const PARALLEL = 3;

function db() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('up');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction('up', mode);
    const req = fn(t.objectStore('up'));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
  });
}
const get = (k) => tx('readonly', (s) => s.get(k)).catch(() => null);
const put = (k, v) => tx('readwrite', (s) => s.put(v, k)).catch(() => {});
const del = (k) => tx('readwrite', (s) => s.delete(k)).catch(() => {});
export const pending = () => tx('readonly', (s) => s.getAll()).then((l) => (l || []).filter((x) => Date.now() - x.at < MAX_AGE)).catch(() => []);
export async function forgetAll(api) {
  for (const x of await pending()) {
    await api('/api/multipart', { method: 'POST', body: { action: 'abort', b: x.r.b, name: x.name, uploadId: x.r.uploadId } }).catch(() => {});
  }
  await tx('readwrite', (s) => s.clear()).catch(() => {});
}

const fileKey = (blob, name) => `${name}|${blob.size}|${blob.lastModified || 0}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const online = () => (navigator.onLine ? Promise.resolve() : new Promise((r) => window.addEventListener('online', r, { once: true })));

function putPart(url, body, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', url);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded);
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) {
        const etag = x.getResponseHeader('ETag');
        if (!etag) return reject(Object.assign(new Error('ETag illisible : ajoute « ETag » aux en-têtes exposés (CORS) du stockage'), { fatal: true }));
        resolve(etag);
      } else reject(Object.assign(new Error(`Stockage : HTTP ${x.status}`), { status: x.status }));
    };
    x.onerror = () => reject(new Error('Réseau interrompu'));
    x.send(body);
  });
}

/**
 * Envoie `blob` en morceaux. `start()` demande la création de l'envoi au serveur (renvoie la réponse de /api/upload).
 * Renvoie la réponse de /api/upload (b, t, p, m, v…) ou { exists: true }.
 */
export async function uploadResumable({ api, blob, name, start, onProgress, onStatus }) {
  const k = fileKey(blob, name);
  let st = await get(k);
  let done = {};
  if (st && Date.now() - st.at < MAX_AGE) {
    try {
      const { parts } = await api('/api/multipart', { method: 'POST', body: { action: 'list', b: st.r.b, name, uploadId: st.r.uploadId } });
      for (const p of parts) if (p.size === Math.min(st.r.partSize, blob.size - (p.n - 1) * st.r.partSize)) done[p.n] = p.etag;
      onStatus && onStatus(`reprise (${Object.keys(done).length} morceaux déjà reçus)`);
    } catch (e) {
      if (e.status !== 410 && e.status !== 404) throw e;
      st = null; done = {};
    }
  } else st = null;
  if (!st) {
    const r = await start();
    if (r.exists || r.error) return r;
    st = { r, name, size: blob.size, at: Date.now() };
    await put(k, st);
  }
  const { partSize } = st.r;
  const total = Math.ceil(blob.size / partSize);
  const todo = [];
  for (let n = 1; n <= total; n++) if (!done[n]) todo.push(n);
  const progress = new Map();
  const report = () => {
    let sent = 0;
    for (const n of Object.keys(done)) sent += Math.min(partSize, blob.size - (n - 1) * partSize);
    for (const v of progress.values()) sent += v;
    onProgress(Math.min(1, sent / blob.size));
  };
  report();
  let urls = {};
  const sign = async (ns) => { const r = await api('/api/multipart', { method: 'POST', body: { action: 'sign', b: st.r.b, name, uploadId: st.r.uploadId, parts: ns } }); urls = { ...urls, ...r.urls }; };
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      const n = todo[i++];
      for (let tries = 1; ; tries++) {
        try {
          if (!urls[n]) await sign(todo.slice(todo.indexOf(n), todo.indexOf(n) + 60));
          const body = blob.slice((n - 1) * partSize, Math.min(blob.size, n * partSize));
          const etag = await putPart(urls[n], body, (l) => { progress.set(n, l); report(); });
          progress.delete(n);
          done[n] = etag;
          st.at = Date.now();
          await put(k, st);
          report();
          break;
        } catch (e) {
          progress.delete(n);
          if (e.fatal || tries >= 8) throw e;
          if (e.status === 403) urls = {}; // lien expiré : on en redemande
          onStatus && onStatus(navigator.onLine ? `nouvel essai (${tries})…` : 'en attente du réseau…');
          await online();
          await sleep(Math.min(30000, 1500 * 2 ** (tries - 1)));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));
  onStatus && onStatus('assemblage…');
  try {
    await api('/api/multipart', { method: 'POST', body: { action: 'complete', b: st.r.b, name, uploadId: st.r.uploadId, size: blob.size, parts: Object.entries(done).map(([n, etag]) => ({ n: +n, etag })) } });
  } catch (e) {
    if (e.status === 409 || e.status === 410) await del(k); // fichier incomplet ou envoi expiré : le prochain essai repart de zéro
    throw e;
  }
  await del(k);
  return { ...st.r, resumed: true };
}
