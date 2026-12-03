import { analyze, derivatives, videoFrame, isVideoName, ext, localIso } from './media.js';

const $ = (s) => document.querySelector(s);
const KEY_STORE = 'photoplus.key';
const FAILED_STORE = 'photoplus.thumbFailed';

const state = { key: null, role: null, items: [], thumb: null, viewIndex: -1 };

// --- Utilitaires -------------------------------------------------------------------------
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* navigation privée */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignoré */ } },
};

function fmtSize(n) {
  if (n < 1024) return `${n} o`;
  const u = ['Ko', 'Mo', 'Go', 'To'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toLocaleString('fr-FR', { maximumFractionDigits: n < 10 ? 1 : 0 })} ${u[i]}`;
}

/** base « 20240316-182207_xxx » → Date (heure locale de prise de vue) ou null. */
function baseDate(b) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})_/.exec(b);
  if (!m || m[1] === '0000') return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${state.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Erreur ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Envoi direct vers R2 avec progression. */
function put(url, blob, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    if (contentType) xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Stockage : HTTP ${xhr.status}`)));
    xhr.onerror = () => reject(new Error('Réseau interrompu (ou CORS du bucket non configuré)'));
    xhr.send(blob);
  });
}

function mimeFor(name, blob) {
  if (blob.type) return blob.type;
  const e = ext(name);
  return ({
    heic: 'image/heic', heif: 'image/heif', hif: 'image/heif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
    webp: 'image/webp', gif: 'image/gif', dng: 'image/x-adobe-dng', mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/mp4',
    '3gp': 'video/3gpp', webm: 'video/webm',
  })[e] || 'application/octet-stream';
}

// --- Accès par lien secret ---------------------------------------------------------------
function readKeyFromUrl() {
  const h = new URLSearchParams(location.hash.slice(1));
  const k = h.get('k') || h.get('cle');
  if (k) {
    store.set(KEY_STORE, k);
    history.replaceState(null, '', location.pathname + location.search);
  }
  return k || store.get(KEY_STORE);
}

function showLock(msg = '') {
  $('#lock').hidden = false;
  $('#gallery').hidden = true;
  $('#lockErr').textContent = msg;
  $('#stats').textContent = '';
}

$('#keyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  let k = $('#keyInput').value.trim();
  const m = /[#&](?:k|cle)=([^&]+)/.exec(k);
  if (m) k = decodeURIComponent(m[1]);
  if (!k) return;
  store.set(KEY_STORE, k);
  state.key = k;
  boot();
});

// --- Galerie -----------------------------------------------------------------------------
const monthFmt = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric' });
const longFmt = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function thumbUrl(it) {
  return it.t && state.thumb ? state.thumb.pre + it.b + state.thumb.suf + it.t : null;
}

function render() {
  const g = $('#gallery');
  g.innerHTML = '';
  const items = state.items;
  const total = items.reduce((s, it) => s + it.s, 0);
  const nVid = items.filter((it) => isVideoName(it.n)).length;
  $('#stats').textContent = items.length
    ? `${items.length.toLocaleString('fr-FR')} élément${items.length > 1 ? 's' : ''}${nVid ? ` dont ${nVid} vidéo${nVid > 1 ? 's' : ''}` : ''} · ${fmtSize(total)}`
    : '';
  if (!items.length) {
    g.innerHTML = `<div class="empty"><h2>Aucune photo pour l'instant</h2><p>${
      state.role === 'admin' ? 'Appuie sur « Ajouter » ou glisse tes fichiers ici.' : 'Les photos apparaîtront ici.'
    }</p></div>`;
    return;
  }
  let section;
  let grid;
  let lastKey = null;
  let count = 0;
  items.forEach((it, i) => {
    const d = baseDate(it.b);
    const key = d ? `${d.getFullYear()}-${d.getMonth()}` : 'nodate';
    if (key !== lastKey) {
      if (section) section.querySelector('small').textContent = count;
      section = document.createElement('section');
      section.className = 'group';
      const label = d ? monthFmt.format(d) : 'Date inconnue';
      section.innerHTML = `<h2>${label.charAt(0).toUpperCase() + label.slice(1)}<small></small></h2>`;
      grid = document.createElement('div');
      grid.className = 'grid';
      section.appendChild(grid);
      g.appendChild(section);
      lastKey = key;
      count = 0;
    }
    count++;
    const tile = document.createElement('button');
    tile.className = 'tile';
    tile.dataset.i = i;
    const url = thumbUrl(it);
    const video = isVideoName(it.n);
    tile.setAttribute('aria-label', `${video ? 'Vidéo' : 'Photo'} ${d ? longFmt.format(d) : it.n}`);
    tile.innerHTML = url
      ? `<img loading="lazy" decoding="async" alt="" src="${url}">`
      : `<span class="ph">${ext(it.n) || 'fichier'}</span>`;
    if (video) tile.insertAdjacentHTML('beforeend', '<span class="badge">▶ vidéo</span>');
    else if (['dng', 'cr2', 'cr3', 'nef', 'arw', 'raf'].includes(ext(it.n))) tile.insertAdjacentHTML('beforeend', '<span class="badge">RAW</span>');
    grid.appendChild(tile);
  });
  if (section) section.querySelector('small').textContent = count;
  g.querySelectorAll('img').forEach((img) => {
    if (img.complete) img.classList.add('ok');
    else img.onload = () => img.classList.add('ok');
  });
}

$('#gallery').addEventListener('click', (e) => {
  const t = e.target.closest('.tile');
  if (t) openViewer(+t.dataset.i);
});

async function load() {
  const data = await api('/api/list');
  state.role = data.role;
  state.thumb = data.thumb;
  state.items = data.items;
  document.querySelectorAll('.admin-only').forEach((el) => (el.hidden = data.role !== 'admin'));
  render();
}

async function boot() {
  state.key = readKeyFromUrl();
  if (!state.key) return showLock();
  try {
    await load();
    $('#lock').hidden = true;
    $('#gallery').hidden = false;
    if (state.role === 'admin') {
      await takeSharedFiles();
      fixMissing();
    }
  } catch (e) {
    if (e.status === 401) {
      store.del(KEY_STORE);
      showLock('Ce lien n’est pas (ou plus) valide.');
    } else {
      showLock(`Impossible de charger : ${e.message}`);
    }
  }
}

// --- Visionneuse ---------------------------------------------------------------------------
const fileCache = new Map();
function fileInfo(b) {
  if (!fileCache.has(b)) {
    const p = api(`/api/file?b=${encodeURIComponent(b)}`);
    p.catch(() => fileCache.delete(b));
    fileCache.set(b, p);
  }
  return fileCache.get(b);
}

const SAFARI = /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent);
const browserShows = (name) => {
  const e = ext(name);
  return ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'].includes(e) || (SAFARI && ['heic', 'heif'].includes(e));
};

async function openViewer(i) {
  if (i < 0 || i >= state.items.length) return;
  state.viewIndex = i;
  const it = state.items[i];
  const v = $('#viewer');
  v.hidden = false;
  document.body.style.overflow = 'hidden';
  const d = baseDate(it.b);
  $('#vDate').textContent = d ? longFmt.format(d) : 'Date inconnue';
  $('#vName').textContent = `${it.n} · ${fmtSize(it.s)}`;
  $('#vPrev').disabled = i === 0;
  $('#vNext').disabled = i === state.items.length - 1;
  const stage = $('#vStage');
  stage.innerHTML = '';
  const low = thumbUrl(it);
  if (low && !isVideoName(it.n)) stage.innerHTML = `<img src="${low}" alt="">`;
  else stage.innerHTML = '<div class="spin">Chargement…</div>';
  $('#vDl').removeAttribute('href');
  try {
    const f = await fileInfo(it.b);
    if (state.viewIndex !== i) return;
    $('#vDl').href = f.dl;
    if (isVideoName(it.n)) {
      stage.innerHTML = '';
      const vid = document.createElement('video');
      vid.controls = true;
      vid.playsInline = true;
      vid.preload = 'metadata';
      if (it.p) vid.poster = f.p;
      vid.src = f.o;
      vid.onerror = () => {
        stage.insertAdjacentHTML('beforeend', '<p class="muted" style="position:absolute;bottom:20px;padding:0 20px;text-align:center">Ce navigateur ne sait pas lire ce format vidéo. Utilise « Original ↓ » pour la télécharger.</p>');
      };
      stage.appendChild(vid);
    } else {
      const src = it.p ? f.p : browserShows(it.n) ? f.o : null;
      if (src) {
        const img = new Image();
        img.alt = '';
        img.onload = () => state.viewIndex === i && stage.replaceChildren(img);
        img.src = src;
      } else if (!low) {
        stage.innerHTML = '<div class="spin">Aperçu indisponible : télécharge l’original.</div>';
      }
    }
    renderInfo(it, f);
    // Préchargement des voisins.
    [i - 1, i + 1].forEach((j) => state.items[j] && fileInfo(state.items[j].b).then((nf) => {
      if (state.items[j].p) new Image().src = nf.p;
    }).catch(() => {}));
  } catch (e) {
    stage.innerHTML = `<div class="spin">Erreur : ${e.message}</div>`;
  }
}

function renderInfo(it, f) {
  const m = f.meta || {};
  const x = m.exif || {};
  const rows = [];
  const d = baseDate(it.b);
  rows.push(['Date', d ? longFmt.format(d) : 'inconnue']);
  if (m.dateSource) rows.push(['Source de la date', { exif: 'EXIF de la photo', 'video-apple': 'métadonnées vidéo Apple', 'video-mvhd': 'métadonnées vidéo', nom: 'nom du fichier', fichier: 'date du fichier', snapchat: 'export Snapchat', raccourci: 'Raccourci iPhone' }[m.dateSource] || m.dateSource]);
  rows.push(['Fichier', m.originalName || f.name]);
  rows.push(['Taille', fmtSize(f.size)]);
  if (x.make || x.model) rows.push(['Appareil', [x.make, x.model].filter(Boolean).join(' ')]);
  if (x.lens) rows.push(['Objectif', x.lens]);
  if (x.width) rows.push(['Dimensions', `${x.width} × ${x.height}`]);
  const shot = [x.fNumber && `ƒ/${x.fNumber}`, x.exposure && (x.exposure < 1 ? `1/${Math.round(1 / x.exposure)} s` : `${x.exposure} s`), x.iso && `ISO ${x.iso}`, x.focal && `${x.focal} mm`].filter(Boolean);
  if (shot.length) rows.push(['Prise de vue', shot.join(' · ')]);
  if (m.source) rows.push(['Ajoutée via', m.source]);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  let html = `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}`;
  if (m.gps) {
    html += `<dt>Lieu</dt><dd><a href="https://www.openstreetmap.org/?mlat=${m.gps.lat}&mlon=${m.gps.lon}#map=15/${m.gps.lat}/${m.gps.lon}" target="_blank" rel="noopener noreferrer">${m.gps.lat}, ${m.gps.lon}</a></dd>`;
  }
  html += '</dl>';
  if (state.role === 'admin') html += '<button class="btn danger" id="vDelete">Supprimer définitivement</button>';
  $('#vInfo').innerHTML = html;
  const del = $('#vDelete');
  if (del) del.onclick = () => removeItem(it);
}

async function removeItem(it) {
  if (!confirm(`Supprimer définitivement « ${it.n} » ? Cette action est irréversible.`)) return;
  try {
    await api('/api/delete', { method: 'POST', body: { b: it.b } });
    const i = state.items.indexOf(it);
    state.items.splice(i, 1);
    render();
    if (state.items.length) openViewer(Math.min(i, state.items.length - 1));
    else closeViewer();
    toast('Élément supprimé');
  } catch (e) {
    toast(`Suppression impossible : ${e.message}`);
  }
}

function closeViewer() {
  $('#viewer').hidden = true;
  $('#vStage').innerHTML = '';
  $('#vInfo').hidden = true;
  document.body.style.overflow = '';
  state.viewIndex = -1;
}

$('#vClose').onclick = closeViewer;
$('#vPrev').onclick = () => openViewer(state.viewIndex - 1);
$('#vNext').onclick = () => openViewer(state.viewIndex + 1);
$('#vInfoBtn').onclick = () => ($('#vInfo').hidden = !$('#vInfo').hidden);
document.addEventListener('keydown', (e) => {
  if ($('#viewer').hidden) return;
  if (e.key === 'Escape') closeViewer();
  if (e.key === 'ArrowLeft') openViewer(state.viewIndex - 1);
  if (e.key === 'ArrowRight') openViewer(state.viewIndex + 1);
});
let touchX = null;
$('#vStage').addEventListener('touchstart', (e) => {
  touchX = e.touches.length === 1 ? e.touches[0].clientX : null;
}, { passive: true });
$('#vStage').addEventListener('touchend', (e) => {
  if (touchX == null || (window.visualViewport && window.visualViewport.scale > 1.05)) return;
  const dx = e.changedTouches[0].clientX - touchX;
  if (Math.abs(dx) > 60) openViewer(state.viewIndex + (dx < 0 ? 1 : -1));
  touchX = null;
});

// --- Envoi ---------------------------------------------------------------------------------
const queue = { jobs: [], running: 0, done: 0, failed: 0, skipped: 0, total: 0, bytes: 0, sent: 0 };

/** Ajoute des fichiers à envoyer. `preset` (optionnel) : { date, meta } connus d'avance (import Snapchat). */
export function enqueue(entries) {
  if (!entries.length) return;
  $('#queue').hidden = false;
  for (const en of entries) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="n"></span><span class="s">en attente</span>`;
    li.querySelector('.n').textContent = en.name;
    $('#queueList').appendChild(li);
    queue.jobs.push({ ...en, li });
    queue.total++;
    queue.bytes += en.size ?? en.blob.size;
  }
  updateQueue();
  pump();
}

function updateQueue() {
  const finished = queue.done + queue.failed + queue.skipped;
  $('#queueTitle').textContent = finished < queue.total
    ? `Envoi ${finished + 1}/${queue.total}…`
    : `Terminé : ${queue.done} ajouté${queue.done > 1 ? 's' : ''}${queue.skipped ? `, ${queue.skipped} déjà présent${queue.skipped > 1 ? 's' : ''}` : ''}${queue.failed ? `, ${queue.failed} échec${queue.failed > 1 ? 's' : ''}` : ''}`;
  $('#queueBar').style.width = `${queue.bytes ? Math.min(100, (queue.sent / queue.bytes) * 100) : 0}%`;
}

const MAX_PARALLEL = 3;
let reloadTimer;
function pump() {
  while (queue.running < MAX_PARALLEL && queue.jobs.length) {
    const job = queue.jobs.shift();
    queue.running++;
    uploadOne(job)
      .catch((e) => {
        console.error(e);
        queue.failed++;
        job.li.className = 'fail';
        job.li.querySelector('.s').textContent = e.message;
      })
      .finally(() => {
        queue.running--;
        updateQueue();
        pump();
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => load().catch(() => {}), 1200);
      });
  }
}

async function uploadOne(job) {
  const s = job.li.querySelector('.s');
  const { name } = job;
  s.textContent = 'lecture…';
  const blob = job.blob || (await job.getBlob());
  const info = await analyze(blob, name);
  const date = job.preset?.date || info.date;
  const meta = { ...info.meta, ...(job.preset?.meta || {}), date, source: job.source || 'site web', uploadedAt: new Date().toISOString() };
  if (job.preset?.date) meta.dateSource = job.preset.dateSource || meta.dateSource;
  const { items: [r] } = await api('/api/upload', { method: 'POST', body: { items: [{ name, size: blob.size, date }] } });
  if (r.error) throw new Error(r.error);
  if (r.exists) {
    queue.skipped++;
    queue.sent += blob.size;
    job.li.className = 'skip';
    s.textContent = 'déjà présent';
    return;
  }
  let last = 0;
  await put(r.o, blob, mimeFor(name, blob), (p) => {
    queue.sent += p * blob.size - last;
    last = p * blob.size;
    s.textContent = `${Math.round(p * 100)} %`;
    updateQueue();
  });
  queue.sent += blob.size - last;
  s.textContent = 'vignette…';
  const der = await derivatives(blob, name, info.kind);
  if (der) {
    meta.exif = { ...(meta.exif || {}) };
    if (!meta.exif.width) { meta.exif.width = der.width; meta.exif.height = der.height; }
    if (der.duration) meta.duration = der.duration;
    await Promise.all([put(r.t, der.thumb, 'image/jpeg'), put(r.p, der.preview, 'image/jpeg')]);
  }
  await put(r.m, new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'application/json');
  queue.done++;
  job.li.className = 'done';
  s.textContent = 'ajouté ✓';
}

$('#queueClose').onclick = () => {
  $('#queue').hidden = true;
  if (!queue.jobs.length && !queue.running) {
    $('#queueList').innerHTML = '';
    Object.assign(queue, { done: 0, failed: 0, skipped: 0, total: 0, bytes: 0, sent: 0 });
  }
};

window.addEventListener('beforeunload', (e) => {
  if (queue.running || queue.jobs.length) {
    e.preventDefault();
    e.returnValue = '';
  }
});

const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

$('#addBtn').onclick = () => {
  if (isIOS && !store.get('photoplus.iosWarned')) {
    dialog(`
      <h2>Sur iPhone, garde la qualité originale</h2>
      <p>Quand on choisit des photos dans la photothèque depuis un site web, iOS les <strong>convertit en JPEG</strong> et compresse les vidéos.</p>
      <p>Pour envoyer les <strong>vrais originaux</strong> (HEIC, vidéos 4K, RAW), utilise le Raccourci « Photo + » depuis l’app Photos → Partager. Tu peux aussi choisir « Choisir un fichier » pour prendre des fichiers dans l’app Fichiers (non convertis).</p>
      <div class="row">
        <button class="btn" value="pick">Continuer quand même</button>
        <button class="btn primary" value="iphone">Installer le Raccourci</button>
      </div>`, (v) => {
      if (v === 'pick') { store.set('photoplus.iosWarned', '1'); $('#fileInput').click(); }
      if (v === 'iphone') showIphoneHelp();
    });
    return;
  }
  $('#fileInput').click();
};

$('#fileInput').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  enqueue(files.map((f) => ({ blob: f, name: f.name })));
});

// Glisser-déposer (ordinateur)
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (state.role !== 'admin' || !e.dataTransfer?.types?.includes('Files')) return;
  dragDepth++;
  $('#drop').hidden = false;
});
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; }
});
window.addEventListener('dragover', (e) => state.role === 'admin' && e.preventDefault());
window.addEventListener('drop', async (e) => {
  if (state.role !== 'admin') return;
  e.preventDefault();
  dragDepth = 0;
  $('#drop').hidden = true;
  const files = await filesFromDrop(e.dataTransfer);
  const zips = files.filter((f) => /\.zip$/i.test(f.name) || f.name === 'memories_history.json');
  if (zips.length) {
    const { openSnapImport } = await import('./snap.js');
    openSnapImport({ dialog, enqueue, toast, files });
    return;
  }
  enqueue(files.filter((f) => !/^\./.test(f.name)).map((f) => ({ blob: f, name: f.name })));
});

/** Récupère aussi le contenu des dossiers glissés. */
async function filesFromDrop(dt) {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!entries.length) return [...dt.files];
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) {
      out.push(await new Promise((res, rej) => entry.file(res, rej)));
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const e of batch) await walk(e);
      } while (batch.length);
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

// --- Fichiers partagés depuis Android (Web Share Target) -----------------------------------
async function takeSharedFiles() {
  if (!new URLSearchParams(location.search).has('partage')) return;
  history.replaceState(null, '', '/');
  const files = await new Promise((resolve) => {
    const req = indexedDB.open('photoplus-share', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files', { autoIncrement: true });
    req.onerror = () => resolve([]);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('files', 'readwrite');
      const st = tx.objectStore('files');
      const all = st.getAll();
      all.onsuccess = () => {
        st.clear();
        resolve(all.result || []);
      };
      all.onerror = () => resolve([]);
    };
  });
  if (files.length) {
    enqueue(files.map((f) => ({ blob: f, name: f.name || `partage-${Date.now()}.jpg`, source: 'partage Android' })));
  }
}

// --- Réparation automatique (vignettes manquantes, dates manquantes) -----------------------
// Les fichiers envoyés par le Raccourci iPhone arrivent sans vignette : l'appareil
// administrateur les prépare en arrière-plan à la prochaine ouverture du site.
async function fixMissing() {
  let failed;
  try { failed = new Set(JSON.parse(store.get(FAILED_STORE) || '[]')); } catch { failed = new Set(); }
  const todo = state.items.filter((it) => !it.t && !failed.has(it.b));
  if (!todo.length) return;
  let n = 0;
  for (const it of todo) {
    n++;
    $('#stats').textContent = `Préparation des aperçus ${n}/${todo.length}…`;
    try {
      await fixOne(it);
    } catch (e) {
      console.warn('Réparation impossible', it.n, e);
      failed.add(it.b);
      store.set(FAILED_STORE, JSON.stringify([...failed].slice(-2000)));
    }
  }
  await load();
}

async function fixOne(it) {
  const f = await api(`/api/file?b=${encodeURIComponent(it.b)}`);
  const video = isVideoName(it.n);
  let b = it.b;
  const noDate = b.startsWith('00000000');
  const bd = baseDate(b);
  const meta = f.meta || {
    originalName: f.name, size: f.size, kind: video ? 'video' : 'image', source: 'Raccourci iPhone',
    ...(bd ? { date: localIso(bd), dateSource: 'raccourci' } : {}),
  };
  let der;
  if (video && f.size > 300 * 1024 * 1024) {
    der = await videoFrame(f.o, { remote: true }).catch(() => null);
    if (noDate) meta.date = localIso(new Date(it.u));
  } else {
    const res = await fetch(f.o);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const info = await analyze(new File([blob], f.name, { type: blob.type, lastModified: Date.parse(it.u) || Date.now() }), f.name);
    Object.assign(meta, { ...info.meta, ...meta, exif: info.meta.exif || meta.exif, gps: meta.gps || info.meta.gps });
    if (noDate || !meta.date) { meta.date = info.date; meta.dateSource = info.dateSource; }
    der = await derivatives(blob, f.name, info.kind);
  }
  if (noDate && meta.date) {
    const r = await api('/api/move', { method: 'POST', body: { b, date: meta.date } });
    b = r.b;
  }
  const { items: [r] } = await api('/api/upload', { method: 'POST', body: { items: [{ b, name: f.name, derivedOnly: true }] } });
  if (der) {
    meta.exif = { ...(meta.exif || {}) };
    if (!meta.exif.width) { meta.exif.width = der.width; meta.exif.height = der.height; }
    await Promise.all([put(r.t, der.thumb, 'image/jpeg'), put(r.p, der.preview, 'image/jpeg')]);
  }
  await put(r.m, new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'application/json');
  if (!der) throw new Error('Format non décodable par ce navigateur');
}

// --- Menus et boîtes de dialogue -------------------------------------------------------------
export function dialog(html, onClose) {
  const d = $('#dlg');
  $('#dlgBody').innerHTML = html;
  d.onclose = () => onClose && onClose(d.returnValue);
  d.returnValue = '';
  d.showModal();
  return d;
}

$('#menuBtn').onclick = (e) => {
  e.stopPropagation();
  $('#menu').hidden = !$('#menu').hidden;
};
document.addEventListener('click', () => ($('#menu').hidden = true));

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
});

$('#menu').addEventListener('click', async (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  if (act === 'snap') {
    const { openSnapImport } = await import('./snap.js');
    openSnapImport({ dialog, enqueue, toast });
  }
  if (act === 'iphone') showIphoneHelp();
  if (act === 'install') {
    if (installPrompt) {
      installPrompt.prompt();
      installPrompt = null;
    } else {
      dialog(`<h2>Installer Photo +</h2>
        <p><strong>iPhone (Safari)</strong> : bouton Partager <span aria-hidden="true">⬆︎</span> → « Sur l’écran d’accueil ».</p>
        <p><strong>Android (Chrome)</strong> : menu ⋮ → « Installer l’application » (ou « Ajouter à l’écran d’accueil »). Une fois installée, « Photo + » apparaît dans le menu Partager de Google Photos et de la Galerie.</p>
        <div class="row"><button class="btn primary" value="ok">OK</button></div>`);
    }
  }
  if (act === 'link') {
    const link = `${location.origin}/#k=${encodeURIComponent(state.key)}`;
    try {
      await navigator.clipboard.writeText(link);
      toast(state.role === 'admin' ? 'Lien administrateur copié : ne le partage pas.' : 'Lien copié');
    } catch {
      dialog(`<h2>Ton lien secret</h2><p class="copy">${link}</p><div class="row"><button class="btn primary" value="ok">OK</button></div>`);
    }
  }
  if (act === 'logout') {
    store.del(KEY_STORE);
    location.reload();
  }
});

function showIphoneHelp() {
  const api = `${location.origin}/api/shortcut`;
  dialog(`
    <h2>Raccourci iPhone « Photo + »</h2>
    <p>Il apparaît dans le menu <strong>Partager</strong> de l’app Photos et envoie les fichiers d’origine, sans conversion.</p>
    <ol>
      <li>Ouvre l’app <strong>Raccourcis</strong> → <strong>+</strong> → nomme-le « Photo + ».</li>
      <li>Touche ⓘ (Détails) → active <strong>Afficher dans la feuille de partage</strong> → types acceptés : <em>Images</em> et <em>Médias</em>.</li>
      <li>Ajoute l’action <strong>Répéter avec chaque élément</strong> (entrée : <em>Entrée du raccourci</em>). Dans la boucle :</li>
      <li><strong>Obtenir les détails des images</strong> → <em>Date de la prise de vue</em> de <em>Élément répété</em>.</li>
      <li><strong>Formater la date</strong> → format <em>Personnalisé</em> : <code>yyyy-MM-dd HH:mm:ss</code>.</li>
      <li><strong>Obtenir le nom</strong> de <em>Élément répété</em> (le nom, avec l’extension, ex. IMG_1234.HEIC).</li>
      <li><strong>Obtenir le contenu de l’URL</strong> : URL <code>${api}</code>, méthode <em>POST</em>, en-tête <code>Authorization</code> = <code class="copy" id="authVal">Bearer ${state.key}</code>, corps <em>JSON</em> avec <code>name</code> = Nom et <code>date</code> = Date formatée.</li>
      <li><strong>Obtenir la valeur du dictionnaire</strong> pour la clé <code>url</code>.</li>
      <li><strong>Obtenir le contenu de l’URL</strong> : URL = <em>Valeur du dictionnaire</em>, méthode <em>PUT</em>, corps <em>Fichier</em> = <em>Élément répété</em>.</li>
    </ol>
    <p class="note">Ensuite : Photos → sélectionne des photos/vidéos → Partager → « Photo + ». Les vignettes sont préparées automatiquement à la prochaine ouverture du site. Garde ce raccourci pour toi : il contient ta clé.</p>
    <div class="row">
      <button class="btn" value="copy" id="copyAuth">Copier l’en-tête</button>
      <button class="btn primary" value="ok">OK</button>
    </div>`, (v) => {
    if (v === 'copy') navigator.clipboard?.writeText(`Bearer ${state.key}`).then(() => toast('En-tête copié'), () => {});
  });
}

// --- Démarrage ---------------------------------------------------------------------------
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('SW', e));
}
window.addEventListener('hashchange', () => {
  if (/[#&](k|cle)=/.test(location.hash)) boot();
});
boot();
