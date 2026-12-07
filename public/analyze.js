// Analyse des photos SUR L'APPAREIL (rien n'est envoyé à un service d'IA) :
//  - ménage : netteté, luminosité et empreinte visuelle de chaque vignette (photos floues, sombres, rafales) ;
//  - recherche par contenu : le modèle CLIP (téléchargé une fois depuis Hugging Face, ~150 Mo) donne des mots-clés ;
//  - personnes : les visages sont repérés et regroupés (face-api, ~12 Mo servis par le site).
// Les résultats (petits) sont enregistrés dans state/ai.json et state/people.json : tous tes appareils en profitent.
import { LABELS, LABELS_V } from './labels.js';

const SAVE_EVERY = 40;
const FACE_DIST = 0.55; // distance maximale entre un visage et la « moyenne » d'une personne
const MAX_PERSONS = 3000;

// ---------------------------------------------------------------------------------------
// Netteté, luminosité, empreinte (dHash 64 bits)
// ---------------------------------------------------------------------------------------
function gray(bitmap, w, h) {
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  return out;
}
export function quality(bitmap) {
  const s = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(9, Math.round(bitmap.width * s));
  const h = Math.max(8, Math.round(bitmap.height * s));
  const px = gray(bitmap, w, h);
  let sum = 0; let sum2 = 0; let n = 0; let bright = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = px[i - 1] + px[i + 1] + px[i - w] + px[i + w] - 4 * px[i];
      sum += lap; sum2 += lap * lap; n++;
    }
  }
  for (const v of px) bright += v;
  const blur = n ? sum2 / n - (sum / n) ** 2 : 0;
  const small = gray(bitmap, 9, 8);
  let hash = '';
  for (let y = 0; y < 8; y++) {
    let nib = 0;
    for (let x = 0; x < 8; x++) {
      nib = (nib << 1) | (small[y * 9 + x] > small[y * 9 + x + 1] ? 1 : 0);
      if (x === 3 || x === 7) { hash += nib.toString(16); nib = 0; }
    }
  }
  return [Math.round(blur), hash, Math.round(bright / px.length)];
}
export function hamming(a, b) {
  let d = 0;
  for (let i = 0; i < 16; i++) { let x = parseInt(a[i], 16) ^ parseInt(b[i], 16); while (x) { d += x & 1; x >>= 1; } }
  return d;
}

// ---------------------------------------------------------------------------------------
// Petits outils
// ---------------------------------------------------------------------------------------
function rpcWorker(url) {
  const w = new Worker(url, { type: 'module' });
  let seq = 0;
  const waiting = new Map();
  let onReady; let onFail;
  const ready = new Promise((res, rej) => { onReady = res; onFail = rej; });
  w.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'ready') return onReady(m);
    if (m.type === 'download' && w.onDownload) return w.onDownload(m);
    const p = waiting.get(m.id);
    if (m.type === 'error' && !p) return onFail(new Error(m.error));
    if (!p) return;
    waiting.delete(m.id);
    if (m.type === 'error') p.rej(new Error(m.error)); else p.res(m);
  };
  w.onerror = (e) => { const err = new Error(e.message || 'Le module d’analyse n’a pas pu démarrer'); onFail(err); for (const p of waiting.values()) p.rej(err); waiting.clear(); };
  return {
    w, ready,
    init: (msg) => { w.postMessage({ type: 'init', ...msg }); return ready; },
    image(bitmap) { const id = ++seq; return new Promise((res, rej) => { waiting.set(id, { res, rej }); w.postMessage({ type: 'image', id, bitmap }, [bitmap]); }); },
    stop() { w.terminate(); },
  };
}
const round4 = (v) => Math.round(v * 1e4) / 1e4;
const dist = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return Math.sqrt(s); };
const rid = () => Math.random().toString(36).slice(2, 8);

// ---------------------------------------------------------------------------------------
// Analyseur
// ---------------------------------------------------------------------------------------
export function createAnalyzer({ api, getItems, thumbUrl, onChange = () => {} }) {
  const A = {
    ai: { v: 1, lv: LABELS_V, q: {}, t: {} }, aiEtag: null,
    people: { v: 1, persons: [], f: {} }, peopleEtag: null,
    running: false, stopFlag: false, progress: null, error: null, loaded: false,
  };
  const dirty = { ai: false, people: false };

  async function load() {
    const [a, p] = await Promise.all([api('/api/state?name=ai').catch(() => ({})), api('/api/state?name=people').catch(() => ({}))]);
    if (a.data && a.data.v === 1) A.ai = { q: {}, t: {}, ...a.data };
    if (A.ai.lv !== LABELS_V) { A.ai.t = {}; A.ai.lv = LABELS_V; }
    A.aiEtag = a.etag || null;
    if (p.data && p.data.v === 1) A.people = { persons: [], f: {}, ...p.data };
    A.peopleEtag = p.etag || null;
    A.loaded = true;
  }

  const mergers = {
    ai: (theirs, mine) => ({ ...mine, q: { ...(theirs.q || {}), ...mine.q }, t: theirs.lv === mine.lv ? { ...(theirs.t || {}), ...mine.t } : mine.t }),
    people: (theirs, mine) => {
      const byId = new Map((theirs.persons || []).map((p) => [p.id, p]));
      for (const p of mine.persons) {
        const t = byId.get(p.id);
        byId.set(p.id, t && t.name && !p.name ? { ...p, name: t.name } : p);
      }
      for (const id of mine.removed || []) byId.delete(id);
      return { ...mine, persons: [...byId.values()], f: { ...(theirs.f || {}), ...mine.f }, removed: undefined };
    },
  };
  async function save(name) {
    const key = name === 'ai' ? 'ai' : 'people';
    for (let i = 0; i < 4; i++) {
      try {
        const r = await api(`/api/state?name=${key}`, { method: 'PUT', body: { data: A[key], etag: A[key + 'Etag'] } });
        A[key + 'Etag'] = r.etag;
        dirty[key] = false;
        if (A[key].removed) delete A[key].removed;
        return;
      } catch (e) {
        if (e.status !== 409) throw e;
        const r = await api(`/api/state?name=${key}`);
        A[key] = mergers[key](r.data || {}, A[key]);
        A[key + 'Etag'] = r.etag;
      }
    }
    throw new Error('Enregistrement impossible (conflit répété)');
  }

  // ----- tâches à faire -----
  const usable = (it) => !!thumbUrl(it);
  function todo(tasks) {
    return getItems().filter((it) => usable(it) && (
      (tasks.quality && !A.ai.q[it.b])
      || (tasks.tags && A.ai.t[it.b] === undefined)
      || (tasks.faces && !A.people.f[it.b])));
  }
  const counts = () => {
    const items = getItems().filter(usable);
    return {
      total: items.length,
      quality: items.filter((it) => A.ai.q[it.b]).length,
      tags: items.filter((it) => A.ai.t[it.b] !== undefined).length,
      faces: items.filter((it) => A.people.f[it.b]).length,
    };
  };

  // ----- visages → personnes -----
  let centroids = null;
  function cents() {
    if (!centroids) centroids = new Map(A.people.persons.map((p) => [p.id, Float32Array.from(p.c || [])]));
    return centroids;
  }
  function assign(b, faces) {
    const out = [];
    const cs = cents();
    for (const f of faces) {
      let best = null; let bd = Infinity;
      for (const p of A.people.persons) {
        const c = cs.get(p.id);
        if (!c || c.length !== f.d.length) continue;
        const d = dist(c, f.d);
        if (d < bd) { bd = d; best = p; }
      }
      if (best && bd < FACE_DIST) {
        const c = cs.get(best.id);
        const n = best.n || 1;
        for (let i = 0; i < c.length; i++) c[i] = (c[i] * n + f.d[i]) / (n + 1);
        best.n = n + 1;
        best.c = Array.from(c, round4);
        if (!best.cover || (f.score > (best.cover.s || 0) && f.box[2] > 0.12)) best.cover = { b, box: f.box, s: round4(f.score) };
      } else {
        best = { id: 'p' + rid(), name: '', n: 1, c: Array.from(f.d, round4), cover: { b, box: f.box, s: round4(f.score) } };
        A.people.persons.push(best);
        cs.set(best.id, Float32Array.from(f.d));
      }
      out.push([best.id, ...f.box]);
    }
    A.people.f[b] = out;
    if (A.people.persons.length > MAX_PERSONS) {
      // trop de visages vus une seule fois : on oublie les plus anciens sans prénom
      const drop = new Set(A.people.persons.filter((p) => !p.name && p.n === 1).slice(0, A.people.persons.length - MAX_PERSONS).map((p) => p.id));
      A.people.persons = A.people.persons.filter((p) => !drop.has(p.id));
      drop.forEach((id) => cs.delete(id));
    }
  }

  function tagsFrom(scores) {
    const logits = Array.from(scores, (s) => s * 100);
    const mx = Math.max(...logits);
    const ex = logits.map((l) => Math.exp(l - mx));
    const sum = ex.reduce((a, b) => a + b, 0);
    return ex.map((e, i) => [i, e / sum]).filter(([, p]) => p >= 0.1).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([i]) => i).join(',');
  }

  // ----- boucle principale -----
  async function run(tasks, onProgress = () => {}) {
    if (A.running) return;
    A.running = true; A.stopFlag = false; A.error = null;
    let wake = null;
    try { wake = await navigator.wakeLock?.request('screen'); } catch { /* pas grave */ }
    const list = todo(tasks);
    const started = Date.now();
    A.progress = { done: 0, total: list.length, phase: 'prépare', started };
    onProgress(A.progress);
    let clip = null; let faces = null;
    try {
      if (tasks.tags && list.some((it) => A.ai.t[it.b] === undefined)) {
        A.progress.phase = 'Téléchargement du modèle de recherche (une seule fois)…';
        onProgress(A.progress);
        clip = rpcWorker('/vendor/ai/clip-worker.js');
        const files = new Map();
        clip.w.onDownload = (m) => {
          files.set(m.file, m);
          const loaded = [...files.values()].reduce((s, x) => s + x.loaded, 0);
          const total = [...files.values()].reduce((s, x) => s + x.total, 0);
          A.progress.phase = `Téléchargement du modèle de recherche : ${Math.round(loaded / 1e6)} / ${Math.round(total / 1e6)} Mo (une seule fois)`;
          onProgress(A.progress);
        };
        await clip.init({ labels: LABELS.map(([, en]) => `a photo of ${en}`) });
      }
      if (tasks.faces && list.some((it) => !A.people.f[it.b])) {
        A.progress.phase = 'Préparation de la reconnaissance des visages…';
        onProgress(A.progress);
        faces = rpcWorker('/faces-worker.js');
        await faces.init({});
      }
      A.progress.phase = 'analyse';
      let sinceSave = 0;
      let next = list.length ? fetchBitmap(list[0]) : null;
      for (let i = 0; i < list.length && !A.stopFlag; i++) {
        const it = list[i];
        const cur = next;
        next = list[i + 1] ? fetchBitmap(list[i + 1]) : null;
        next?.catch(() => {});
        let bm;
        try { bm = await cur; } catch { A.progress.done++; continue; } // vignette illisible : on passe
        const jobs = [];
        if (tasks.quality && !A.ai.q[it.b]) { A.ai.q[it.b] = quality(bm); dirty.ai = true; }
        if (clip && A.ai.t[it.b] === undefined) {
          jobs.push(createImageBitmap(bm).then((copy) => clip.image(copy)).then((r) => { A.ai.t[it.b] = tagsFrom(r.scores); dirty.ai = true; }));
        }
        if (faces && !A.people.f[it.b]) {
          jobs.push(createImageBitmap(bm).then((copy) => faces.image(copy)).then((r) => { assign(it.b, r.faces); dirty.people = true; }));
        }
        await Promise.all(jobs);
        bm.close?.();
        A.progress.done++;
        if (++sinceSave >= SAVE_EVERY) {
          sinceSave = 0;
          await Promise.all([dirty.ai && save('ai'), dirty.people && save('people')]);
          onChange();
        }
        onProgress(A.progress);
      }
    } catch (e) {
      A.error = e;
      throw e;
    } finally {
      clip?.stop(); faces?.stop();
      try { await Promise.all([dirty.ai && save('ai'), dirty.people && save('people')]); } catch (e) { A.error = A.error || e; }
      A.running = false;
      wake?.release?.().catch(() => {});
      onChange();
      onProgress(A.progress);
    }
  }
  function fetchBitmap(it) {
    // vignette ~480 px : demandée en CORS (cache ignoré, la copie déjà affichée n'est pas lisible par le script)
    return fetch(thumbUrl(it), { mode: 'cors', cache: 'no-store', credentials: 'omit' })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); })
      .then((b) => createImageBitmap(b));
  }

  // ----- personnes : prénoms, fusion -----
  async function renamePerson(id, name) {
    name = String(name || '').trim().slice(0, 60);
    const p = A.people.persons.find((x) => x.id === id);
    if (!p) return;
    const same = name && A.people.persons.find((x) => x.id !== id && x.name && x.name.toLowerCase() === name.toLowerCase());
    if (same) {
      // même prénom qu'une autre personne : on fusionne (moyenne pondérée des visages)
      const n1 = same.n || 1; const n2 = p.n || 1;
      same.c = same.c.map((v, i) => round4((v * n1 + (p.c[i] || 0) * n2) / (n1 + n2)));
      same.n = n1 + n2;
      for (const fs of Object.values(A.people.f)) for (const f of fs) if (f[0] === id) f[0] = same.id;
      A.people.persons = A.people.persons.filter((x) => x.id !== id);
      A.people.removed = [...(A.people.removed || []), id];
    } else p.name = name;
    centroids = null;
    await save('people');
    onChange();
  }
  async function forgetPerson(id) {
    for (const fs of Object.values(A.people.f)) for (const f of fs) if (f[0] === id) f[0] = '';
    A.people.persons = A.people.persons.filter((x) => x.id !== id);
    A.people.removed = [...(A.people.removed || []), id];
    centroids = null;
    await save('people');
    onChange();
  }
  /** Retire une photo d'une personne (visage mal reconnu). */
  async function removeFromPerson(id, bs) {
    for (const b of bs) for (const f of A.people.f[b] || []) if (f[0] === id) f[0] = '';
    await save('people');
    onChange();
  }

  return {
    A, load, run, stop: () => { A.stopFlag = true; }, todo, counts, renamePerson, forgetPerson, removeFromPerson,
    tagsOf: (b) => { const t = A.ai.t[b]; return t ? t.split(',').map((i) => LABELS[+i] && LABELS[+i][0]).filter(Boolean) : []; },
    qualityOf: (b) => A.ai.q[b] || null,
  };
}
