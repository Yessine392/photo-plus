import { createViewer } from '/viewer.js';
import { createPlayerUi } from '/video.js';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
function fmtSize(n) {
  if (n < 1024) return `${n} o`;
  const u = ['Ko', 'Mo', 'Go', 'To']; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toLocaleString('fr-FR', { maximumFractionDigits: n < 10 ? 1 : 0 })} ${u[i]}`;
}
const F = {
  long: new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
  time: new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' }),
  dm: new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long' }),
  date: new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }),
};
let toastTimer;
const toast = (m, ms = 3200) => { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms); };

const id = location.hash.slice(1);
let password = '';
let data = null;
let items = [];

async function call(action) {
  const r = await fetch('/api/t', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, password, action }) });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

function dateOf(stamp) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(stamp);
  if (!m || m[1] === '0000') return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

const bubble = (x) => { const n = x.c.filter((c) => !c.r).length; return n ? `<span class="cmc">💬 ${n}</span>` : ''; };
const NAME_STORE = 'photoplus.name';
const myName = () => { try { return localStorage.getItem(NAME_STORE) || ''; } catch { return ''; } };
function askName() {
  let n = myName();
  if (n) return n;
  n = (window.prompt('Ton prénom (il sera affiché avec ton commentaire) :') || '').trim().slice(0, 40);
  if (n) try { localStorage.setItem(NAME_STORE, n); } catch { /* navigation privée */ }
  return n;
}
async function guestCall(action, it, extra) {
  const by = askName();
  if (!by) return null;
  const r = await fetch('/api/t', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, password, action, b: it.rb, by, ...extra }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Erreur ${r.status}`);
  it.c = d.list || [];
  const tile = document.querySelector(`#grid [data-i="${items.indexOf(it)}"]`);
  if (tile) { tile.querySelector('.cmc')?.remove(); tile.insertAdjacentHTML('beforeend', bubble(it)); }
  return d;
}

async function open() {
  const { status, d } = await call('open');
  const box = $('#box');
  if (status === 401) {
    box.className = 'center';
    box.innerHTML = `<h1>${esc(d.title || 'Fichiers protégés')}</h1><p class="lead">Ce lien est protégé par un mot de passe.</p>
      <form class="tx-pw" id="pwf" style="margin:18px auto"><input type="password" id="pw" placeholder="Mot de passe" autocomplete="off" autofocus><button class="btn primary">Ouvrir</button></form>
      <p class="err">${d.wrong ? 'Mot de passe incorrect.' : ''}</p>`;
    $('#pwf').onsubmit = (e) => { e.preventDefault(); password = $('#pw').value; box.innerHTML = '<p class="muted">Vérification…</p>'; open(); };
    return;
  }
  if (status !== 200) {
    box.className = 'center';
    box.innerHTML = `<h1>${status === 410 ? 'Lien expiré' : status === 429 ? 'Trop d’essais' : status === 404 ? 'Lien introuvable' : 'Erreur'}</h1><p class="lead">${esc(d.error || 'Ce lien ne fonctionne pas.')}</p><p>Demande à la personne qui te l’a envoyé d’en créer un nouveau.</p>`;
    return;
  }
  data = d;
  if (d.comments) setupComments();
  items = d.items.map((x, i) => ({
    ...x, rb: x.b, c: x.c || [], b: 'x' + i, d: dateOf(x.d), ext: (x.n.split('.').pop() || '').toLowerCase(), m: null, p: x.p ? 1 : 0, _p: x.p,
  }));
  const total = items.reduce((s, x) => s + x.s, 0);
  const nv = items.filter((x) => x.video).length;
  const until = d.expires ? `disponible jusqu’au ${F.date.format(new Date(d.expires))}` : 'album partagé, mis à jour au fil des ajouts';
  box.className = '';
  box.innerHTML = `
    <div class="tx-head">
      <div><h1>${esc(d.title || (d.album ? 'Album partagé' : 'Photos partagées'))}</h1>
      <div class="tx-meta">${items.length - nv} photo${items.length - nv > 1 ? 's' : ''}${nv ? `, ${nv} vidéo${nv > 1 ? 's' : ''}` : ''} · ${fmtSize(total)} · ${until}</div></div>
      <div class="tx-actions">${d.contrib ? '<button class="btn" id="addMine">＋ Ajouter mes photos</button>' : ''}${items.filter((x) => !x.video && (x._p || x.t)).length > 2 ? '<button class="btn" id="film">🎬 Regarder en film</button>' : ''}<button class="btn primary" id="all">Tout télécharger</button></div>
    </div>
    ${d.message ? `<div class="tx-msg">${esc(d.message)}</div>` : ''}
    <div class="tx-bar" id="bar" hidden><div></div></div><p class="muted" id="prog"></p>
    <div class="tx-grid" id="grid">${items.map((x, i) => `<button data-i="${i}" aria-label="${esc(x.n)}">${x.t ? `<img loading="lazy" src="${x.t}" alt="">` : `<span class="ph">${esc(x.n)}</span>`}${x.video ? '<span class="vid">▶︎ vidéo</span>' : ''}${bubble(x)}</button>`).join('')}</div>
    ${d.comments ? '<p class="muted" style="font-size:14px;margin-top:10px">💬 Touche une photo puis la bulle pour laisser un commentaire ou une réaction.</p>' : ''}
    <p class="muted" style="font-size:14px;margin-top:14px">Les fichiers sont les originaux, octet pour octet (HEIC, RAW, vidéos 4K compris).</p>`;
  $('#grid').onclick = (e) => { const b = e.target.closest('[data-i]'); if (b) viewer.open(items, +b.dataset.i); };
  $('#all').onclick = downloadAll;
  if ($('#addMine')) $('#addMine').onclick = () => $('#addFiles').click();
  if ($('#film')) {
    $('#film').onclick = () => import('/film.js').then((m) => m.openFilm({
      title: d.title || 'Souvenirs', sub: '', toast, esc,
      items: items.filter((x) => !x.video && (x._p || x.t)),
      preview: async (x) => x._p || x.t,
    }));
  }
}

// ------- téléchargements -------
function saveUrl(url) {
  const a = document.createElement('a');
  a.href = url; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
}
async function downloadOne(it) { saveUrl(it.dl); call('download').catch(() => {}); }

let zipLib;
const loadZip = () => (zipLib ||= new Promise((ok, ko) => { const s = document.createElement('script'); s.src = '/vendor/zip.js'; s.onload = () => ok(window.zip); s.onerror = ko; document.head.appendChild(s); }));
const uniqueNames = () => { const seen = new Map(); return items.map((x) => { let n = x.n; const k = n.toLowerCase(); const c = seen.get(k) || 0; seen.set(k, c + 1); if (c) n = n.replace(/(\.[^.]*)?$/, ` (${c + 1})$1`); return n; }); };

async function downloadAll() {
  if (items.length === 1) return downloadOne(items[0]);
  const total = items.reduce((s, x) => s + x.s, 0);
  const btn = $('#all');
  const bar = $('#bar');
  const prog = $('#prog');
  const zipName = `${(data.title || 'photos').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60)}.zip`;
  let writable = null;
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: zipName, types: [{ description: 'Archive zip', accept: { 'application/zip': ['.zip'] } }] });
      writable = await h.createWritable();
    } catch (e) { if (e.name === 'AbortError') return; }
  }
  if (!writable && total > 1.5e9) {
    // trop gros pour être assemblé en mémoire sur ce navigateur : fichier par fichier
    prog.textContent = 'Téléchargement des fichiers un par un…';
    for (const it of items) { saveUrl(it.dl); await new Promise((r) => setTimeout(r, 900)); }
    call('download').catch(() => {});
    return;
  }
  btn.disabled = true;
  bar.hidden = false;
  try {
    const zip = await loadZip();
    zip.configure({ useWebWorkers: false });
    const writer = new zip.ZipWriter(writable || new zip.BlobWriter('application/zip'), { level: 0, bufferedWrite: false, zip64: total > 4e9 });
    const names = uniqueNames();
    let done = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      prog.textContent = `${i + 1} / ${items.length} · ${it.n}`;
      const r = await fetch(it.o);
      if (!r.ok) throw new Error(`${it.n} : HTTP ${r.status}`);
      let seen = 0;
      const counted = r.body.pipeThrough(new TransformStream({ transform(chunk, c) { seen += chunk.length; bar.firstElementChild.style.width = `${((100 * (done + seen)) / total).toFixed(1)}%`; c.enqueue(chunk); } }));
      await writer.add(names[i], { readable: counted }, { level: 0, lastModDate: it.d || new Date() });
      done += it.s;
    }
    const out = await writer.close();
    if (!writable) {
      const url = URL.createObjectURL(out);
      const a = document.createElement('a'); a.href = url; a.download = zipName; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    bar.firstElementChild.style.width = '100%';
    prog.textContent = `Terminé : ${items.length} fichiers, ${fmtSize(total)}.`;
    call('download').catch(() => {});
  } catch (e) {
    console.error(e);
    prog.textContent = `Le zip a échoué (${e.message}). Téléchargement fichier par fichier…`;
    for (const it of items) { saveUrl(it.dl); await new Promise((r) => setTimeout(r, 900)); }
  } finally {
    btn.disabled = false;
  }
}

const viewerCtx = {
  el: $('#viewer'),
  fileInfo: async (b) => { const it = items.find((x) => x.b === b); return { o: it.o, p: it._p, dl: it.dl, s: it.sv, k: it.k, meta: null }; },
  videoInfo: (b) => { const it = items.find((x) => x.b === b); return (it && it.vi) || null; },
  thumbUrl: (it) => it && it.t, isFav: () => false, isAdmin: () => false, placeOf: () => null,
  fmtSize, F, esc, cap, toast,
  onShare: downloadOne, onDownload: downloadOne,
  onFav() {}, onAlbum() {}, onDelete: async () => false, onMap() {},
  commentsOf: (b) => { const it = items.find((x) => x.b === b); return (it && it.c) || []; },
  ownerLabel: 'Auteur de l’album',
  isMine: (c) => !!c.guest && !!myName() && String(c.by || '').toLowerCase() === myName().toLowerCase(),
};
const viewer = createViewer(viewerCtx);
// vidéos : version de lecture légère et bande d'images, si le propriétaire les a préparées (public/video.js)
viewerCtx.player = createPlayerUi({ el: $('#viewer'), toast, fileInfo: viewerCtx.fileInfo, isAdmin: () => false, videoInfo: viewerCtx.videoInfo });
viewer.onClosed = () => {};

if (!/^[A-Za-z0-9_-]{22}$/.test(id)) $('#box').innerHTML = '<h1>Lien incomplet</h1><p class="lead">Vérifie que tu as copié le lien en entier.</p>';
else open();

function setupComments() {
  // fonctions branchées après coup : la visionneuse les lit au moment où elle en a besoin
  viewerCtx.onComment = async (it, text) => { const r = await guestCall('comment', it, { text }); return r && r.comment; };
  viewerCtx.onReact = (it, emoji) => guestCall('react', it, { emoji });
}

// ------- ajouts de la famille (album ouvert aux ajouts par son propriétaire) -------
const addInput = document.createElement('input');
addInput.type = 'file'; addInput.id = 'addFiles'; addInput.multiple = true; addInput.hidden = true;
addInput.accept = 'image/*,video/*,.heic,.heif,.dng,.mov,.mp4';
document.body.appendChild(addInput);
addInput.onchange = () => { const files = [...addInput.files]; addInput.value = ''; if (files.length) addMine(files); };

function putFile(url, blob, type, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', url);
    if (type) x.setRequestHeader('Content-Type', type);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
    x.onload = () => (x.status >= 200 && x.status < 300 ? resolve() : reject(new Error(`HTTP ${x.status}`)));
    x.onerror = () => reject(new Error('Réseau'));
    x.send(blob);
  });
}

async function addMine(files) {
  const by = askName();
  if (!by) return;
  const { analyze, derivatives } = await import('/media.js');
  const bar = $('#bar');
  const prog = $('#prog');
  bar.hidden = false;
  const total = files.reduce((n, f) => n + f.size, 0);
  let done = 0;
  const added = [];
  let failed = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    prog.textContent = `Envoi ${i + 1} / ${files.length} · ${f.name}`;
    try {
      const info = await analyze(f, f.name);
      const r = await fetch('/api/t', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, password, action: 'upload', by, files: [{ name: f.name, size: f.size, date: info.date }] }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `Erreur ${r.status}`);
      const it = d.items[0];
      if (it.error) throw new Error(it.error);
      if (!it.exists) {
        await putFile(it.o, f, f.type || '', (p) => { bar.firstElementChild.style.width = `${((100 * (done + p * f.size)) / total).toFixed(1)}%`; });
        const der = await derivatives(f, f.name, info.kind).catch(() => null);
        const meta = { ...info.meta, date: info.date, source: `Ajouté par ${by} (album partagé)`, addedBy: by, uploadedAt: new Date().toISOString() };
        if (der) {
          meta.exif = { ...(meta.exif || {}) };
          if (!meta.exif.width) { meta.exif.width = der.width; meta.exif.height = der.height; }
          if (der.duration) meta.duration = der.duration;
          await Promise.all([putFile(it.t, der.thumb, 'image/jpeg'), putFile(it.p, der.preview, 'image/jpeg')]);
        }
        await putFile(it.m, new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'application/json');
      }
      added.push(it.b);
    } catch (e) {
      console.error(e);
      failed++;
      toast(`${f.name} : ${e.message}`, 5000);
    }
    done += f.size;
    bar.firstElementChild.style.width = `${((100 * done) / total).toFixed(1)}%`;
  }
  if (added.length) {
    const r = await fetch('/api/t', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, password, action: 'added', by, bs: added }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) toast(d.error || `Erreur ${r.status}`, 6000);
  }
  prog.textContent = `${added.length} ajoutée${added.length > 1 ? 's' : ''} à l’album${failed ? `, ${failed} échec${failed > 1 ? 's' : ''}` : ''}. Merci ${by} !`;
  if (added.length) setTimeout(open, 1200);
}
