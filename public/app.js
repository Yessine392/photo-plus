import { analyze, derivatives, videoFrame, isVideoName, ext, localIso, motionVideo } from './media.js';
import { createViewer } from './viewer.js';
import * as lock from './lock.js';
import { createAnalyzer, hamming } from './analyze.js';
import { computeGroups, isTimeKind } from './groups.js';
import { BIG, uploadResumable, pending as pendingUploads, forgetAll as forgetUploads } from './resumable.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const KEY_STORE = 'photoplus.key';
const FAILED_STORE = 'photoplus.thumbFailed';
const COLS_STORE = 'photoplus.cols';
const NAME_STORE = 'photoplus.name';

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* navigation privée */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignoré */ } },
};

// ---------------------------------------------------------------------------------------
// État
// ---------------------------------------------------------------------------------------
const S = {
  key: null, role: null, thumb: null, account: null,
  items: [], byB: new Map(), trash: [],
  hiddenItems: [],                  // album « Masqués » (state/library.json → hidden)
  meta: {},                         // index compact par base
  lib: { favorites: [], albums: [] }, libEtag: null, favs: new Set(),
  places: {}, placesEtag: null,
  comments: {},                     // commentaires par base (state/comments.json)
  tab: 'library', seg: 'all', stack: [],
  selecting: false, sel: new Set(), selScope: null,
};
const isAdmin = () => S.role === 'admin';
// Apparition en fondu des vignettes une fois chargées (sans gestionnaire en ligne, interdit par la CSP).
document.addEventListener('load', (e) => { if (e.target.tagName === 'IMG') e.target.classList.add('ok'); }, true);

// ---------------------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------------------
export function fmtSize(n) {
  if (n < 1024) return `${n} o`;
  const u = ['Ko', 'Mo', 'Go', 'To'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toLocaleString('fr-FR', { maximumFractionDigits: n < 10 ? 1 : 0 })} ${u[i]}`;
}
const fmtGo = (n) => `${(n / 1e9).toLocaleString('fr-FR', { maximumFractionDigits: n < 1e10 ? 1 : 0 })} Go`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const plural = (n, one, many = one + 's') => `${n.toLocaleString('fr-FR')} ${n > 1 ? many : one}`;

function baseDate(b) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})_/.exec(b);
  if (!m || m[1] === '0000') return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}
const F = {
  day: new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' }),
  dayNoYear: new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }),
  month: new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric' }),
  monthShort: new Intl.DateTimeFormat('fr-FR', { month: 'short', year: 'numeric' }),
  long: new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
  time: new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' }),
  dm: new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long' }),
};
function dayLabel(d) {
  const today = new Date();
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const diff = Math.round((t0 - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (diff === 0) return 'Aujourd’hui';
  if (diff === 1) return 'Hier';
  if (diff > 1 && diff < 7) return cap(F.dayNoYear.format(d).split(' ')[0]);
  return cap(d.getFullYear() === today.getFullYear() ? F.dayNoYear.format(d) : F.day.format(d));
}
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

let toastTimer;
export function toast(msg, ms = 3200) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${S.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Erreur ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function dialog(html, onClose) {
  const d = $('#dlg');
  $('#dlgBody').innerHTML = html;
  // un événement « close » d'un dialogue précédent peut arriver après la réouverture : on l'ignore
  d.onclose = () => { if (!d.open && onClose) onClose(d.returnValue); };
  d.returnValue = '';
  d.showModal();
  return d;
}
function ask(title, text, okLabel = 'Supprimer', danger = true) {
  return new Promise((resolve) => {
    dialog(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="row">
      <button class="btn" value="no">Annuler</button>
      <button class="btn ${danger ? 'danger' : 'primary'}" value="yes">${esc(okLabel)}</button></div>`, (v) => resolve(v === 'yes'));
  });
}
function prompt2(title, value = '', okLabel = 'OK') {
  return new Promise((resolve) => {
    const d = dialog(`<h2>${esc(title)}</h2><input type="text" id="p2" value="${esc(value)}" maxlength="80" autocomplete="off">
      <div class="row"><button class="btn" value="no">Annuler</button><button class="btn primary" value="yes">${esc(okLabel)}</button></div>`,
    (v) => resolve(v === 'yes' ? d.querySelector('#p2').value.trim() : null));
    const inp = d.querySelector('#p2');
    inp.focus();
    inp.select();
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); d.close('yes'); } });
  });
}

// ---------------------------------------------------------------------------------------
// Données dérivées
// ---------------------------------------------------------------------------------------
export function thumbUrl(it) {
  if (it && it.tu) return it.tu; // photo retouchée
  return it && it.t && S.thumb ? S.thumb.pre + it.b + S.thumb.suf + it.t : null;
}
const cellOf = (g) => `${(Math.round(g[0] * 20) / 20).toFixed(2)},${(Math.round(g[1] * 20) / 20).toFixed(2)}`;
export function placeOf(it) {
  const g = it.m && it.m.g;
  if (!g) return null;
  return S.places[cellOf(g)] || null;
}
const placeName = (p) => (p ? p.c || p.r || p.p : '');

// Date ou lieu corrigés à la main (state/library.json → fix) : l'original n'est jamais modifié.
const fixOf = (b) => (S.lib.fix && S.lib.fix[b]) || null;
const stampOfIso = (iso) => String(iso).replace(/\D/g, '').slice(0, 14).replace(/^(\d{8})(\d{6})$/, '$1-$2');
function enrich(it) {
  const fx = fixOf(it.b);
  it.d = fx && fx.d ? new Date(fx.d) : baseDate(it.b);
  if (it.d && isNaN(it.d)) it.d = baseDate(it.b);
  it.k = fx && fx.d ? stampOfIso(fx.d) + it.b.slice(15) : it.b; // clé de tri (date affichée)
  it.video = isVideoName(it.n);
  it.ext = ext(it.n);
  it.m = S.meta[it.b] || null;
  if (fx && 'g' in fx) { it.m = { ...(it.m || {}) }; if (fx.g) it.m.g = fx.g; else delete it.m.g; }
  it.fixed = !!fx;
  it.raw = ['dng', 'cr2', 'cr3', 'nef', 'arw', 'raf', 'orf', 'rw2'].includes(it.ext);
  const on = (it.m && it.m.on) || it.n;
  it.shot = /screenshot|capture d.?écran|^img_\d+\.png$|screen ?shot|screen_recording|enregistrement de l.?écran/i.test(on)
    || (it.ext === 'png' && !(it.m && it.m.cam));
  it.snap = (it.m && /snapchat/i.test(it.m.src || '')) || /-main\.(jpe?g|mp4|png)$/i.test(it.n);
  it.selfie = !!(it.m && it.m.selfie);
  it.pano = !!(it.m && it.m.w && it.m.w / it.m.h > 2.4);
}

function indexItems() {
  S.byB = new Map([...S.items, ...S.hiddenItems, ...(S.liveVids || [])].map((it) => [it.b, it]));
  S.items.forEach(enrich);
  S.hiddenItems.forEach(enrich);
  S.trash.forEach(enrich);
}
/** Applique favoris/masqués/corrections après chaque lecture de state/library.json. */
function applyLib() {
  const hid = new Set(S.lib.hidden || []);
  const all = [...S.items, ...S.hiddenItems];
  S.items = all.filter((it) => !hid.has(it.b));
  S.hiddenItems = all.filter((it) => hid.has(it.b));
  indexItems();
  S.items.sort(byDateDesc);
  S.hiddenItems.sort(byDateDesc);
  S._stv = (S._stv || 0) + 1;
  libraryDirty = true;
}
/**
 * Live Photos iPhone : la photo (IMG_1234.HEIC) et sa courte vidéo (IMG_1234.MOV) sont deux fichiers.
 * On les réunit (même nom, prises à 3 secondes près) : la vidéo est cachée de la grille et se lit
 * depuis la photo avec le bouton LIVE. Les deux originaux restent intacts.
 */
function pairLive() {
  const stem = (n) => n.replace(/\.[^.]+$/, '').replace(/ \(\d+\)$/, '').toLowerCase();
  const photos = new Map();
  for (const it of S.items) {
    if (it.video || !it.d) continue;
    const k = stem(it.n);
    if (!photos.has(k)) photos.set(k, []);
    photos.get(k).push(it);
  }
  S.liveVids = [];
  for (const v of S.items) {
    if (!v.video || !v.d || !/^(mov|mp4)$/.test(v.ext)) continue;
    const cands = photos.get(stem(v.n));
    const p = cands && cands.find((x) => !x.live && Math.abs(x.d - v.d) <= 3000);
    if (p) { p.live = v; v.liveOf = p; S.liveVids.push(v); }
  }
  if (S.liveVids.length) S.items = S.items.filter((it) => !it.liveOf);
}
const withLive = (bs) => { const out = new Set(bs); for (const b of bs) { const it = S.byB.get(b); if (it && it.live) out.add(it.live.b); } return [...out]; };

// ---------------------------------------------------------------------------------------
// Favoris & albums (fichier partagé state/library.json)
// ---------------------------------------------------------------------------------------
function setLib(data, etag) {
  S.lib = { favorites: [], albums: [], hidden: [], fix: {}, ...(data || {}) };
  S.libEtag = etag;
  S.favs = new Set(S.lib.favorites);
  if (S.items.length || S.hiddenItems.length) applyLib();
}
async function loadLib() {
  const r = await api('/api/state?s=library');
  setLib(r.data, r.etag);
}
async function mutateLib(fn) {
  for (let i = 0; i < 4; i++) {
    const draft = JSON.parse(JSON.stringify(S.lib));
    fn(draft);
    try {
      const r = await api('/api/state?s=library', { method: 'PUT', body: { data: draft, etag: S.libEtag } });
      setLib(draft, r.etag);
      api('/api/state?s=library').catch(() => {}); // met à jour la copie hors ligne (sw.js)
      return;
    } catch (e) {
      if (e.status !== 409) throw e;
      await loadLib();
    }
  }
  throw new Error('Impossible d’enregistrer (conflit répété)');
}
export const isFav = (b) => S.favs.has(b);
export async function setFav(bs, on) {
  await mutateLib((l) => {
    const s = new Set(l.favorites);
    bs.forEach((b) => (on ? s.add(b) : s.delete(b)));
    l.favorites = [...s];
  });
  refreshAll();
}

// ---------------------------------------------------------------------------------------
// Commentaires (fichier partagé state/comments.json, écrit par le serveur)
// ---------------------------------------------------------------------------------------
async function loadComments() {
  const r = await api('/api/comments');
  S.comments = r.data || {};
  S._stv = (S._stv || 0) + 1;
}
export const commentsOf = (b) => S.comments[b] || [];
const hasComments = (b) => (S.comments[b] || []).some((c) => !c.r);
const ACT_STORE = 'photoplus.activitySeen';
function activity() {
  const out = [];
  for (const [b, list] of Object.entries(S.comments)) {
    const it = S.byB.get(b);
    if (it) for (const c of list) if (c.guest) out.push({ ...c, it });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}
const unseenActivity = () => { const seen = store.get(ACT_STORE) || ''; return activity().filter((c) => c.at > seen).length; };
function updateActivityDot() { $('#menuBtn').classList.toggle('dot', isAdmin() && (unseenActivity() > 0 || !!S.backupBad)); }
function isMine(c) {
  if (isAdmin()) return !c.guest;
  const me = (store.get(NAME_STORE) || '').toLowerCase();
  return !!c.guest && !!me && String(c.by || '').toLowerCase() === me;
}
async function guestName() {
  let by = store.get(NAME_STORE) || '';
  if (!by) {
    by = await prompt2('Ton prénom ?', '', 'Continuer');
    if (!by) return null;
    store.set(NAME_STORE, by);
  }
  return by;
}
async function addReaction(b, emoji) {
  let by = '';
  if (!isAdmin() && !(by = await guestName())) return null;
  const r = await api('/api/comments', { method: 'POST', body: { b, emoji, by } });
  setComments(b, r.list);
  return r;
}
function showActivity() {
  const list = activity().slice(0, 200);
  const seen = store.get(ACT_STORE) || '';
  store.set(ACT_STORE, new Date().toISOString());
  updateActivityDot();
  const d = dialog(`<h2>Activité de ta famille</h2>
    <p class="muted">Commentaires et réactions laissés avec le lien consultation ou sur un album partagé.</p>
    <div class="act-list">${list.map((c, i) => `<button class="act${c.at > seen ? ' new' : ''}" data-i="${i}">
      ${thumbUrl(c.it) ? `<img src="${thumbUrl(c.it)}" alt="">` : '<span class="act-ph"></span>'}
      <span><b>${esc(c.by || 'Invité')}</b> ${c.r ? `a réagi ${esc(c.r)}` : `: ${esc(c.t.length > 140 ? c.t.slice(0, 140) + '…' : c.t)}`}<small>${esc(new Date(c.at).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }))}</small></span>
    </button>`).join('') || '<p class="muted">Rien pour l’instant.</p>'}</div>
    <div class="row"><button class="btn" type="button" id="actNotif">🔔 Notifications…</button><button class="btn primary" value="ok">Fermer</button></div>`);
  d.querySelector('.act-list').onclick = (e) => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    const c = list[+b.dataset.i];
    d.close();
    openViewer([c.it], 0, { comments: true });
  };
  d.querySelector('#actNotif').onclick = () => { d.close(); showNotifications(); };
}

// ---------------------------------------------------------------------------------------
// Notifications (Web Push) : prévenir le propriétaire quand quelqu'un commente
// ---------------------------------------------------------------------------------------
const b64uToBytes = (s) => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
async function pushState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return { supported: false };
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  return { supported: true, reg, sub, perm: Notification.permission };
}
async function showNotifications() {
  let st = { supported: false };
  try { st = await pushState(); } catch { /* non pris en charge */ }
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  let body;
  if (!st.supported) {
    body = ios && !standalone
      ? '<p>Sur iPhone, les notifications marchent seulement depuis l’app installée : touche <b>Partager</b> ⬆︎ puis <b>Sur l’écran d’accueil</b>, ouvre Photo + depuis l’icône, puis reviens ici.</p>'
      : '<p>Ce navigateur ne sait pas recevoir de notifications. Essaie avec Chrome, Edge, Firefox ou Safari récent.</p>';
  } else if (st.perm === 'denied') {
    body = '<p>Les notifications sont bloquées pour ce site dans les réglages du navigateur. Autorise-les puis reviens ici.</p>';
  } else {
    let daily = true;
    if (st.sub) { try { const r = await api(`/api/push?endpoint=${encodeURIComponent(st.sub.endpoint)}`); daily = r.daily !== false; } catch { /* inconnu */ } }
    body = `<p>${st.sub ? '✅ Cet appareil reçoit une notification quand quelqu’un de ta famille commente ou réagit à une photo.' : 'Reçois une notification sur cet appareil quand quelqu’un de ta famille commente ou réagit à une photo.'}</p>
      ${S.account ? '' : `<label class="ai-rows" style="display:block"><input type="checkbox" id="nDaily" ${daily ? 'checked' : ''}> Chaque matin, « Ce jour-là » : les photos prises le même jour les années passées</label>`}`;
  }
  const d = dialog(`<h2>Notifications</h2>${body}<div class="row">
    ${st.supported && st.perm !== 'denied' ? (st.sub ? '<button class="btn" type="button" id="nOff">Désactiver</button><button class="btn" type="button" id="nTest">Envoyer un essai</button>' : '<button class="btn primary" type="button" id="nOn">Activer sur cet appareil</button>') : ''}
    <button class="btn" value="ok">Fermer</button></div>`);
  const on = d.querySelector('#nOn');
  const off = d.querySelector('#nOff');
  const test = d.querySelector('#nTest');
  if (on) on.onclick = async () => {
    on.disabled = true;
    try {
      if (await Notification.requestPermission() !== 'granted') throw new Error('Autorisation refusée');
      const { publicKey } = await api('/api/push');
      const sub = await st.reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(publicKey) });
      await api('/api/push', { method: 'POST', body: { sub: sub.toJSON(), test: true, device: ios ? 'iPhone' : navigator.platform || '', daily: d.querySelector('#nDaily') ? d.querySelector('#nDaily').checked : true } });
      toast('Notifications activées : un essai vient d’être envoyé');
      d.close();
    } catch (err) { toast(`Échec : ${err.message}`); on.disabled = false; }
  };
  if (test) test.onclick = async () => {
    try { await api('/api/push', { method: 'POST', body: { sub: st.sub.toJSON(), test: true } }); toast('Essai envoyé'); } catch (err) { toast(`Échec : ${err.message}`); }
  };
  const dl = d.querySelector('#nDaily');
  if (dl && st.sub) dl.onchange = async () => {
    try { await api('/api/push', { method: 'POST', body: { sub: st.sub.toJSON(), daily: dl.checked } }); toast(dl.checked ? '« Ce jour-là » activé sur cet appareil' : '« Ce jour-là » désactivé sur cet appareil'); } catch (err) { toast(`Échec : ${err.message}`); }
  };
  if (off) off.onclick = async () => {
    try {
      await api('/api/push', { method: 'DELETE', body: { endpoint: st.sub.endpoint } }).catch(() => {});
      await st.sub.unsubscribe();
      toast('Notifications désactivées sur cet appareil');
      d.close();
    } catch (err) { toast(`Échec : ${err.message}`); }
  };
}
function setComments(b, list) {
  if (list && list.length) S.comments[b] = list; else delete S.comments[b];
  S._stv = (S._stv || 0) + 1;
  const it = S.byB.get(b);
  if (it) $$(`.tile[data-b="${b}"]`).forEach((t) => { t.outerHTML = tileHtml(it); });
}
async function addComment(b, text) {
  let by = '';
  if (!isAdmin() && !(by = await guestName())) return null;
  const r = await api('/api/comments', { method: 'POST', body: { b, text, by } });
  setComments(b, r.list);
  return r.comment;
}
async function delComment(b, id) {
  if (!await ask('Supprimer ce commentaire ?', 'Il sera effacé pour tout le monde.')) return false;
  const r = await api('/api/comments', { method: 'DELETE', body: { b, id } });
  setComments(b, r.list);
  return true;
}

function albumItems(a) {
  return a.items.map((b) => S.byB.get(b)).filter(Boolean).sort(byDateDesc);
}
async function addToAlbum(bs) {
  const albums = S.lib.albums;
  const choice = await new Promise((resolve) => {
    const d = dialog(`<h2>Ajouter à un album</h2>
      <div class="picklist">
        <button type="button" data-a="__new"><span class="ph" style="display:grid;place-items:center;font-size:26px;color:var(--accent)">+</span><b>Nouvel album…</b></button>
        ${albums.map((a) => {
          const cover = thumbUrl(albumItems(a)[0]);
          return `<button type="button" data-a="${esc(a.id)}">${cover ? `<img src="${cover}" alt="">` : '<span class="ph"></span>'}<span><b>${esc(a.name)}</b><br><small class="muted">${plural(a.items.length, 'élément')}</small></span></button>`;
        }).join('')}
      </div>
      <div class="row"><button class="btn" value="no">Annuler</button></div>`, () => resolve(null));
    d.querySelectorAll('[data-a]').forEach((btn) => btn.addEventListener('click', () => { resolve(btn.dataset.a); d.close(); }));
  });
  if (!choice) return;
  let id = choice;
  let name;
  if (choice === '__new') {
    name = await prompt2('Nouvel album', '', 'Créer');
    if (!name) return;
    id = 'a' + Date.now().toString(36);
  }
  await mutateLib((l) => {
    let a = l.albums.find((x) => x.id === id);
    if (!a) { a = { id, name, items: [], created: new Date().toISOString() }; l.albums.unshift(a); }
    const s = new Set(a.items);
    bs.forEach((b) => s.add(b));
    a.items = [...s];
  });
  const a = S.lib.albums.find((x) => x.id === id);
  toast(`Ajouté à « ${a ? a.name : 'album'} »`);
  refreshAll();
}

// ---------------------------------------------------------------------------------------
// Lieux (géocodage inverse, mis en cache dans state/places.json)
// ---------------------------------------------------------------------------------------
async function loadPlaces() {
  const r = await api('/api/state?s=places');
  S.places = (r.data && r.data.cells) || {};
  S.placesEtag = r.etag;
}
let geocoding = false;
async function geocodeMissing() {
  if (!isAdmin() || geocoding) return;
  const cells = new Map();
  for (const it of S.items) if (it.m && it.m.g) {
    const c = cellOf(it.m.g);
    if (!S.places[c] && !cells.has(c)) cells.set(c, it.m.g);
  }
  if (!cells.size) return;
  geocoding = true;
  let found = 0;
  try {
    for (const [c, g] of cells) {
      try {
        const r = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${g[0]}&longitude=${g[1]}&localityLanguage=fr`, { referrerPolicy: 'no-referrer' });
        if (!r.ok) break;
        const j = await r.json();
        S.places[c] = { c: j.city || j.locality || '', r: j.principalSubdivision || '', p: j.countryName || '', cc: j.countryCode || '' };
        found++;
      } catch { break; }
      await new Promise((res) => setTimeout(res, 250));
      if (found % 20 === 0) await savePlaces();
    }
    if (found) await savePlaces();
  } finally {
    geocoding = false;
  }
  if (found) refreshAll();
}
async function savePlaces() {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await api('/api/state?s=places', { method: 'PUT', body: { data: { cells: S.places }, etag: S.placesEtag } });
      S.placesEtag = r.etag;
      return;
    } catch (e) {
      if (e.status !== 409) return;
      const mine = S.places;
      await loadPlaces();
      S.places = { ...S.places, ...mine };
    }
  }
}

// ---------------------------------------------------------------------------------------
// Rendu : tuiles et grilles
// ---------------------------------------------------------------------------------------
const byDateDesc = (a, b) => ((a.k || a.b) < (b.k || b.b) ? 1 : -1);
const HEART = '<svg class="fav" viewBox="0 0 24 24"><path d="M12 20s-7.5-4.5-7.5-10A4.2 4.2 0 0 1 12 7.5 4.2 4.2 0 0 1 19.5 10c0 5.5-7.5 10-7.5 10z" fill="currentColor"/></svg>';

const BUBBLE = '<svg class="cm" viewBox="0 0 24 24"><path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" fill="currentColor"/></svg>';
function tileHtml(it) {
  const url = thumbUrl(it);
  let extra = '';
  if (it.video) extra += `<span class="dur">${it.m && it.m.dur ? fmtDur(it.m.dur) : '▶'}</span>`;
  if (it.raw) extra += '<span class="tag">RAW</span>';
  if (S.favs.has(it.b)) extra += HEART;
  if (!it.x && hasComments(it.b)) extra += BUBBLE;
  if (it.x) extra += `<span class="tag days">${daysLeft(it)} j</span>`;
  return `<button class="tile${S.sel.has(it.b) ? ' sel' : ''}" data-b="${it.b}" aria-label="${it.video ? 'Vidéo' : 'Photo'} ${it.d ? esc(F.long.format(it.d)) : esc(it.n)}">${
    url ? `<img loading="lazy" decoding="async" alt="" src="${url}">` : `<span class="ph">${esc(it.ext || 'fichier')}</span>`
  }${extra}<span class="chk"></span></button>`;
}

/** Grille groupée par jour (vue « Tout », albums, résultats). */
function renderDays(container, list, { groupBy = 'day', selectAll = true } = {}) {
  container.innerHTML = '';
  if (!list.length) return;
  const groups = [];
  let cur = null;
  for (const it of list) {
    const k = it.d ? (groupBy === 'month' ? `${it.d.getFullYear()}-${it.d.getMonth()}` : `${it.d.getFullYear()}-${it.d.getMonth()}-${it.d.getDate()}`) : 'x';
    if (!cur || cur.k !== k) { cur = { k, d: it.d, items: [] }; groups.push(cur); }
    cur.items.push(it);
  }
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    const sec = document.createElement('section');
    sec.className = 'day';
    sec.dataset.label = g.d ? cap(F.monthShort.format(g.d)) : '—';
    const places = [...new Set(g.items.map((it) => placeName(placeOf(it))).filter(Boolean))].slice(0, 3).join(' · ');
    const label = g.d ? (groupBy === 'month' ? cap(F.month.format(g.d)) : dayLabel(g.d)) : 'Date inconnue';
    sec.innerHTML = `<div class="day-h"><span class="d">${esc(label)}</span><span class="p">${esc(places)}</span>${
      selectAll ? '<button class="selall" hidden>Tout sélectionner</button>' : ''}</div><div class="grid">${g.items.map(tileHtml).join('')}</div>`;
    sec._items = g.items;
    frag.appendChild(sec);
  }
  container.appendChild(frag);
  container._list = list;
}

function mosaicHtml(list, n = 3) {
  const pics = list.filter((it) => thumbUrl(it) && !it.shot).slice(0, n);
  const use = pics.length ? pics : list.filter((it) => thumbUrl(it)).slice(0, n);
  if (!use.length) return '<div class="mosaic one"></div>';
  return `<div class="mosaic${use.length < 3 ? ' one' : ''}">${(use.length < 3 ? use.slice(0, 1) : use).map((it) => `<img loading="lazy" alt="" src="${thumbUrl(it)}">`).join('')}</div>`;
}
function cardHtml({ id, title, sub, list, wide = false, count = true }) {
  return `<button class="card${wide ? ' wide' : ''}" data-card="${esc(id)}">${mosaicHtml(list)}<div class="shade"></div>${
    count ? `<span class="cnt">${list.length.toLocaleString('fr-FR')}</span>` : ''}<div class="cap"><b>${esc(title)}</b><span>${esc(sub || '')}</span></div></button>`;
}
function topPlaces(list, n = 2) {
  const c = new Map();
  for (const it of list) { const p = placeName(placeOf(it)); if (p) c.set(p, (c.get(p) || 0) + 1); }
  return [...c].sort((a, b) => b[1] - a[1]).slice(0, n).map((x) => x[0]);
}

// ---------------------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------------------
const VIEWS = ['library', 'foryou', 'albums', 'search', 'sub'];
function showView(name) {
  VIEWS.forEach((v) => ($(`#view-${v}`).hidden = v !== name));
}
function setTitle(title, sub = '') {
  $('#title').textContent = title;
  $('#subtitle').textContent = sub;
}
function updateChrome() {
  const sub = S.stack.length > 0;
  const top = sub ? S.stack[S.stack.length - 1] : null;
  $('#backBtn').hidden = !sub;
  $('#backLabel').textContent = top ? top.back || 'Retour' : '';
  $('#seg').hidden = sub || S.tab !== 'library' || S.selecting;
  const gridView = (S.tab === 'library' && S.seg === 'all' && !sub) || (sub && top.grid);
  $('#selectBtn').hidden = !gridView && !S.selecting;
  $('#scrubber').hidden = !(S.tab === 'library' && S.seg === 'all' && !sub) || S.items.length < 60;
  $('#tabbar').hidden = S.selecting;
  $('#selbar').hidden = !S.selecting;
  $$('#tabbar [data-tab]').forEach((b) => (b.getAttribute('data-tab') === S.tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  $$('#seg [data-seg]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.seg === S.seg)));
}

const scrollPos = {};
function goTab(tab) {
  if (S.selecting) endSelect();
  if (S.stack.length) { S.stack = []; }
  if (S.tab === tab && !$(`#view-${tab}`).hidden) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  scrollPos[S.tab] = window.scrollY;
  S.tab = tab;
  const swap = () => { renderTab(); window.scrollTo(0, scrollPos[tab] || 0); };
  if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) document.startViewTransition(swap);
  else swap();
  if (navigator.vibrate) navigator.vibrate(6);
}
// Barre du haut : fine bordure seulement quand le contenu passe dessous.
window.addEventListener('scroll', () => { $('#top').classList.toggle('scrolled', window.scrollY > 4); }, { passive: true });
function renderTab() {
  showView(S.tab);
  if (S.tab === 'library') renderLibrary();
  if (S.tab === 'foryou') renderForYou();
  if (S.tab === 'albums') renderAlbums();
  if (S.tab === 'search') renderSearch();
  updateChrome();
}
/** Ouvre une sous-vue (album, souvenir, carte…). */
function pushSub(sub) {
  if (S.selecting) endSelect();
  scrollPos['stack' + S.stack.length] = window.scrollY;
  S.stack.push(sub);
  history.pushState({ depth: S.stack.length }, '');
  renderSub();
  window.scrollTo(0, 0);
}
function renderSub() {
  const sub = S.stack[S.stack.length - 1];
  if (!sub) { renderTab(); return; }
  showView('sub');
  const el = $('#view-sub');
  el.innerHTML = '';
  if (sub.dups) {
    renderDups(el);
  } else if (sub.clean) {
    renderClean(el);
  } else if (sub.groupList) {
    renderGroupList(el, sub);
  } else if (sub.people) {
    const people = personsList();
    setTitle('Personnes', plural(people.length, 'personne'));
    el.innerHTML = `<div class="people-grid">${people.map(personHtml).join('')}</div>`;
    el.onclick = (e) => { const a = e.target.closest('[data-album]')?.dataset.album; if (a && a.startsWith('__person:')) openPerson(a.slice(9)); };
  } else if (sub.map) {
    setTitle(sub.title, '');
    import('./map.js').then(({ openMap }) => openMap(el, { items: sub.items(), thumbUrl, openViewer, center: sub.center }));
  } else {
    const list = sub.items();
    setTitle(sub.title, sub.sub ? sub.sub(list) : plural(list.length, 'élément'));
    const head = document.createElement('div');
    head.className = 'chips';
    head.style.padding = '12px 16px 0';
    const imgs = list.filter((it) => !it.video && thumbUrl(it));
    if (imgs.length > 1) head.insertAdjacentHTML('beforeend', '<button class="chip" data-act="slideshow">▶︎ Diaporama</button>');
    if (sub.trash && list.length) head.insertAdjacentHTML('beforeend', '<button class="chip" data-act="restoreall">Tout récupérer</button><button class="chip" data-act="purgeall" style="color:var(--danger)">Tout effacer</button>');
    if (imgs.length > 2) head.insertAdjacentHTML('beforeend', '<button class="chip" data-act="film">🎬 Film</button>');
    if (sub.album && isAdmin()) head.insertAdjacentHTML('beforeend', '<button class="chip primary" data-act="family">Partager en famille</button><button class="chip" data-act="rename">Renommer</button><button class="chip" data-act="delalbum" style="color:var(--danger)">Supprimer l’album</button>');
    if (sub.offlineId) head.insertAdjacentHTML('beforeend', `<button class="chip${offlineOn(sub.offlineId) ? ' primary' : ''}" data-act="offline">${offlineOn(sub.offlineId) ? '✓ Hors ligne' : '⬇︎ Hors ligne'}</button>`);
    if (sub.person && isAdmin()) head.insertAdjacentHTML('beforeend', `<button class="chip primary" data-act="pname">${sub.person.name ? 'Renommer' : 'Donner un prénom'}</button><button class="chip" data-act="pforget" style="color:var(--danger)">Oublier ce visage</button>`);
    if (sub.group) {
      head.insertAdjacentHTML('beforeend', groupChips(sub));
      // titre en entier (la barre du haut le coupe vite sur téléphone)
      el.insertAdjacentHTML('beforeend', `<div class="ghead"><h2>${esc(sub.title)}</h2><p>${esc(sub.sub ? sub.sub(list) : '')} · ${esc(plural(list.length, 'élément'))}</p></div>`);
    }
    el.appendChild(head);
    head.addEventListener('click', async (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (sub.group && ['galbum', 'grename', 'gautoname', 'gunmerge', 'ghide'].includes(act)) { groupAction(act, sub).catch((err) => toast(err.message)); return; }
      if (act === 'slideshow') openViewer(imgs, 0, { slideshow: true });
      if (act === 'family') shareAlbumFamily(sub.album);
      if (act === 'film') openFilm(imgs, sub.title);
      if (act === 'offline') toggleOffline(sub.offlineId, sub.items, sub.title).then(() => renderSub());
      if (act === 'pname') {
        const name = await prompt2(sub.person.name ? 'Renommer' : 'Qui est-ce ?', sub.person.name || '', 'OK');
        if (name != null) { try { await AI.renamePerson(sub.person.id, name); const p = AI.A.people.persons.find((x) => x.id === sub.person.id) || AI.A.people.persons.find((x) => x.name && x.name.toLowerCase() === name.toLowerCase()); if (p) { sub.person = p; sub.title = p.name || 'Sans nom'; } renderSub(); } catch (err) { toast(err.message); } }
      }
      if (act === 'pforget' && await ask('Oublier ce visage ?', 'La personne disparaît de « Personnes ». Les photos restent dans ta photothèque.', 'Oublier')) {
        try { await AI.forgetPerson(sub.person.id); history.back(); } catch (err) { toast(err.message); }
      }
      if (act === 'restoreall') restoreItems(list.map((it) => it.b)).catch((err) => toast(err.message));
      if (act === 'purgeall' && await ask('Tout effacer définitivement ?', `${plural(list.length, 'élément sera effacé', 'éléments seront effacés')} du stockage. Cette action est irréversible.`, 'Tout effacer')) purgeItems(list.map((it) => it.b)).catch((err) => toast(err.message));
      if (act === 'rename') {
        const name = await prompt2('Renommer l’album', sub.album.name, 'Renommer');
        if (name) { await mutateLib((l) => { const a = l.albums.find((x) => x.id === sub.album.id); if (a) a.name = name; }); sub.title = name; sub.album.name = name; renderSub(); }
      }
      if (act === 'delalbum' && await ask('Supprimer l’album ?', 'Les photos restent dans ta photothèque.')) {
        await mutateLib((l) => { l.albums = l.albums.filter((x) => x.id !== sub.album.id); });
        history.back();
      }
    });
    const body = document.createElement('div');
    el.appendChild(body);
    if (!list.length) body.innerHTML = `<div class="empty"><h2>${esc(sub.emptyTitle || 'Aucun élément')}</h2><p>${esc(sub.emptyText || '')}</p></div>`;
    else renderDays(body, list, { groupBy: sub.groupBy || 'day' });
  }
  updateChrome();
}
function popSub() {
  S.stack.pop();
  if (S.selecting) endSelect();
  if (S.stack.length) renderSub(); else renderTab();
  window.scrollTo(0, scrollPos['stack' + S.stack.length] || 0);
}
window.addEventListener('popstate', () => {
  if (viewer.isOpen()) { viewer.close(true); return; }
  if (S.stack.length) popSub();
});
$('#backBtn').onclick = () => history.back();
$('#tabbar').addEventListener('click', (e) => {
  const t = e.target.closest('[data-tab]');
  if (t) goTab(t.dataset.tab);
});
$('#seg').addEventListener('click', (e) => {
  const b = e.target.closest('[data-seg]');
  if (!b || b.dataset.seg === S.seg) return;
  S.seg = b.dataset.seg;
  renderLibrary();
  updateChrome();
  window.scrollTo(0, S.seg === 'all' ? document.documentElement.scrollHeight : 0);
});

/** Rafraîchit la vue courante après un changement de données. */
function refreshAll() {
  libraryDirty = true;
  if (viewer.isOpen()) viewer.refresh();
  if (S.stack.length) renderSub(); else renderTab();
}

// ---------------------------------------------------------------------------------------
// Photothèque : Années / Mois / Tout
// ---------------------------------------------------------------------------------------
let libraryDirty = true;
function renderLibrary() {
  const el = $('#view-library');
  const items = S.items;
  const total = items.reduce((s, it) => s + it.s, 0);
  const nVid = items.filter((it) => it.video).length;
  const usage = S.account && S.account.quota > 0 ? ` · ${fmtGo(S.account.used)} sur ${fmtGo(S.account.quota)}` : ` · ${fmtSize(total)}`;
  setTitle('Photothèque', items.length ? `${plural(items.length - nVid, 'photo')}, ${plural(nVid, 'vidéo')}${usage}` : '');
  if (!items.length) {
    el.innerHTML = `<div class="empty"><h2>Aucune photo pour l’instant</h2><p>${isAdmin() ? 'Appuie sur + ou glisse tes fichiers ici.' : 'Les photos apparaîtront ici.'}</p></div>`;
    return;
  }
  if (S.seg === 'all') {
    if (libraryDirty || el.dataset.seg !== 'all') {
      const asc = [...items].reverse(); // ordre chronologique, plus récent en bas comme sur iPhone
      renderDays(el, asc);
      el.dataset.seg = 'all';
      libraryDirty = false;
      if (!el._scrolledOnce) { el._scrolledOnce = true; requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight)); }
    }
    return;
  }
  el.dataset.seg = S.seg;
  libraryDirty = true;
  const groups = new Map();
  for (const it of items) {
    if (!it.d) continue;
    const k = S.seg === 'years' ? `${it.d.getFullYear()}` : `${it.d.getFullYear()}-${String(it.d.getMonth() + 1).padStart(2, '0')}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const keys = [...groups.keys()].sort();
  el.innerHTML = `<div class="cards">${keys.map((k) => {
    const list = groups.get(k);
    const d = list[0].d;
    const title = S.seg === 'years' ? String(d.getFullYear()) : cap(F.month.format(d));
    const sub = topPlaces(list).join(', ');
    return cardHtml({ id: k, title, sub, list, wide: true });
  }).join('')}</div>`;
  el.onclick = (e) => {
    const c = e.target.closest('[data-card]');
    if (!c) return;
    const k = c.dataset.card;
    if (S.seg === 'years') {
      S.seg = 'months';
      renderLibrary();
      updateChrome();
      const target = $(`#view-library [data-card^="${k}-"]`);
      if (target) target.scrollIntoView({ block: 'start' });
    } else {
      S.seg = 'all';
      renderLibrary();
      updateChrome();
      const [y, m] = k.split('-').map(Number);
      const sec = $$('#view-library .day').find((s) => s._items[0].d && s._items[0].d.getFullYear() === y && s._items[0].d.getMonth() === m - 1);
      if (sec) sec.scrollIntoView({ block: 'start' }), window.scrollBy(0, -60);
    }
  };
  requestAnimationFrame(() => { if (S.seg !== 'all') window.scrollTo(0, document.documentElement.scrollHeight); });
}

// Zoom de la grille : pincer (tactile), Ctrl + molette, ou touches + / −
const COLS = [1, 2, 3, 4, 5, 7, 9, 12];
function defaultCols() { return window.innerWidth < 600 ? 4 : window.innerWidth < 1000 ? 6 : 8; }
let cols = Number(store.get(COLS_STORE)) || defaultCols();
function nearestColsIndex(c) { let best = 0; COLS.forEach((v, i) => { if (Math.abs(v - c) < Math.abs(COLS[best] - c)) best = i; }); return best; }
function setCols(c, anchorEl) {
  const before = anchorEl ? anchorEl.getBoundingClientRect().top : 0;
  cols = c;
  document.documentElement.style.setProperty('--cols', c);
  document.documentElement.style.setProperty('--gap', c >= 9 ? '1px' : '2px');
  store.set(COLS_STORE, c);
  if (anchorEl) window.scrollBy(0, anchorEl.getBoundingClientRect().top - before);
}
setCols(cols);
function zoomGrid(dir, anchor) {
  const i = nearestColsIndex(cols);
  const j = Math.max(1, Math.min(COLS.length - 1, i + dir));
  if (j !== i) setCols(COLS[j], anchor);
}
let pinch = null;
document.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2 && !viewer.isOpen() && e.target.closest('.grid')) {
    const [a, b] = e.touches;
    pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), done: false, anchor: e.target.closest('.tile') };
  }
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (!pinch || e.touches.length !== 2 || pinch.done) return;
  const [a, b] = e.touches;
  const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  if (d / pinch.d > 1.35) { zoomGrid(-1, pinch.anchor); pinch.done = true; }
  else if (d / pinch.d < 0.74) { zoomGrid(1, pinch.anchor); pinch.done = true; }
}, { passive: true });
document.addEventListener('touchend', (e) => { if (e.touches.length < 2) pinch = null; }, { passive: true });
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey || viewer.isOpen()) return;
  const anchor = document.elementFromPoint(e.clientX, e.clientY)?.closest('.tile');
  if (!anchor) return;
  e.preventDefault();
  zoomGrid(e.deltaY < 0 ? -1 : 1, anchor);
}, { passive: false });
document.addEventListener('keydown', (e) => {
  if (viewer.isOpen() || e.target.closest('input, textarea, dialog')) return;
  if (e.key === '+' || e.key === '=') zoomGrid(-1);
  if (e.key === '-') zoomGrid(1);
});

// Défilement rapide
(function scrubber() {
  const sc = $('#scrubber');
  const th = $('#scrubThumb');
  const lab = $('#scrubLabel');
  let hideT;
  const range = () => document.documentElement.scrollHeight - window.innerHeight;
  const place = () => {
    const h = sc.clientHeight - 40;
    th.style.top = `${(window.scrollY / Math.max(1, range())) * h}px`;
  };
  window.addEventListener('scroll', () => {
    if (sc.hidden) return;
    place();
    sc.classList.add('show');
    clearTimeout(hideT);
    hideT = setTimeout(() => sc.classList.remove('show'), 1300);
  }, { passive: true });
  const secs = () => $$('#view-library .day');
  const drag = (y) => {
    const r = sc.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (y - r.top - 20) / (r.height - 40)));
    window.scrollTo(0, f * range());
    place();
    lab.style.top = th.style.top;
    lab.style.marginTop = '20px';
    const all = secs();
    let cur = all[0];
    for (const s of all) { if (s.offsetTop <= window.scrollY + 120) cur = s; else break; }
    lab.textContent = cur ? cur.dataset.label : '';
  };
  sc.addEventListener('pointerdown', (e) => {
    sc.setPointerCapture(e.pointerId);
    sc.classList.add('drag');
    drag(e.clientY);
  });
  sc.addEventListener('pointermove', (e) => { if (sc.classList.contains('drag')) drag(e.clientY); });
  const up = () => sc.classList.remove('drag');
  sc.addEventListener('pointerup', up);
  sc.addEventListener('pointercancel', up);
})();

// ---------------------------------------------------------------------------------------
// Pour toi : Ce jour-là, voyages, récents
// ---------------------------------------------------------------------------------------
function memories() {
  const out = [];
  const now = new Date();
  const items = S.items.filter((it) => it.d);
  // Ce jour-là (±3 jours selon disponibilité)
  for (const win of [0, 3]) {
    const list = items.filter((it) => {
      if (it.d.getFullYear() >= now.getFullYear()) return false;
      const a = new Date(now.getFullYear(), it.d.getMonth(), it.d.getDate());
      return Math.abs(a - new Date(now.getFullYear(), now.getMonth(), now.getDate())) <= win * 86400000;
    });
    if (list.length) {
      const years = [...new Set(list.map((it) => it.d.getFullYear()))].sort((a, b) => b - a);
      out.push({ id: 'onthisday', title: 'Ce jour-là', sub: `${F.dm.format(now)} · ${years.slice(0, 4).join(', ')}`, list });
      break;
    }
  }
  // Voyages (classement automatique, public/groups.js)
  for (const g of groupsAll().groups.filter((x) => x.kind === 'trip' && !x.hidden).slice(0, 12)) {
    out.push({ id: `g:${g.id}`, gid: g.id, title: g.title, sub: g.dates, list: g.items });
  }
  // Meilleurs moments de chaque année
  const years = [...new Set(items.map((it) => it.d.getFullYear()))].sort((a, b) => b - a);
  for (const y of years.slice(0, 6)) {
    const list = items.filter((it) => it.d.getFullYear() === y);
    if (list.length >= 8) out.push({ id: 'year' + y, title: `${y}`, sub: 'Rétrospective de l’année', list });
  }
  return out;
}
function renderForYou() {
  setTitle('Pour toi');
  const el = $('#view-foryou');
  const mem = memories();
  S._mem = mem;
  const recent = S.items.filter((it) => it.d && Date.now() - it.d < 30 * 86400000);
  const added = [...S.items].sort((a, b) => (a.u < b.u ? 1 : -1)).slice(0, 60);
  let html = '';
  if (!S.items.length) html = '<div class="empty"><h2>Rien pour l’instant</h2><p>Tes souvenirs apparaîtront ici dès que tu auras ajouté des photos.</p></div>';
  if (mem.length) html += `<div class="section-title"><h2>Souvenirs</h2></div><div class="rail">${mem.map((m) => cardHtml({ id: m.id, title: m.title, sub: m.sub, list: m.list })).join('')}</div>`;
  if (recent.length) html += `<div class="section-title"><h2>30 derniers jours</h2><button data-go="recent">Tout voir</button></div><div class="rail">${cardHtml({ id: 'recent', title: 'Récemment', sub: plural(recent.length, 'élément'), list: recent })}</div>`;
  if (added.length) html += `<div class="section-title"><h2>Ajoutés récemment</h2><button data-go="added">Tout voir</button></div><div class="grid" style="--cols:${Math.min(6, Math.max(3, cols))}">${added.slice(0, 18).map(tileHtml).join('')}</div>`;
  el.innerHTML = html;
  el._list = added;
  el.onclick = (e) => {
    const go = e.target.closest('[data-go],[data-card]');
    if (!go) return;
    const id = go.dataset.go || go.dataset.card;
    if (id === 'recent') return pushSub({ title: 'Récemment', back: 'Pour toi', grid: true, items: () => S.items.filter((it) => it.d && Date.now() - it.d < 30 * 86400000) });
    if (id === 'added') return pushSub({ title: 'Ajoutés récemment', back: 'Pour toi', grid: true, items: () => [...S.items].sort((a, b) => (a.u < b.u ? 1 : -1)).slice(0, 500) });
    const m = (S._mem || []).find((x) => x.id === id);
    if (m && m.gid) return openGroup(m.gid, 'Pour toi');
    if (m) pushSub({ title: m.title, back: 'Pour toi', grid: true, sub: () => m.sub, items: () => m.list });
  };
}

// ---------------------------------------------------------------------------------------
// Albums
// ---------------------------------------------------------------------------------------
const ICONS = {
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  dups: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16 5.5A2.5 2.5 0 0 0 13.5 3h-8A2.5 2.5 0 0 0 3 5.5v8A2.5 2.5 0 0 0 5.5 16" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
  heart: '<svg viewBox="0 0 24 24"><path d="M12 20s-7.5-4.5-7.5-10A4.2 4.2 0 0 1 12 7.5 4.2 4.2 0 0 1 19.5 10c0 5.5-7.5 10-7.5 10z" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
  video: '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="13" height="12" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16 10.5l5-3v9l-5-3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  selfie: '<svg viewBox="0 0 24 24"><circle cx="12" cy="9" r="3.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 19a6.5 6.5 0 0 1 13 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  shot: '<svg viewBox="0 0 24 24"><rect x="6.5" y="2.5" width="11" height="19" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M10.5 5h3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  raw: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><text x="12" y="15" text-anchor="middle" font-size="6.5" font-weight="800" fill="currentColor" font-family="sans-serif">RAW</text></svg>',
  snap: '<svg viewBox="0 0 24 24"><path d="M12 3.5c3 0 5 2.2 5 5v2.2l1.6-.5c.6.6 0 1.3-1.3 1.8.6 1.7 1.8 3 3.2 3.4-.3.8-1.4 1-2.4 1.1l-.4 1.3c-1.3-.2-2.5.1-3.4.9-.8.6-1.5.8-2.3.8s-1.5-.2-2.3-.8c-.9-.8-2.1-1.1-3.4-.9l-.4-1.3c-1-.1-2.1-.3-2.4-1.1 1.4-.4 2.6-1.7 3.2-3.4-1.3-.5-1.9-1.2-1.3-1.8l1.6.5V8.5c0-2.8 2-5 5-5z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  comment: '<svg viewBox="0 0 24 24"><path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  pano: '<svg viewBox="0 0 24 24"><path d="M3 7c6 2 12 2 18 0v10c-6-2-12-2-18 0z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  map: '<svg viewBox="0 0 24 24"><path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="10" r="2.3" fill="currentColor"/></svg>',
  clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 7.5V12l3 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  album: '<svg viewBox="0 0 24 24"><rect x="4" y="7" width="13" height="13" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4h9.5A2.5 2.5 0 0 1 20 6.5V16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  hidden: '<svg viewBox="0 0 24 24"><path d="M3 12s3.3-6 9-6 9 6 9 6-3.3 6-9 6-9-6-9-6z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M4 20L20 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  broom: '<svg viewBox="0 0 24 24"><path d="M14.5 3.5l-4 7M6 13h9l2.5 7.5h-14z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/><path d="M8.5 20.5l1-4M12.5 20.5l.5-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  spark: '<svg viewBox="0 0 24 24"><path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" fill="currentColor"/></svg>',
};
const SMART = [
  { id: 'videos', name: 'Vidéos', icon: 'video', f: (it) => it.video },
  { id: 'selfies', name: 'Selfies', icon: 'selfie', f: (it) => it.selfie },
  { id: 'shots', name: 'Captures d’écran', icon: 'shot', f: (it) => it.shot },
  { id: 'pano', name: 'Panoramas', icon: 'pano', f: (it) => it.pano },
  { id: 'raw', name: 'RAW', icon: 'raw', f: (it) => it.raw },
  { id: 'snap', name: 'Snapchat', icon: 'snap', f: (it) => it.snap },
  { id: 'comments', name: 'Avec commentaires', icon: 'comment', f: (it) => hasComments(it.b) },
];
function openSmart(id) {
  const s = SMART.find((x) => x.id === id);
  if (s) pushSub({ title: s.name, back: 'Albums', grid: true, items: () => S.items.filter(s.f) });
}
function openFavorites(back = 'Albums') {
  pushSub({ title: 'Favoris', back, grid: true, offlineId: '__fav', emptyTitle: 'Aucun favori', emptyText: 'Touche ♡ sur une photo pour l’ajouter ici.', items: () => S.items.filter((it) => S.favs.has(it.b)) });
}
function openMapView(center, back = 'Albums') {
  pushSub({ title: 'Lieux', back, map: true, center, items: () => S.items.filter((it) => it.m && it.m.g) });
}
function openAlbum(id) {
  const a = S.lib.albums.find((x) => x.id === id);
  if (a) pushSub({ title: a.name, back: 'Albums', grid: true, album: a, offlineId: id, items: () => { const cur = S.lib.albums.find((x) => x.id === id); return cur ? albumItems(cur) : []; } });
}
function renderAlbums() {
  setTitle('Albums');
  const el = $('#view-albums');
  const favs = S.items.filter((it) => S.favs.has(it.b));
  const geo = S.items.filter((it) => it.m && it.m.g);
  const recentAdded = [...S.items].sort((a, b) => (a.u < b.u ? 1 : -1));
  const albumCard = (id, name, list, icon) => {
    const cover = thumbUrl(list.find((it) => thumbUrl(it)));
    return `<button class="album" data-album="${esc(id)}"><div class="cover">${cover ? `<img loading="lazy" alt="" src="${cover}">` : ICONS[icon || 'album']}</div><b>${esc(name)}</b><span>${list.length.toLocaleString('fr-FR')}</span></button>`;
  };
  let html = `<div class="section-title"><h2>Mes albums</h2>${isAdmin() ? '<button data-act="newalbum">+ Nouvel album</button>' : ''}</div><div class="albums">`;
  html += albumCard('__fav', 'Favoris', favs, 'heart');
  html += albumCard('__recent', 'Ajoutés récemment', recentAdded.slice(0, 500), 'clock');
  html += S.lib.albums.map((a) => albumCard(a.id, a.name, albumItems(a))).join('');
  html += '</div>';
  html += groupsSectionHtml();
  const people = personsList();
  if (people.length) {
    html += `<div class="section-title"><h2>Personnes</h2>${people.length > 8 ? '<button data-album="__people">Tout voir</button>' : ''}</div><div class="rail people">${people.slice(0, 12).map(personHtml).join('')}</div>`;
  }
  html += `<div class="section-title"><h2>Lieux</h2></div><div style="padding:0 16px"><button class="card wide" data-album="__map" style="aspect-ratio:21/9">${mosaicHtml(geo)}<div class="shade"></div><div class="cap"><b>Carte</b><span>${plural(geo.length, 'élément localisé', 'éléments localisés')}${topPlaces(geo, 3).length ? ' · ' + topPlaces(geo, 3).join(', ') : ''}</span></div></button></div>`;
  const G = groupsAll();
  if (G.places.length) html += `${G.places.length > 1 ? `<div class="section-title" style="margin-top:14px"><span></span><button data-album="__glist:place">Toutes les villes (${G.places.length.toLocaleString('fr-FR')})</button></div>` : ''}<div class="rail">${G.places.slice(0, 10).map((g) => groupCard(g)).join('')}</div>`;
  if (G.seasons.length) html += `<div class="section-title"><h2>Saisons</h2>${G.seasons.length > 1 ? `<button data-album="__glist:season">Tout voir (${G.seasons.length})</button>` : ''}</div><div class="rail">${G.seasons.slice(0, 8).map((g) => groupCard(g)).join('')}</div>`;
  if (isAdmin()) {
    const nd = dupGroups().reduce((n, g) => n + g.length - 1, 0);
    html += `<div class="section-title"><h2>Utilitaires</h2></div><div class="list">
      <button data-album="__dups"><span class="ic">${ICONS.dups}</span><span class="n">Doublons</span><span class="c">${nd.toLocaleString('fr-FR')}</span><span class="chev">›</span></button>
      <button data-album="__hidden"><span class="ic">${ICONS.hidden}</span><span class="n">Masqués</span><span class="c">🔒</span><span class="chev">›</span></button>
      <button data-album="__clean"><span class="ic">${ICONS.broom}</span><span class="n">Grand ménage</span><span class="c">${AI.A.loaded && cleanCount() ? cleanCount().toLocaleString('fr-FR') : ''}</span><span class="chev">›</span></button>
      <button data-album="__trash"><span class="ic">${ICONS.trash}</span><span class="n">Supprimés récemment</span><span class="c">${S.trash.length.toLocaleString('fr-FR')}</span><span class="chev">›</span></button>
      <button data-album="__ai"><span class="ic">${ICONS.spark}</span><span class="n">Analyse sur cet appareil</span><span class="c">${aiBadge()}</span><span class="chev">›</span></button></div>`;
  }
  html += '<div class="section-title"><h2>Types de médias</h2></div><div class="list">';
  for (const s of SMART) {
    const n = S.items.filter(s.f).length;
    if (!n && !['videos'].includes(s.id)) continue;
    html += `<button data-album="__smart:${s.id}"><span class="ic">${ICONS[s.icon]}</span><span class="n">${s.name}</span><span class="c">${n.toLocaleString('fr-FR')}</span><span class="chev">›</span></button>`;
  }
  html += '</div>';
  el.innerHTML = html;
  el.onclick = async (e) => {
    if (e.target.closest('[data-act="newalbum"]')) {
      const name = await prompt2('Nouvel album', '', 'Créer');
      if (name) { await mutateLib((l) => l.albums.unshift({ id: 'a' + Date.now().toString(36), name, items: [], created: new Date().toISOString() })); renderAlbums(); }
      return;
    }
    const hit = e.target.closest('[data-album],[data-card]');
    const a = hit && (hit.dataset.album || hit.dataset.card);
    if (!a) return;
    if (a.startsWith('__g:')) openGroup(a.slice(4), 'Albums');
    else if (a.startsWith('__glist:')) openGroupList(a.slice(8));
    else if (a === '__fav') openFavorites();
    else if (a === '__recent') pushSub({ title: 'Ajoutés récemment', back: 'Albums', grid: true, items: () => [...S.items].sort((x, y) => (x.u < y.u ? 1 : -1)).slice(0, 500) });
    else if (a === '__map') openMapView();
    else if (a === '__trash') openTrash();
    else if (a === '__dups') openDups();
    else if (a === '__hidden') openHidden();
    else if (a === '__clean') openClean();
    else if (a === '__ai') showAnalysis();
    else if (a === '__people') pushSub({ title: 'Personnes', back: 'Albums', people: true, items: () => [] });
    else if (a.startsWith('__person:')) openPerson(a.slice(9));
    else if (a.startsWith('__smart:')) openSmart(a.slice(8));
    else openAlbum(a);
  };
}

// ---------------------------------------------------------------------------------------
// Classement automatique : voyages, sorties, évènements, lieux, saisons (public/groups.js).
// Les groupes sont recalculés sur l'appareil ; seules les retouches (nom, fusion, masqué,
// photos retirées) sont enregistrées dans state/library.json → groups. Aucun original n'est touché.
// ---------------------------------------------------------------------------------------
let groupsCache = null;
function groupsAll() {
  const ai = AI.A.loaded ? `${Object.keys(AI.A.ai.t).length}:${AI.A.people.persons.map((p) => p.name || '').join(',')}` : '';
  const key = `${S._stv}|${S.items.length}|${Object.keys(S.places).length}|${S.libEtag}|${ai}`;
  if (groupsCache && groupsCache.key === key) return groupsCache.v;
  const v = computeGroups(S.items, {
    placeOf,
    tagsOf: (b) => { const t = AI.A.loaded && AI.A.ai.t[b]; return t ? String(t).split(',').map(Number) : null; },
    peopleOf: (b) => (AI.A.loaded ? (AI.A.people.f[b] || []).map((f) => f[0]).filter(Boolean) : []),
    personName: (id) => (personById(id) || {}).name || '',
    edits: Array.isArray(S.lib.groups) ? S.lib.groups : [],
  });
  v.byId = new Map([...v.groups, ...v.places, ...v.seasons].map((g) => [g.id, g]));
  v.titlesOf = new Map();
  const KW = { trip: 'voyage voyages vacances', outing: 'sortie sorties', event: 'evenement evenements' };
  for (const g of v.groups) for (const it of g.items) { if (!v.titlesOf.has(it.b)) v.titlesOf.set(it.b, []); v.titlesOf.get(it.b).push(g.title, KW[g.kind]); }
  groupsCache = { key, v };
  return v;
}
const groupById = (id) => groupsAll().byId.get(id) || null;
const GROUP_LISTS = {
  trip: { title: 'Voyages', one: 'voyage', pick: (G) => G.groups.filter((g) => g.kind === 'trip'), emptyText: 'Les voyages apparaissent dès que des photos ont été prises à plus de 60 km de chez toi pendant au moins deux jours (position GPS de l’appareil photo).' },
  event: { title: 'Évènements', one: 'évènement', pick: (G) => G.groups.filter((g) => g.kind !== 'trip'), emptyText: 'Une soirée, un anniversaire ou une journée loin de chez toi avec beaucoup de photos devient un évènement.' },
  place: { title: 'Lieux', one: 'lieu', pick: (G) => G.places, emptyText: 'Les villes où tu as pris au moins 15 photos apparaissent ici.' },
  season: { title: 'Saisons', one: 'saison', pick: (G) => G.seasons, emptyText: '' },
};
function groupCard(g, extra = '') {
  return cardHtml({ id: `__g:${g.id}`, title: g.title, sub: g.sub, list: g.items }).replace('class="card', `class="card${extra}`);
}
function groupsSectionHtml() {
  const G = groupsAll();
  const rail = (gs) => `<div class="rail">${gs.slice(0, 10).map((g) => groupCard(g)).join('')}</div>`;
  const head = (title, kind, n) => `<div class="section-title"><h2>${title}</h2>${n > 1 ? `<button data-album="__glist:${kind}">Tout voir (${n.toLocaleString('fr-FR')})</button>` : ''}</div>`;
  const trips = GROUP_LISTS.trip.pick(G).filter((g) => !g.hidden);
  const evs = GROUP_LISTS.event.pick(G).filter((g) => !g.hidden);
  let html = '';
  if (trips.length) html += head('Voyages', 'trip', trips.length) + rail(trips);
  if (evs.length) html += head('Évènements et sorties', 'event', evs.length) + rail(evs);
  if (!trips.length && !evs.length && S.items.length && isAdmin()) {
    html += `<div class="section-title"><h2>Voyages et évènements</h2></div><p class="muted" style="margin:0 16px">${esc(GROUP_LISTS.trip.emptyText)}</p>`;
  }
  return html;
}
function openGroupList(kind, back = 'Albums') {
  const L = GROUP_LISTS[kind];
  if (L) pushSub({ title: L.title, back, groupList: kind, pick: new Set(), items: () => [] });
}
function openGroup(id, back) {
  const g = groupById(id);
  if (!g) return toast('Ce groupe n’existe plus.');
  const sub = {
    gid: id, title: g.title, back, grid: true, group: true,
    sub: () => { const x = groupById(sub.gid); return x ? x.sub : ''; },
    items: () => { const x = groupById(sub.gid); return x ? x.items : []; },
  };
  pushSub(sub);
}
/** Crée ou met à jour la retouche d'un groupe. Renvoie l'identifiant (nouveau si c'était un groupe automatique). */
async function editGroup(g, fn) {
  let id = g.rec ? g.rec.id : null;
  await mutateLib((l) => {
    l.groups = Array.isArray(l.groups) ? l.groups : [];
    let r = id && l.groups.find((x) => x.id === id);
    if (!r) { id = 'g' + Date.now().toString(36); r = { id }; l.groups.push(r); }
    if (!r.merge || g.from < r.from) r.from = g.from;
    if (!r.merge || g.to > r.to) r.to = g.to;
    fn(r);
    if (!r.name && !r.hide && !r.merge && !(r.out && r.out.length)) l.groups = l.groups.filter((x) => x !== r);
  });
  groupsCache = null;
  if (groupById(id)) return id;
  // plus aucune retouche : le groupe a repris son identifiant automatique
  const back = groupsAll().groups.find((x) => !x.rec && x.kind === g.kind && x.from <= g.to && x.to >= g.from);
  return back ? back.id : id;
}
async function renameGroup(sub) {
  const g = groupById(sub.gid);
  if (!g) return;
  const name = await prompt2('Renommer', g.title, 'Renommer');
  if (name == null) return;
  sub.gid = await editGroup(g, (r) => { if (name && name !== g.autoTitle) r.name = name; else delete r.name; });
  sub.title = (groupById(sub.gid) || g).title;
  renderSub();
}
async function mergeGroups(ids) {
  const gs = ids.map(groupById).filter(Boolean).sort((a, b) => a.start - b.start);
  if (gs.length < 2) return false;
  const from = gs.reduce((m, g) => (g.from < m ? g.from : m), gs[0].from);
  const to = gs.reduce((m, g) => (g.to > m ? g.to : m), gs[0].to);
  const between = groupsAll().groups.filter((g) => !ids.includes(g.id) && g.from <= to && g.to >= from);
  if (between.length && !await ask('Fusionner aussi ce qui est entre les deux ?', `${between.map((g) => `« ${g.title} »`).join(', ')} ${between.length > 1 ? 'sont' : 'est'} entre ces dates et ${between.length > 1 ? 'seront' : 'sera'} aussi réuni${between.length > 1 ? 's' : ''} dans le même groupe.`, 'Fusionner', false)) return false;
  const name = await prompt2('Nom du groupe', gs.find((g) => g.renamed)?.title || [...new Set(gs.map((g) => g.title))].slice(0, 3).join(' et '), 'Fusionner');
  if (name == null) return false;
  const old = new Set([...gs, ...between].map((g) => g.rec && g.rec.id).filter(Boolean));
  const out = [...new Set([...gs, ...between].flatMap((g) => (g.rec && g.rec.out) || []))];
  await mutateLib((l) => {
    l.groups = (Array.isArray(l.groups) ? l.groups : []).filter((r) => !old.has(r.id));
    l.groups.push({ id: 'g' + Date.now().toString(36), from, to, merge: true, ...(name ? { name } : {}), ...(out.length ? { out } : {}) });
  });
  groupsCache = null;
  toast(`${plural(gs.length + between.length, 'groupe fusionné', 'groupes fusionnés')}`);
  return true;
}
async function saveGroupAsAlbum(g) {
  const time = isTimeKind(g.kind) && !g.renamed ? ` · ${cap(F.month.format(g.start))}` : '';
  const name = await prompt2('Enregistrer comme album', g.title + time, 'Créer l’album');
  if (!name) return;
  const id = 'a' + Date.now().toString(36);
  await mutateLib((l) => l.albums.unshift({ id, name, items: withLive(g.items.map((it) => it.b)), created: new Date().toISOString() }));
  toast(`Album « ${name} » créé`);
}
function renderGroupList(el, sub) {
  const L = GROUP_LISTS[sub.groupList];
  const all = L.pick(groupsAll());
  const hiddenN = all.filter((g) => g.hidden).length;
  const list = all.filter((g) => !!g.hidden === !!sub.showHidden);
  const timed = sub.groupList === 'trip' || sub.groupList === 'event';
  setTitle(sub.showHidden ? `${L.title} masqués` : L.title, plural(list.length, L.one));
  let chips = '';
  if (isAdmin() && timed && !sub.showHidden && list.length > 1) chips += sub.merging
    ? `<button class="chip primary" data-act="domerge"${sub.pick.size < 2 ? ' disabled' : ''}>Fusionner${sub.pick.size ? ` (${sub.pick.size})` : ''}</button><button class="chip" data-act="merge">Annuler</button>`
    : '<button class="chip" data-act="merge">Fusionner…</button>';
  if (isAdmin() && timed && (hiddenN || sub.showHidden)) chips += `<button class="chip" data-act="showhidden">${sub.showHidden ? 'Voir les groupes affichés' : `Masqués (${hiddenN})`}</button>`;
  let html = chips ? `<div class="chips" style="padding:12px 16px 0">${chips}</div>` : '';
  if (sub.merging) html += '<p class="muted" style="margin:10px 16px 0">Touche les groupes à réunir en un seul (par exemple deux parties du même voyage).</p>';
  if (!list.length) html += `<div class="empty"><h2>${sub.showHidden ? 'Aucun groupe masqué' : `Aucun ${L.one} pour l’instant`}</h2><p>${esc(sub.showHidden ? '' : L.emptyText)}</p></div>`;
  else if (timed) {
    let y = null;
    for (const g of list) {
      if (g.start.getFullYear() !== y) { if (y !== null) html += '</div>'; y = g.start.getFullYear(); html += `<div class="section-title"><h2>${y}</h2></div><div class="cards groups">`; }
      html += groupCard(g, sub.pick.has(g.id) ? ' picked' : '');
    }
    html += '</div>';
  } else html += `<div class="cards groups">${list.map((g) => groupCard(g)).join('')}</div>`;
  el.innerHTML = html;
  el.onclick = async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'merge') { sub.merging = !sub.merging; sub.pick.clear(); return renderSub(); }
    if (act === 'showhidden') { sub.showHidden = !sub.showHidden; return renderSub(); }
    if (act === 'domerge') {
      try { if (await mergeGroups([...sub.pick])) { sub.merging = false; sub.pick.clear(); } } catch (err) { toast(err.message); }
      return renderSub();
    }
    const c = e.target.closest('[data-card]')?.dataset.card;
    if (!c || !c.startsWith('__g:')) return;
    const id = c.slice(4);
    if (sub.merging) { if (sub.pick.has(id)) sub.pick.delete(id); else sub.pick.add(id); return renderSub(); }
    openGroup(id, L.title);
  };
}
/** Boutons d'un groupe ouvert. */
function groupChips(sub) {
  const g = groupById(sub.gid);
  if (!g || !isAdmin()) return '';
  let h = '<button class="chip" data-act="galbum">Enregistrer comme album</button>';
  if (isTimeKind(g.kind)) {
    h += '<button class="chip" data-act="grename">Renommer</button>';
    if (g.renamed) h += '<button class="chip" data-act="gautoname">Nom automatique</button>';
    if (g.merged) h += '<button class="chip" data-act="gunmerge">Défaire la fusion</button>';
    h += `<button class="chip" data-act="ghide">${g.hidden ? 'Ne plus masquer' : 'Masquer ce groupe'}</button>`;
  }
  return h;
}
async function groupAction(act, sub) {
  const g = groupById(sub.gid);
  if (!g) return;
  if (act === 'galbum') return saveGroupAsAlbum(g);
  if (act === 'grename') return renameGroup(sub);
  if (act === 'gautoname') { sub.gid = await editGroup(g, (r) => { delete r.name; }); sub.title = (groupById(sub.gid) || g).title; return renderSub(); }
  if (act === 'gunmerge') {
    await mutateLib((l) => { l.groups = (l.groups || []).filter((r) => r.id !== g.id); });
    groupsCache = null;
    toast('Fusion défaite');
    return history.back();
  }
  if (act === 'ghide') {
    const on = !g.hidden;
    sub.gid = await editGroup(g, (r) => { if (on) r.hide = true; else delete r.hide; });
    toast(on ? 'Groupe masqué (toujours visible dans « Masqués » de la liste)' : 'Groupe de nouveau affiché');
    if (on) return history.back();
    return renderSub();
  }
}
async function removeFromGroup(bs) {
  const sub = S.stack[S.stack.length - 1];
  const g = sub && groupById(sub.gid);
  if (!g) return;
  sub.gid = await editGroup(g, (r) => { r.out = [...new Set([...(r.out || []), ...withLive(bs)])]; });
  toast(`${plural(bs.length, 'élément retiré', 'éléments retirés')} du groupe (toujours dans ta photothèque)`);
  refreshAll();
}

// ---------------------------------------------------------------------------------------
// Recherche
// ---------------------------------------------------------------------------------------
const MONTHS = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'];
const SEASONS = { hiver: [11, 0, 1], printemps: [2, 3, 4], ete: [5, 6, 7], automne: [8, 9, 10] };
function searchText(it) {
  if (it._st && it._stv === S._stv) return it._st;
  const parts = [it.n, it.m && it.m.on, it.m && it.m.cam, it.m && it.m.src];
  if (it.d) {
    parts.push(MONTHS[it.d.getMonth()], String(it.d.getFullYear()), F.long.format(it.d));
    for (const [s, ms] of Object.entries(SEASONS)) if (ms.includes(it.d.getMonth())) parts.push(s);
  }
  const p = placeOf(it);
  if (p) parts.push(p.c, p.r, p.p);
  if (it.video) parts.push('video videos film');
  else parts.push('photo photos');
  if (S.favs.has(it.b)) parts.push('favori favoris coeur');
  if (it.selfie) parts.push('selfie');
  if (it.shot) parts.push('capture ecran screenshot');
  if (it.raw) parts.push('raw dng');
  if (it.snap) parts.push('snapchat snap');
  if (it.pano) parts.push('panorama');
  for (const a of S.lib.albums) if (a.items.includes(it.b)) parts.push(a.name);
  const gt = groupsAll().titlesOf.get(it.b);
  if (gt) parts.push(...gt);
  const cs = S.comments[it.b];
  if (cs) { for (const c of cs) parts.push(c.t, c.r, c.by); if (hasComments(it.b)) parts.push('commentaire commentaires'); }
  if (AI.A.loaded) {
    parts.push(...AI.tagsOf(it.b));
    for (const f of AI.A.people.f[it.b] || []) { const p = f[0] && personById(f[0]); if (p && p.name) parts.push(p.name); }
  }
  it._st = norm(parts.filter(Boolean).join(' '));
  it._stv = S._stv;
  return it._st;
}
function renderSearch() {
  setTitle('Recherche');
  const el = $('#view-search');
  if (!el._built) {
    el._built = true;
    el.innerHTML = `<div class="searchbox"><label><svg viewBox="0 0 24 24" width="18" height="18"><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M15.5 15.5l5 5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>
      <input id="q" type="search" placeholder="Lieux, dates, personnes, plage, chien…" autocomplete="off" enterkeyhint="search"></label></div><div id="sres"></div>`;
    const q = $('#q');
    let t;
    q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(runSearch, 120); });
    el.addEventListener('click', (e) => {
      const c = e.target.closest('[data-q]');
      if (c) { q.value = c.dataset.q; runSearch(); }
      if (e.target.closest('[data-ai]')) showAnalysis();
    });
  }
  S._stv = (S._stv || 0) + 1;
  runSearch();
}
function runSearch() {
  const q = $('#q').value;
  const out = $('#sres');
  const terms = norm(q).split(/\s+/).filter(Boolean);
  if (!terms.length) {
    const count = (f) => S.items.filter(f).length;
    const placeCounts = new Map();
    for (const it of S.items) { const p = placeOf(it); if (p) { const n = placeName(p); placeCounts.set(n, (placeCounts.get(n) || 0) + 1); } }
    const countries = new Map();
    for (const it of S.items) { const p = placeOf(it); if (p && p.p) countries.set(p.p, (countries.get(p.p) || 0) + 1); }
    const years = new Map();
    for (const it of S.items) if (it.d) years.set(it.d.getFullYear(), (years.get(it.d.getFullYear()) || 0) + 1);
    const cams = new Map();
    for (const it of S.items) if (it.m && it.m.cam) cams.set(it.m.cam, (cams.get(it.m.cam) || 0) + 1);
    const chip = (label, n, query = label) => `<button class="chip" data-q="${esc(query)}">${esc(label)}<small>${n}</small></button>`;
    let html = '';
    if (placeCounts.size) html += `<div class="section-title"><h2>Lieux</h2></div><div class="chips">${[...placeCounts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n, c]) => chip(n, c)).join('')}${[...countries].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n, c]) => chip(n, c)).join('')}</div>`;
    if (years.size) html += `<div class="section-title"><h2>Années</h2></div><div class="chips">${[...years].sort((a, b) => b[0] - a[0]).map(([y, c]) => chip(String(y), c)).join('')}</div>`;
    html += `<div class="section-title"><h2>Types</h2></div><div class="chips">${[
      ['Vidéos', count((it) => it.video), 'video'], ['Favoris', count((it) => S.favs.has(it.b)), 'favori'], ['Selfies', count((it) => it.selfie), 'selfie'],
      ['Captures d’écran', count((it) => it.shot), 'capture'], ['Snapchat', count((it) => it.snap), 'snapchat'], ['RAW', count((it) => it.raw), 'raw'],
    ].filter((x) => x[1]).map(([l, n, qq]) => chip(l, n, qq)).join('')}</div>`;
    const people = personsList().filter((p) => p.name);
    if (people.length) html += `<div class="section-title"><h2>Personnes</h2></div><div class="chips">${people.slice(0, 12).map((p) => chip(p.name, p.photos)).join('')}</div>`;
    const tagCounts = new Map();
    for (const it of S.items) for (const t of AI.tagsOf(it.b)) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    if (tagCounts.size) html += `<div class="section-title"><h2>Ce qu’il y a sur les photos</h2></div><div class="chips">${[...tagCounts].sort((a, b) => b[1] - a[1]).slice(0, 18).map(([t, c]) => chip(cap(t.split(' ')[0]), c, t.split(' ')[0])).join('')}</div>`;
    else if (isAdmin()) html += '<p class="result-count" style="margin-top:18px"><button class="chip" data-ai="1">✨ Chercher aussi par ce qu’il y a sur les photos (plage, chien, gâteau…)</button></p>';
    if (cams.size) html += `<div class="section-title"><h2>Appareils</h2></div><div class="chips">${[...cams].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n, c]) => chip(n, c)).join('')}</div>`;
    html += '<p class="result-count" style="margin-top:18px">Astuce : combine les mots, par ex. « Marseille 2022 », « vidéo été », « juin snapchat ».</p>';
    out.innerHTML = html;
    return;
  }
  const res = S.items.filter((it) => { const st = searchText(it); return terms.every((t) => st.includes(t)); });
  out.innerHTML = `<div class="result-count">${plural(res.length, 'résultat')}</div><div id="sgrid"></div>`;
  if (res.length) renderDays($('#sgrid'), res, { groupBy: 'month' });
}

// ---------------------------------------------------------------------------------------
// Sélection multiple
// ---------------------------------------------------------------------------------------
function startSelect() {
  S.selecting = true;
  S.sel.clear();
  document.body.classList.add('selecting');
  $$('.day-h .selall').forEach((b) => (b.hidden = false));
  $('#selectBtn').textContent = 'Annuler';
  $('#selectBtn').classList.add('on');
  updateSel();
  updateChrome();
}
function endSelect() {
  S.selecting = false;
  S.sel.clear();
  document.body.classList.remove('selecting');
  $$('.tile.sel').forEach((t) => t.classList.remove('sel'));
  $$('.day-h .selall').forEach((b) => (b.hidden = true));
  $('#selectBtn').textContent = 'Sélectionner';
  $('#selectBtn').classList.remove('on');
  updateChrome();
}
function updateSel() {
  const n = S.sel.size;
  $('#selCount').textContent = n ? plural(n, 'élément sélectionné', 'éléments sélectionnés') : 'Sélectionne des éléments';
  $$('#selbar button').forEach((b) => (b.disabled = !n));
  const allFav = n && [...S.sel].every((b) => S.favs.has(b));
  const fb = $('#selbar [data-sel="fav"]');
  fb.style.color = allFav ? 'var(--heart)' : '';
  const inTrash = !!S.stack[S.stack.length - 1]?.trash;
  $$('.admin-only', $('#selbar')).forEach((b) => (b.hidden = !isAdmin() || (inTrash ? !b.matches('.trash-only,[data-sel="delete"],[data-sel="download"]') : b.matches('.trash-only'))));
  const cleanView = !!S.stack[S.stack.length - 1]?.clean;
  if (cleanView) $$('#selbar [data-sel]').forEach((b) => (b.hidden = b.dataset.sel !== 'delete'));
  $$('#selbar [data-sel="share"]').forEach((b) => (b.hidden = inTrash));
}
function toggleTile(tile, force) {
  const b = tile.dataset.b;
  const on = force ?? !S.sel.has(b);
  if (on) S.sel.add(b); else S.sel.delete(b);
  $$(`.tile[data-b="${b}"]`).forEach((t) => t.classList.toggle('sel', on));
}
$('#selectBtn').onclick = () => (S.selecting ? endSelect() : startSelect());

// Clic sur une tuile : ouvre la visionneuse, ou sélectionne
document.addEventListener('click', (e) => {
  const all = e.target.closest('.selall');
  if (all) {
    const sec = all.closest('.day');
    const tiles = $$('.tile', sec);
    const on = !tiles.every((t) => S.sel.has(t.dataset.b));
    tiles.forEach((t) => toggleTile(t, on));
    updateSel();
    return;
  }
  const tile = e.target.closest('.tile');
  if (!tile || e.target.closest('#viewer')) return;
  if (S.selecting) { if (!dragSel.moved) toggleTile(tile); updateSel(); return; }
  const container = tile.closest('[id^="view-"]');
  let list = (tile.closest('#sgrid') || tile.closest('#view-sub > div:last-child') || container)._list || S.items;
  if (container.id === 'view-library') list = $('#view-library')._list || S.items;
  const i = list.findIndex((it) => it.b === tile.dataset.b);
  openViewer(list, Math.max(0, i));
});
// Glisser pour sélectionner plusieurs tuiles d'un coup
const dragSel = { on: false, moved: false, to: true };
document.addEventListener('pointerdown', (e) => {
  dragSel.moved = false;
  if (!S.selecting || e.pointerType === 'touch') return;
  const t = e.target.closest('.tile');
  if (!t) return;
  dragSel.on = true;
  dragSel.to = !S.sel.has(t.dataset.b);
  dragSel.start = t;
});
document.addEventListener('pointermove', (e) => {
  if (!dragSel.on) return;
  const t = document.elementFromPoint(e.clientX, e.clientY)?.closest('.tile');
  if (!t) return;
  if (t !== dragSel.start || dragSel.moved) {
    if (!dragSel.moved) { toggleTile(dragSel.start, dragSel.to); dragSel.moved = true; }
    toggleTile(t, dragSel.to);
    updateSel();
  }
});
document.addEventListener('pointerup', () => { dragSel.on = false; setTimeout(() => (dragSel.moved = false), 0); });

$('#selbar').addEventListener('click', async (e) => {
  const act = e.target.closest('[data-sel]')?.dataset.sel;
  const bs = [...S.sel];
  if (!act || !bs.length) return;
  const items = bs.map((b) => S.byB.get(b) || S.trash.find((it) => it.b === b)).filter(Boolean);
  try {
    if (act === 'fav') await setFav(bs, !bs.every((b) => S.favs.has(b)));
    if (act === 'album') await addToAlbum(bs);
    if (act === 'download') await downloadItems(items);
    if (act === 'share') await shareItems(items);
    if (act === 'link') { await createTransfer(items); return; }
    if (act === 'more') { await moreActions(items); return; }
    if (act === 'delete') {
      const sub = S.stack[S.stack.length - 1];
      if (sub && sub.album) {
        const choice = await new Promise((resolve) => dialog(`<h2>${plural(bs.length, 'élément')}</h2><p>Retirer de l’album « ${esc(sub.album.name)} » ou supprimer de la photothèque (récupérable ${TRASH_DAYS} jours) ?</p>
          <div class="row"><button class="btn" value="no">Annuler</button><button class="btn" value="remove">Retirer de l’album</button><button class="btn danger" value="delete">Supprimer</button></div>`, resolve));
        if (choice === 'remove') {
          await mutateLib((l) => { const a = l.albums.find((x) => x.id === sub.album.id); if (a) a.items = a.items.filter((b) => !S.sel.has(b)); });
          endSelect(); refreshAll(); return;
        }
        if (choice !== 'delete') return;
      } else if (sub && sub.trash) {
        if (!await ask(`Effacer ${plural(bs.length, 'élément')} définitivement ?`, 'Les originaux seront effacés du stockage. Cette action est irréversible.')) return;
        await purgeItems(bs);
        endSelect();
        return;
      } else if (!await ask(`Supprimer ${plural(bs.length, 'élément')} ?`, `Ils iront dans « Supprimés récemment » : tu pourras les récupérer pendant ${TRASH_DAYS} jours.`)) return;
      await deleteItems(bs);
    }
    if (act === 'restore') await restoreItems(bs);
    if (act !== 'share' && act !== 'download') endSelect();
  } catch (err) {
    toast(err.message);
  }
});

// ---------------------------------------------------------------------------------------
// Actions sur les fichiers
// ---------------------------------------------------------------------------------------
const fileCache = new Map();
export function fileInfo(b) {
  if (!fileCache.has(b)) {
    // sans réseau : l'aperçu gardé sur l'appareil (albums « hors ligne »)
    const p = api(`/api/file?b=${encodeURIComponent(b)}`).catch(async (e) => {
      if (e.status) throw e;
      const off = await offlineFileInfo(b);
      if (off) { setTimeout(() => fileCache.delete(b), 0); return off; } // de retour en ligne : vrais liens
      throw new Error('Pas de connexion : cette photo n’est pas gardée hors ligne.');
    });
    p.catch(() => fileCache.delete(b));
    fileCache.set(b, p);
    setTimeout(() => fileCache.delete(b), 50 * 60 * 1000); // les liens expirent après 1 h
  }
  return fileCache.get(b);
}
async function downloadItems(items) {
  toast(items.length > 1 ? `Téléchargement de ${items.length} originaux…` : 'Téléchargement de l’original…');
  for (const it of items) {
    const f = await fileInfo(it.b);
    const a = document.createElement('a');
    a.href = f.dl;
    a.download = it.n;
    document.body.appendChild(a);
    a.click();
    a.remove();
    await new Promise((r) => setTimeout(r, 700));
  }
}
async function shareItems(items) {
  const total = items.reduce((s, it) => s + it.s, 0);
  if (!navigator.canShare || total > 300 * 1024 * 1024) return downloadItems(items);
  toast('Préparation du partage…', 20000);
  const files = [];
  for (const it of items) {
    const f = await fileInfo(it.b);
    const blob = await (await fetch(f.o)).blob();
    files.push(new File([blob], (f.meta && f.meta.originalName) || it.n, { type: blob.type || 'application/octet-stream' }));
  }
  $('#toast').hidden = true;
  if (!navigator.canShare({ files })) return downloadItems(items);
  try { await navigator.share({ files }); } catch (e) { if (e.name !== 'AbortError') toast(`Partage impossible : ${e.message}`); }
}
const TRASH_DAYS = 30;
async function trashCall(bs, action) {
  for (let i = 0; i < bs.length; i += 200) await api('/api/delete', { method: 'POST', body: { bs: bs.slice(i, i + 200), action } });
}
/** Met dans « Supprimés récemment » (récupérable pendant 30 jours). */
async function deleteItems(bs) {
  toast('Suppression…', 30000);
  bs = withLive(bs); // une Live Photo part avec sa vidéo
  await trashCall(bs, 'trash');
  const gone = new Set(bs);
  const now = Date.now();
  S.trash = [...[...S.items, ...S.hiddenItems, ...(S.liveVids || [])].filter((it) => gone.has(it.b)).map((it) => ({ ...it, x: now })), ...S.trash];
  S.items = S.items.filter((it) => !gone.has(it.b));
  S.hiddenItems = S.hiddenItems.filter((it) => !gone.has(it.b));
  indexItems();
  toast(`${plural(bs.length, 'élément déplacé', 'éléments déplacés')} dans « Supprimés récemment » (${TRASH_DAYS} jours pour changer d’avis)`);
  refreshAll();
}
async function restoreItems(bs) {
  await trashCall(bs, 'restore');
  const back = new Set(bs);
  S.items = [...S.items, ...S.trash.filter((it) => back.has(it.b)).map(({ x, ...it }) => it)].sort(byDateDesc);
  S.trash = S.trash.filter((it) => !back.has(it.b));
  indexItems();
  toast(plural(bs.length, 'élément récupéré', 'éléments récupérés'));
  refreshAll();
}
/** Efface définitivement (depuis la corbeille). */
async function purgeItems(bs) {
  toast('Suppression définitive…', 30000);
  await trashCall(bs, 'purge');
  const gone = new Set(bs);
  S.trash = S.trash.filter((it) => !gone.has(it.b));
  if (S.lib.favorites.some((b) => gone.has(b)) || S.lib.albums.some((a) => a.items.some((b) => gone.has(b)))) {
    await mutateLib((l) => { l.favorites = l.favorites.filter((b) => !gone.has(b)); l.albums.forEach((a) => (a.items = a.items.filter((b) => !gone.has(b)))); }).catch(() => {});
  }
  toast(plural(bs.length, 'élément effacé définitivement', 'éléments effacés définitivement'));
  refreshAll();
}
const daysLeft = (it) => Math.max(0, Math.ceil(TRASH_DAYS - (Date.now() - it.x) / 86400000));
function openTrash() {
  pushSub({
    title: 'Supprimés récemment', back: 'Albums', grid: true, trash: true,
    emptyTitle: 'Aucun élément', emptyText: `Les éléments supprimés restent ici ${TRASH_DAYS} jours avant d’être effacés définitivement.`,
    sub: (list) => list.length ? `${plural(list.length, 'élément')} · effacés définitivement après ${TRASH_DAYS} jours` : '',
    items: () => [...S.trash].sort(byDateDesc),
  });
}

// ---------------------------------------------------------------------------------------
// Doublons : même empreinte MD5 (ou, à défaut, même taille et même instant de prise de vue)
// ---------------------------------------------------------------------------------------
function dupGroups() {
  const m = new Map();
  for (const it of S.items) {
    const k = it.h ? `h${it.h}:${it.s}` : it.b.startsWith('00000000') ? null : `s${it.s}:${it.b.slice(0, 15)}`;
    if (!k) continue;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(it);
  }
  return [...m.values()].filter((g) => g.length > 1).sort((a, b) => (a[0].b < b[0].b ? 1 : -1));
}
/** L'exemplaire gardé : celui qui est en favori / dans le plus d'albums, sinon le plus ancien envoyé. */
function keeperOf(g) {
  const score = (it) => (S.favs.has(it.b) ? 100 : 0) + S.lib.albums.filter((a) => a.items.includes(it.b)).length * 10 + (thumbUrl(it) ? 1 : 0);
  return [...g].sort((a, b) => score(b) - score(a) || (a.u < b.u ? -1 : 1))[0];
}
async function mergeDups(groups) {
  const drop = [];
  const map = new Map(); // doublon → exemplaire gardé
  for (const g of groups) { const k = keeperOf(g); for (const it of g) if (it !== k) { drop.push(it.b); map.set(it.b, k.b); } }
  if (!drop.length) return;
  // le gardé hérite des favoris et albums des copies
  await mutateLib((l) => {
    const fav = new Set(l.favorites);
    for (const [d, k] of map) if (fav.has(d)) fav.add(k);
    l.favorites = [...fav];
    l.albums.forEach((a) => { const s = new Set(a.items); for (const [d, k] of map) if (s.has(d)) s.add(k); a.items = [...s]; });
  });
  await deleteItems(drop);
}
function openDups() {
  pushSub({ title: 'Doublons', back: 'Albums', dups: true, items: () => dupGroups().flat() });
}
function renderDups(el) {
  const groups = dupGroups();
  const extra = groups.reduce((n, g) => n + g.length - 1, 0);
  const waste = groups.reduce((n, g) => n + g[0].s * (g.length - 1), 0);
  setTitle('Doublons', groups.length ? `${plural(extra, 'copie en trop', 'copies en trop')} · ${fmtSize(waste)}` : '');
  if (!groups.length) { el.innerHTML = '<div class="empty"><h2>Aucun doublon</h2><p>Chaque photo et vidéo n’est présente qu’une fois.</p></div>'; return; }
  const body = document.createElement('div');
  body.innerHTML = `<p class="dup-intro muted">Fusionner garde un seul exemplaire (celui qui est en favori ou dans un album, sinon le premier envoyé) et met les copies dans « Supprimés récemment ».</p>
    <div class="chips" style="padding:0 16px 8px"><button class="chip primary" data-act="mergeall">Tout fusionner (${extra.toLocaleString('fr-FR')})</button></div>
    ${groups.slice(0, 300).map((g, i) => `<section class="dup-group"><div class="dup-h"><span><b>${plural(g.length, 'exemplaire')}</b> · ${fmtSize(g[0].s)}${g[0].d ? ` · ${esc(F.long.format(g[0].d))}` : ''}</span><button class="chip" data-merge="${i}">Fusionner</button></div><div class="grid">${g.map(tileHtml).join('')}</div></section>`).join('')}`;
  body._list = groups.flat();
  el.appendChild(body);
  body.addEventListener('click', async (e) => {
    const all = e.target.closest('[data-act="mergeall"]');
    const one = e.target.closest('[data-merge]');
    if (!all && !one) return;
    try {
      if (all && !await ask('Fusionner tous les doublons ?', `${plural(extra, 'copie', 'copies')} iront dans « Supprimés récemment » (récupérables ${TRASH_DAYS} jours).`, 'Fusionner', false)) return;
      await mergeDups(all ? groups : [groups[+one.dataset.merge]]);
    } catch (err) { toast(err.message); }
  });
}

// ---------------------------------------------------------------------------------------
// Analyse sur l'appareil : personnes, recherche par contenu, grand ménage (voir analyze.js)
// ---------------------------------------------------------------------------------------
const AI = createAnalyzer({
  api, thumbUrl,
  getItems: () => [...S.items, ...S.hiddenItems],
  onChange: () => {
    S._stv = (S._stv || 0) + 1;
    cleanCache = null;
    if (!S.stack.length && S.tab === 'albums' && !$('#view-albums').hidden) renderAlbums();
  },
});
const AI_AUTO = 'photoplus.aiAuto';
const personById = (id) => AI.A.people.persons.find((p) => p.id === id);
function personsList() {
  if (!AI.A.loaded) return [];
  const live = new Set(S.items.map((it) => it.b));
  const cnt = new Map();
  const first = new Map();
  for (const [b, fs] of Object.entries(AI.A.people.f)) {
    if (!live.has(b)) continue;
    for (const id of new Set(fs.map((f) => f[0]).filter(Boolean))) {
      cnt.set(id, (cnt.get(id) || 0) + 1);
      if (!first.has(id)) first.set(id, { b, box: fs.find((f) => f[0] === id).slice(1) });
    }
  }
  return AI.A.people.persons
    .map((p) => ({ ...p, photos: cnt.get(p.id) || 0, face: p.cover && live.has(p.cover.b) ? p.cover : first.get(p.id) }))
    .filter((p) => p.photos >= (p.name ? 1 : 3) && p.face)
    .sort((a, b) => (!!b.name - !!a.name) || b.photos - a.photos);
}
function faceStyle(face) {
  const it = S.byB.get(face.b);
  const url = it && thumbUrl(it);
  if (!url) return '';
  const [x, y, w, h] = face.box;
  const W = (it.m && it.m.w) || 1; const H = (it.m && it.m.h) || 1;
  const r = W / H;
  // carré centré sur le visage, 1,7 fois plus grand
  let side = Math.max(w * r, h) * 1.7; // en hauteurs d'image
  let cw = side / r; let ch = side;
  const k = Math.max(cw, ch, 1); cw /= k; ch /= k;
  const cx = Math.min(1 - cw / 2, Math.max(cw / 2, x + w / 2));
  const cy = Math.min(1 - ch / 2, Math.max(ch / 2, y + h / 2));
  const px = cw >= 1 ? 50 : ((cx - cw / 2) / (1 - cw)) * 100;
  const py = ch >= 1 ? 50 : ((cy - ch / 2) / (1 - ch)) * 100;
  return `background-image:url('${url}');background-size:${(100 / cw).toFixed(1)}% ${(100 / ch).toFixed(1)}%;background-position:${px.toFixed(1)}% ${py.toFixed(1)}%`;
}
function personHtml(p) {
  return `<button class="person" data-album="__person:${esc(p.id)}"><span class="face" style="${faceStyle(p.face)}"></span><b>${esc(p.name || 'Sans nom')}</b><small>${p.photos.toLocaleString('fr-FR')}</small></button>`;
}
function openPerson(id) {
  const p = personById(id);
  if (!p) return;
  pushSub({
    title: p.name || 'Sans nom', back: 'Albums', grid: true, person: p,
    items: () => { const pid = (personById(id) || p).id; return S.items.filter((it) => (AI.A.people.f[it.b] || []).some((f) => f[0] === pid)); },
  });
}
function aiBadge() {
  if (!AI.A.loaded) return '';
  if (AI.A.running && AI.A.progress) return `${Math.round((100 * AI.A.progress.done) / Math.max(1, AI.A.progress.total))} %`;
  const c = AI.counts();
  return c.total && Math.min(c.tags, c.faces) >= c.total ? '✓' : '';
}
async function showAnalysis() {
  if (!AI.A.loaded) await AI.load().catch(() => {});
  const c = AI.counts();
  const pct = (n) => `${c.total ? Math.floor((100 * n) / c.total) : 0} %`;
  const d = dialog(`<h2>Analyse sur cet appareil</h2>
    <p>Pour chercher <b>« plage », « chien », « gâteau »…</b>, retrouver les <b>personnes</b> et faire le <b>grand ménage</b>, Photo + regarde chaque vignette <b>ici, sur cet appareil</b>. Aucune photo n’est envoyée à un service d’IA. Le résultat (quelques mots-clés et des empreintes de visages) est enregistré dans ton espace : tous tes appareils en profitent.</p>
    <div class="ai-rows">
      <label><input type="checkbox" id="aiQ" checked> Grand ménage (rapide) <small>${pct(c.quality)}</small></label>
      <label><input type="checkbox" id="aiT" checked> Recherche par contenu <small>${pct(c.tags)}</small></label>
      <label><input type="checkbox" id="aiF" checked> Personnes (visages) <small>${pct(c.faces)}</small></label>
      <label><input type="checkbox" id="aiAuto" ${store.get(AI_AUTO) ? 'checked' : ''}> Analyser les nouvelles photos à chaque ouverture sur cet appareil</label>
    </div>
    <p class="muted" style="font-size:14px">La première fois, le modèle de recherche (~150 Mo) est téléchargé puis gardé par le navigateur. Le mieux : un ordinateur branché, en Wi-Fi. Compte environ ${Math.max(1, Math.round(((c.total - Math.min(c.tags, c.faces)) * 0.6) / 60))} min ici. Tu peux arrêter et reprendre quand tu veux.</p>
    <div class="ai-prog" id="aiProg"></div>
    <div class="row"><button class="btn" value="no">Fermer</button><button class="btn primary" type="button" id="aiGo">${AI.A.running ? 'Arrêter' : 'Lancer l’analyse'}</button></div>`);
  const prog = d.querySelector('#aiProg');
  const btn = d.querySelector('#aiGo');
  d.querySelector('#aiAuto').onchange = (e) => (e.target.checked ? store.set(AI_AUTO, '1') : store.del(AI_AUTO));
  const show = (p) => {
    if (!d.open || !p) return;
    const el = (Date.now() - p.started) / 1000;
    const left = p.done > 3 ? Math.round(((p.total - p.done) * el) / p.done / 60) : null;
    prog.innerHTML = AI.A.error ? `<p class="err">${esc(AI.A.error.message)}</p>`
      : p.phase !== 'analyse' && AI.A.running ? `<p>${esc(p.phase)}</p>`
        : `<div class="usage"><div style="width:${((100 * p.done) / Math.max(1, p.total)).toFixed(1)}%"></div></div><p class="muted">${p.done.toLocaleString('fr-FR')} / ${p.total.toLocaleString('fr-FR')}${AI.A.running ? (left != null ? ` · encore ~${left} min` : '') : ' · terminé'}</p>`;
    btn.textContent = AI.A.running ? 'Arrêter' : 'Lancer l’analyse';
  };
  if (AI.A.running) { show(AI.A.progress); AI._show = show; }
  btn.onclick = () => {
    if (AI.A.running) { AI.stop(); btn.disabled = true; return; }
    const tasks = { quality: d.querySelector('#aiQ').checked, tags: d.querySelector('#aiT').checked, faces: d.querySelector('#aiF').checked };
    if (!tasks.quality && !tasks.tags && !tasks.faces) return;
    AI._show = show;
    runAnalysis(tasks).finally(() => { btn.disabled = false; });
  };
}
async function runAnalysis(tasks, quiet = false) {
  try {
    await AI.run(tasks, (p) => { AI._show && AI._show(p); });
    if (!quiet) toast('Analyse terminée ✓');
  } catch (e) {
    console.warn('analyse', e);
    if (!quiet) toast(`Analyse interrompue : ${e.message}`, 6000);
  }
}
/** À l'ouverture : nouvelles photos analysées sur les appareils où c'est activé (et toujours le ménage, très léger). */
async function autoAnalyze() {
  if (!isAdmin()) return;
  await AI.load().catch(() => {});
  refreshAll();
  const auto = !!store.get(AI_AUTO);
  const tasks = { quality: true, tags: auto, faces: auto };
  const n = AI.todo(tasks).length;
  if (n && (auto ? n <= 400 : n <= 150)) runAnalysis(tasks, true);
}

// Grand ménage : rafales et photos presque identiques, floues, sombres, vieilles captures d'écran, grosses vidéos
let cleanCache = null;
function cleanSets() {
  if (cleanCache && cleanCache.v === S._stv) return cleanCache;
  const q = (it) => AI.qualityOf(it.b);
  const protectedB = (it) => S.favs.has(it.b) || S.lib.albums.some((a) => a.items.includes(it.b)) || hasComments(it.b);
  const photos = S.items.filter((it) => !it.video && q(it) && it.d).sort((a, b) => a.d - b.d);
  const groups = [];
  let cur = null;
  for (const it of photos) {
    const prev = cur && cur[cur.length - 1];
    if (prev && it.d - prev.d <= 90000 && hamming(q(it)[1], q(prev)[1]) <= 9) cur.push(it);
    else { if (cur && cur.length > 1) groups.push(cur); cur = [it]; }
  }
  if (cur && cur.length > 1) groups.push(cur);
  // dans chaque groupe on garde : favori / dans un album, sinon la plus nette
  const keepOf = (g) => [...g].sort((a, b) => (protectedB(b) - protectedB(a)) || q(b)[0] - q(a)[0])[0];
  const burst = groups.map((g) => ({ keep: keepOf(g), list: g }));
  const inBurst = new Set(burst.flatMap((g) => g.list.map((it) => it.b)));
  const monthAgo = Date.now() - 30 * 86400000;
  const out = {
    v: S._stv,
    burst,
    blurry: photos.filter((it) => !inBurst.has(it.b) && !it.shot && q(it)[0] < 40 && q(it)[2] > 25 && !protectedB(it)),
    dark: photos.filter((it) => !inBurst.has(it.b) && q(it)[2] < 18 && !protectedB(it)),
    shots: S.items.filter((it) => it.shot && it.d && it.d < monthAgo && !protectedB(it)),
    videos: S.items.filter((it) => it.video && !it.liveOf && it.s > 150e6).sort((a, b) => b.s - a.s).slice(0, 40),
  };
  cleanCache = out;
  return out;
}
function cleanCount() {
  const c = cleanSets();
  return c.burst.reduce((n, g) => n + g.list.length - 1, 0) + c.blurry.length + c.dark.length + c.shots.length;
}
function openClean() {
  pushSub({ title: 'Grand ménage', back: 'Albums', clean: true, items: () => [] });
}
function renderClean(el) {
  const c = cleanSets();
  const analysed = AI.counts();
  const sel = new Set([...c.burst.flatMap((g) => g.list.filter((it) => it !== g.keep).map((it) => it.b)), ...c.blurry.map((it) => it.b), ...c.shots.map((it) => it.b)]);
  const size = () => [...sel].reduce((n, b) => n + ((S.byB.get(b) || {}).s || 0), 0);
  setTitle('Grand ménage', '');
  const tile = (it, keep) => `<div class="ctile${sel.has(it.b) ? ' sel' : ''}${keep ? ' keep' : ''}" data-b="${it.b}">${thumbUrl(it) ? `<img loading="lazy" alt="" src="${thumbUrl(it)}">` : ''}${keep ? '<span class="tag">gardée</span>' : ''}${it.video ? `<span class="dur">${fmtSize(it.s)}</span>` : ''}<span class="chk"></span><button class="zoom" type="button" aria-label="Agrandir">⤢</button></div>`;
  const section = (id, title, text, list, keepSet) => (list.length ? `<section class="clean-sec" data-sec="${id}"><div class="dup-h"><span><b>${esc(title)}</b> · ${list.length.toLocaleString('fr-FR')}</span><button class="chip" data-all="${id}">Tout cocher / décocher</button></div><p class="muted">${esc(text)}</p><div class="cgrid">${list.map((it) => tile(it, keepSet && keepSet.has(it.b))).join('')}</div></section>` : '');
  const keepSet = new Set(c.burst.map((g) => g.keep.b));
  const missing = analysed.total - analysed.quality;
  el.innerHTML = `<div class="clean">
    <p class="dup-intro muted">Des suggestions pour libérer de la place. Rien n’est supprimé sans toi : coche ou décoche, puis envoie à la corbeille (récupérable ${TRASH_DAYS} jours). Les favoris, les photos d’un album et celles avec commentaires ne sont jamais proposées.</p>
    ${missing > 0 ? `<p class="dup-intro"><button class="chip primary" data-act="analyse">Analyser ${plural(missing, 'photo')} de plus</button></p>` : ''}
    ${section('burst', 'Rafales et photos presque identiques', 'La meilleure de chaque série est gardée (favori, album, sinon la plus nette).', c.burst.flatMap((g) => g.list), keepSet)}
    ${section('blurry', 'Photos floues ou bougées', 'Vérifie avant : certaines peuvent être floues exprès.', c.blurry)}
    ${section('dark', 'Photos très sombres', 'Souvent prises par erreur dans une poche ou la nuit.', c.dark)}
    ${section('shots', 'Captures d’écran de plus d’un mois', 'Souvent utiles sur le moment seulement.', c.shots)}
    ${section('videos', 'Les plus grosses vidéos', 'Juste pour info : elles prennent le plus de place.', c.videos)}
    ${!c.burst.length && !c.blurry.length && !c.dark.length && !c.shots.length && !c.videos.length ? '<div class="empty"><h2>Rien à proposer</h2><p>Ta photothèque est déjà bien rangée.</p></div>' : ''}
    <div class="clean-bar"><button class="btn danger" type="button" id="cleanGo"></button></div>
  </div>`;
  const go = el.querySelector('#cleanGo');
  const upd = () => { go.textContent = sel.size ? `Mettre ${plural(sel.size, 'élément')} à la corbeille · ${fmtSize(size())}` : 'Coche des éléments'; go.disabled = !sel.size; };
  upd();
  el.onclick = async (e) => {
    if (e.target.closest('[data-act="analyse"]')) { showAnalysis(); return; }
    const z = e.target.closest('.zoom');
    const t = e.target.closest('.ctile');
    if (z && t) { const list = [...el.querySelectorAll('.ctile')].map((x) => S.byB.get(x.dataset.b)).filter(Boolean); openViewer(list, list.findIndex((it) => it.b === t.dataset.b)); return; }
    if (t && !t.classList.contains('keep')) { const on = !sel.has(t.dataset.b); if (on) sel.add(t.dataset.b); else sel.delete(t.dataset.b); el.querySelectorAll(`.ctile[data-b="${t.dataset.b}"]`).forEach((x) => x.classList.toggle('sel', on)); upd(); return; }
    const all = e.target.closest('[data-all]');
    if (all) {
      const tiles = [...all.closest('section').querySelectorAll('.ctile:not(.keep)')];
      const on = !tiles.every((x) => sel.has(x.dataset.b));
      tiles.forEach((x) => { if (on) sel.add(x.dataset.b); else sel.delete(x.dataset.b); x.classList.toggle('sel', on); });
      upd();
      return;
    }
    if (e.target.closest('#cleanGo') && sel.size) {
      if (!await ask(`Mettre ${plural(sel.size, 'élément')} à la corbeille ?`, `Tu libères ${fmtSize(size())}. Ils restent récupérables ${TRASH_DAYS} jours dans « Supprimés récemment ».`, 'Mettre à la corbeille')) return;
      try { await deleteItems([...sel]); } catch (err) { toast(err.message); }
    }
  };
}

// Film souvenir (film.js) : diaporama animé avec musique, à regarder ou à enregistrer en vidéo
function openFilm(list, title) {
  const photos = list.filter((it) => !it.video && thumbUrl(it) && !it.shot);
  if (photos.length < 2) { toast('Il faut au moins 2 photos pour un film.'); return; }
  import('./film.js').then((m) => m.openFilm({
    title, toast, esc,
    items: photos,
    sub: (() => { const ds = photos.map((it) => it.d).filter(Boolean).sort((a, b) => a - b); if (!ds.length) return ''; const a = ds[0]; const z = ds[ds.length - 1]; return a.getFullYear() === z.getFullYear() && a.getMonth() === z.getMonth() ? cap(F.month.format(a)) : `${cap(F.monthShort.format(a))} – ${F.monthShort.format(z)}`; })(),
    preview: async (it) => { const f = await fileInfo(it.b); return it.p ? f.p : thumbUrl(it); },
  })).catch((e) => toast(e.message));
}

// ---------------------------------------------------------------------------------------
// Hors ligne : albums choisis gardés sur l'appareil (aperçus + vignettes), servis par sw.js sans réseau
// ---------------------------------------------------------------------------------------
const OFF_STORE = 'photoplus.offline';
const OFF_CACHE = 'photoplus-offline-v1';
const offlineSets = () => { try { return JSON.parse(store.get(OFF_STORE) || '{}') || {}; } catch { return {}; } };
const offlineOn = (id) => !!offlineSets()[id];
function offlineItems() {
  const sets = offlineSets();
  const out = new Map();
  for (const id of Object.keys(sets)) {
    const list = id === '__fav' ? S.items.filter((it) => S.favs.has(it.b)) : (() => { const a = S.lib.albums.find((x) => x.id === id); return a ? albumItems(a) : []; })();
    for (const it of list) if (!it.video && thumbUrl(it)) out.set(it.b, it);
  }
  return [...out.values()];
}
let offSync = null;
async function syncOffline(verbose = false) {
  if (!('caches' in window) || offSync) return offSync;
  offSync = (async () => {
    const cache = await caches.open(OFF_CACHE);
    const want = offlineItems();
    const keep = new Set(want.flatMap((it) => [`/offline/p/${it.b}`, `/offline/t/${it.b}`]));
    for (const req of await cache.keys()) { const p = new URL(req.url).pathname; if (!keep.has(p)) await cache.delete(req); }
    const todo = [];
    for (const it of want) if (!(await cache.match(`/offline/p/${it.b}`))) todo.push(it);
    if (!todo.length) { if (verbose) toast('Déjà disponible hors ligne ✓'); return; }
    navigator.storage?.persist?.().catch(() => {});
    let n = 0;
    for (const it of todo) {
      if (!navigator.onLine) break;
      try {
        const f = await fileInfo(it.b);
        const [p, t] = await Promise.all([
          fetch(it.p ? f.p : thumbUrl(it), { mode: 'cors', credentials: 'omit' }),
          fetch(thumbUrl(it), { mode: 'cors', credentials: 'omit', cache: 'no-store' }),
        ]);
        if (!p.ok || !t.ok) continue;
        const type = { headers: { 'Content-Type': 'image/jpeg' } };
        await cache.put(`/offline/t/${it.b}`, new Response(await t.blob(), type));
        await cache.put(`/offline/p/${it.b}`, new Response(await p.blob(), type));
        n++;
        if (verbose && n % 10 === 0) toast(`Hors ligne : ${n} / ${todo.length}…`, 4000);
      } catch { /* on réessaiera à la prochaine ouverture */ }
    }
    if (verbose) toast(n === todo.length ? `Disponible hors ligne ✓ (${plural(want.length, 'photo')})` : `Hors ligne : ${n} / ${todo.length} copiés, la suite à la prochaine ouverture`, 5000);
  })().finally(() => { offSync = null; });
  return offSync;
}
async function toggleOffline(id, itemsFn, title) {
  if (!('caches' in window)) { toast('Ce navigateur ne permet pas le mode hors ligne.'); return; }
  const sets = offlineSets();
  if (sets[id]) {
    delete sets[id];
    store.set(OFF_STORE, JSON.stringify(sets));
    toast(`« ${title} » n’est plus gardé sur cet appareil.`);
    syncOffline();
    return;
  }
  const n = itemsFn().filter((it) => !it.video).length;
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const need = n * 0.7e6;
  if (est && est.quota && est.quota - est.usage < need * 1.2 && !await ask('Place limitée sur cet appareil', `Il faut environ ${fmtSize(need)} pour garder ces ${n} photos, et il reste peu de place pour le site.`, 'Essayer quand même', false)) return;
  sets[id] = title;
  store.set(OFF_STORE, JSON.stringify(sets));
  toast(`Copie de ${plural(n, 'photo')} sur cet appareil (~${fmtSize(need)})… Les vidéos restent en ligne.`, 5000);
  await syncOffline(true);
}
async function offlineFileInfo(b) {
  if (!('caches' in window)) return null;
  const hit = await caches.open(OFF_CACHE).then((c) => c.match(`/offline/p/${b}`)).catch(() => null);
  if (!hit) return null;
  const u = `/offline/p/${b}`;
  return { p: u, o: u, dl: u, v: null, meta: null, offline: true };
}
window.addEventListener('online', () => document.body.classList.remove('is-offline'));
window.addEventListener('offline', () => { document.body.classList.add('is-offline'); toast('Hors connexion : seuls les albums gardés « hors ligne » s’affichent en grand.', 5000); });

// ---------------------------------------------------------------------------------------
// Album partagé en famille (lecture seule, sans date de fin)
// ---------------------------------------------------------------------------------------
async function shareAlbumFamily(album) {
  let existing = null;
  try { existing = (await api('/api/share')).shares.find((x) => x.album === album.id && !x.gone); } catch (e) { toast(e.message); return; }
  if (existing) {
    const d = dialog(`<h2>Album partagé en famille</h2>
      <p>Toute personne qui a ce lien voit l’album « ${esc(album.name)} » et peut télécharger les originaux. Elle ne peut rien modifier ni supprimer. Les photos que tu ajoutes à l’album apparaissent automatiquement.</p>
      <div class="linkrow"><input readonly value="${esc(existing.url)}"><button class="btn" type="button" id="famCopy">Copier</button></div>
      <p class="muted" style="font-size:14px">${plural(existing.views || 0, 'visite')}, ${plural(existing.downloads || 0, 'téléchargement')}${existing.pw ? ' · protégé par mot de passe' : ''}${existing.added ? ` · ${plural(existing.added, 'photo ajoutée', 'photos ajoutées')} par ta famille` : ''}</p>
      <label class="check"><input type="checkbox" id="famContrib" ${existing.contrib ? 'checked' : ''}> Ma famille peut aussi <b>ajouter</b> ses photos à l’album</label>
      <div class="row"><button class="btn danger" type="button" id="famStop">Arrêter le partage</button><button class="btn primary" value="ok">OK</button></div>`);
    d.querySelector('#famCopy').onclick = () => copyText(existing.url);
    d.querySelector('#famContrib').onchange = async (e) => {
      try { await api('/api/share', { method: 'POST', body: { id: existing.id, contrib: e.target.checked } }); toast(e.target.checked ? 'Ta famille peut maintenant ajouter ses photos.' : 'Ajouts de la famille coupés.'); } catch (err) { toast(err.message); e.target.checked = !e.target.checked; }
    };
    d.querySelector('#famStop').onclick = async () => {
      try { await api(`/api/share?id=${encodeURIComponent(existing.id)}`, { method: 'DELETE' }); d.close(); toast('Partage arrêté : le lien ne fonctionne plus.'); } catch (err) { toast(err.message); }
    };
    return;
  }
  const form = await new Promise((resolve) => {
    const d = dialog(`<h2>Partager « ${esc(album.name)} » en famille</h2>
      <p>Un lien sans date de fin : ta famille voit l’album, les nouvelles photos que tu y ajoutes, et peut télécharger les originaux. Elle ne peut rien supprimer. Tu peux arrêter le partage à tout moment.</p>
      <label class="tr-field"><span>Mot de passe (conseillé)</span><input type="text" id="famPw" maxlength="100" autocomplete="off" placeholder="Facultatif"></label>
      <label class="tr-field"><span>Petit mot</span><textarea id="famMsg" rows="2" maxlength="1000" placeholder="Facultatif"></textarea></label>
      <label class="check"><input type="checkbox" id="famContrib"> Ma famille peut aussi <b>ajouter</b> ses photos (en qualité originale, avec son prénom)</label>
      <div class="row"><button class="btn" value="no">Annuler</button><button class="btn primary" value="yes">Créer le lien</button></div>`,
    (v) => resolve(v === 'yes' ? { password: d.querySelector('#famPw').value, message: d.querySelector('#famMsg').value, contrib: d.querySelector('#famContrib').checked } : null));
  });
  if (!form) return;
  try {
    const r = await api('/api/share', { method: 'POST', body: { album: album.id, ...form } });
    const d = dialog(`<h2>Lien famille prêt ✓</h2><p>Envoie-le à ta famille${form.password ? ' (et le mot de passe séparément)' : ''}.</p>
      <div class="linkrow"><input readonly value="${esc(r.url)}"><button class="btn" type="button" id="famCopy">Copier</button></div>
      <div class="row"><button class="btn primary" value="ok">OK</button></div>`);
    d.querySelector('#famCopy').onclick = () => copyText(r.url);
    copyText(r.url);
  } catch (err) { toast(err.message); }
}

// ---------------------------------------------------------------------------------------
// Visionneuse
// ---------------------------------------------------------------------------------------
const viewer = createViewer({
  el: $('#viewer'),
  fileInfo, thumbUrl, isFav, isAdmin, placeOf, fmtSize, baseDate, F, esc, cap, toast,
  onFav: async (it, on) => setFav([it.b], on),
  onAlbum: (it) => addToAlbum([it.b]),
  onShare: (it) => shareItems([it]),
  onDownload: (it) => downloadItems([it]),
  onDelete: async (it) => {
    if (it.x) {
      if (!await ask('Effacer définitivement ?', 'L’original sera effacé du stockage. Cette action est irréversible.')) return false;
      await purgeItems([it.b]);
      return true;
    }
    await deleteItems([it.b]);
    return true;
  },
  onMap: (it) => { viewer.close(); openMapView(it.m && it.m.g, 'Retour'); },
  onFix: (it) => fixItems([it]).then(() => viewer.refresh()).catch((err) => toast(err.message)),
  commentsOf,
  onComment: (it, text) => addComment(it.b, text),
  onDelComment: (it, id) => delComment(it.b, id),
  onReact: (it, emoji) => addReaction(it.b, emoji),
  isMine,
  onEdit: (it) => import('./editor.js').then((m) => m.openEditor({
    it, api, toast, ask,
    onSaved(edits, thumb) {
      if (edits) { it.e = edits.at; it.tu = thumb; } else { delete it.e; delete it.tu; it._rev = Date.now(); }
      fileCache.delete(it.b); // nouveaux liens, sinon le navigateur ressortirait l'ancien aperçu de son cache
      viewer.invalidate(it.b);
      refreshAll();
    },
  })),
});
export function openViewer(list, i, opts = {}) {
  history.pushState({ viewer: true }, '');
  viewer.open(list, i, opts);
}
viewer.onClosed = () => { if (history.state && history.state.viewer) history.back(); };

// ---------------------------------------------------------------------------------------
// Chargement
// ---------------------------------------------------------------------------------------
// Copie locale de la dernière liste : la galerie s'affiche tout de suite, puis se met à jour en arrière-plan.
// Le serveur répond 304 (rien à retélécharger) quand la liste n'a pas changé.
const LIST_CACHE = 'photoplus-list-v1';
async function keyTag() {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(S.key || ''));
  return Array.from(new Uint8Array(d).slice(0, 8), (x) => x.toString(16).padStart(2, '0')).join('');
}
const listCache = {
  async get() {
    try {
      const c = await caches.open(LIST_CACHE);
      const r = await c.match(`/list-cache/${await keyTag()}`);
      if (!r) return null;
      return { etag: r.headers.get('x-etag'), at: Number(r.headers.get('x-at')) || 0, data: await r.json() };
    } catch { return null; }
  },
  async set(etag, text) {
    try {
      const c = await caches.open(LIST_CACHE);
      await c.put(`/list-cache/${await keyTag()}`, new Response(text, { headers: { 'content-type': 'application/json', 'x-etag': etag || '', 'x-at': String(Date.now()) } }));
    } catch { /* stockage indisponible (navigation privée) */ }
  },
  async clear() { try { await caches.delete(LIST_CACHE); } catch { /* ignoré */ } },
};
async function fetchList(etag, fresh = false) {
  const res = await fetch(fresh ? '/api/list?fresh=1' : '/api/list', { headers: { Authorization: `Bearer ${S.key}`, ...(etag ? { 'If-None-Match': etag } : {}) }, cache: 'no-store' });
  if (res.status === 304) return { same: true };
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* ignoré */ }
  if (!res.ok) {
    const err = new Error(data.error || `Erreur ${res.status}`);
    err.status = res.status;
    throw err;
  }
  listCache.set(res.headers.get('etag'), text);
  return { data };
}
/**
 * Charge la liste des photos. `fast` : au démarrage, affiche d'abord la copie locale (si elle a moins
 * de 24 h : les liens des vignettes sont valables 48 h) puis vérifie en arrière-plan.
 */
async function load({ fast = false } = {}) {
  const cached = await listCache.get();
  const fresh = cached && cached.data && Date.now() - cached.at < 24 * 3600e3;
  if (fast && fresh) {
    applyList(cached.data);
    fetchList(cached.etag).then((r) => {
      if (r.same) return;
      applyList(r.data);
      refreshAll();
    }).catch((e) => {
      if (e.status === 401) { listCache.clear(); store.del(KEY_STORE); showLock('Ce lien n’est pas (ou plus) valide.'); }
    });
    return;
  }
  let r;
  // après un envoi ou une suppression depuis cet appareil : liste relue directement dans le stockage
  try { r = await fetchList(fresh ? cached.etag : null, true); } catch (e) {
    // hors ligne : la dernière liste connue, même ancienne
    if (!e.status && cached && cached.data) { applyList(cached.data); return; }
    throw e;
  }
  applyList(r.same ? cached.data : r.data);
}
function applyList(data) {
  S.role = data.role;
  S.account = data.account || null;
  showAccountBanner();
  S.thumb = data.thumb;
  S.items = data.items.filter((it) => !it.x);
  S.trash = data.items.filter((it) => it.x);
  S.hiddenItems = [];
  S.items.forEach(enrich);
  pairLive();
  applyLib();
  $$('.admin-only').forEach((el) => (el.hidden = data.role !== 'admin'));
  libraryDirty = true;
}
async function loadMeta() {
  try {
    const r = await api('/api/meta');
    S.meta = r.index || {};
    [...S.items, ...S.hiddenItems].forEach(enrich);
    S._stv = (S._stv || 0) + 1;
    if (r.pending) setTimeout(loadMeta, 3000);
  } catch (e) { console.warn('index', e); }
}

function readKeyFromUrl() {
  const h = new URLSearchParams(location.hash.slice(1));
  const k = h.get('k') || h.get('cle');
  if (k) {
    // avec le verrou Face ID « chiffré », la clé n'est jamais stockée en clair
    if (lock.mode() !== 'prf') store.set(KEY_STORE, k);
    S.unlocked = true; // ouvrir le lien secret prouve déjà l'accès
    history.replaceState(null, '', location.pathname + location.search);
  }
  return k || S.keyMem || store.get(KEY_STORE);
}
// ---------------------------------------------------------------------------------------
// Liens de transfert (façon SwissTransfer)
// ---------------------------------------------------------------------------------------
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('Lien copié'); } catch { prompt('Copie ce lien :', t); }
}
// ---------------------------------------------------------------------------------------
// Plus d'actions sur la sélection : date et lieu, masquer, film, personnes
// ---------------------------------------------------------------------------------------
async function moreActions(items) {
  const sub = S.stack[S.stack.length - 1];
  const inHidden = !!(sub && sub.hiddenView);
  const person = sub && sub.person;
  const grp = sub && sub.group && groupById(sub.gid);
  const photos = items.filter((it) => !it.video && thumbUrl(it));
  const choice = await new Promise((resolve) => dialog(`<h2>${plural(items.length, 'élément')}</h2><div class="sheet">
    <button value="fix">📅 Corriger la date ou le lieu…</button>
    <button value="hide">${inHidden ? '👁 Ne plus masquer' : '🙈 Masquer (album « Masqués », protégé par Face ID)'}</button>
    ${photos.length >= 2 ? '<button value="film">🎬 Film souvenir avec ces photos</button>' : ''}
    ${grp && isTimeKind(grp.kind) ? `<button value="ungroup">➖ Retirer de « ${esc(grp.title)} »</button>` : ''}
    ${person ? `<button value="notperson">🙅 Ce n’est pas ${esc(person.name || 'cette personne')}</button>` : ''}
    </div><div class="row"><button class="btn" value="no">Annuler</button></div>`, resolve));
  try {
    if (choice === 'fix') await fixItems(items);
    if (choice === 'hide') await hideItems(items.map((it) => it.b), !inHidden);
    if (choice === 'film') { openFilm(photos, sub ? sub.title : 'Souvenirs'); }
    if (choice === 'ungroup') await removeFromGroup(items.map((it) => it.b));
    if (choice === 'notperson') { await AI.removeFromPerson(person.id, items.map((it) => it.b)); refreshAll(); }
    if (choice && choice !== 'no' && choice !== 'film') endSelect();
  } catch (err) { toast(err.message); }
}
async function fixItems(items) {
  const { askFix, applyFix } = await import('./fix.js');
  const choice = await askFix({ dialog, esc, items });
  if (!choice || (choice.date.mode === 'keep' && choice.place.mode === 'keep')) return;
  if (choice.place.mode === 'map' && !choice.place.g) { toast('Touche la carte pour choisir le lieu.'); return; }
  await mutateLib((l) => { l.fix = l.fix || {}; applyFix(l.fix, items, choice, baseDate); });
  toast(plural(items.length, 'élément corrigé', 'éléments corrigés'));
  refreshAll();
  geocodeMissing();
}
async function hideItems(bs, on) {
  bs = withLive(bs);
  await mutateLib((l) => {
    const h = new Set(l.hidden || []);
    bs.forEach((b) => (on ? h.add(b) : h.delete(b)));
    l.hidden = [...h];
  });
  toast(on ? `${plural(bs.length, 'élément masqué', 'éléments masqués')} : retrouve-les dans Albums → Masqués` : plural(bs.length, 'élément de retour', 'éléments de retour'));
  refreshAll();
}
/** L'album « Masqués » s'ouvre après Face ID (ou l'empreinte, le code de l'appareil). */
let hiddenUnlockedAt = 0;
async function openHidden() {
  if (Date.now() - hiddenUnlockedAt > 60000) {
    if (lock.enabled()) {
      try { await lock.unlock(); } catch (e) { toast(e.name === 'NotAllowedError' ? 'Déverrouillage annulé.' : `Déverrouillage impossible : ${e.message}`); return; }
    } else {
      const ok = await lock.supported();
      const v = await new Promise((resolve) => dialog(`<h2>Album « Masqués »</h2>
        <p>Pour que cet album ne s’ouvre qu’avec ${ok ? 'Face ID, Touch ID ou ton empreinte' : 'ton déverrouillage'}, active d’abord le <b>verrouillage Face ID</b> sur cet appareil.</p>
        <p class="muted" style="font-size:14px">Les éléments masqués n’apparaissent nulle part ailleurs : ni dans la photothèque, ni dans les souvenirs, ni dans la recherche, ni avec le lien consultation ou les liens famille.</p>
        <div class="row"><button class="btn" value="open">Ouvrir sans protection</button>${ok ? '<button class="btn primary" value="lock">Activer Face ID</button>' : ''}</div>`, resolve));
      if (v === 'lock') { showFaceLockSettings(); return; }
      if (v !== 'open') return;
    }
    hiddenUnlockedAt = Date.now();
  }
  pushSub({ title: 'Masqués', back: 'Albums', grid: true, hiddenView: true, emptyTitle: 'Aucun élément masqué', emptyText: 'Sélectionne des photos puis ⋯ → Masquer.', items: () => [...S.hiddenItems] });
}

async function createTransfer(items) {
  const total = items.reduce((s, it) => s + it.s, 0);
  const form = await new Promise((resolve) => {
    const d = dialog(`<h2>Envoyer par lien</h2>
      <p class="muted">${plural(items.length, 'élément')} · ${fmtSize(total)} · originaux intacts. Le destinataire n’a besoin d’aucun compte.</p>
      <label class="field">Titre<input type="text" id="trTitle" maxlength="80" placeholder="Ex. Vacances en Crète"></label>
      <label class="field">Message (facultatif)<textarea id="trMsg" maxlength="1000" rows="3"></textarea></label>
      <label class="field">Disponible pendant<select id="trDays"><option value="1">1 jour</option><option value="7" selected>7 jours</option><option value="14">14 jours</option><option value="30">30 jours</option></select></label>
      <label class="field">Mot de passe (facultatif)<input type="text" id="trPw" maxlength="64" autocomplete="off" placeholder="Aucun"></label>
      <div class="row"><button class="btn" value="no">Annuler</button><button class="btn primary" value="yes">Créer le lien</button></div>`,
    (v) => resolve(v === 'yes' ? { title: d.querySelector('#trTitle').value, message: d.querySelector('#trMsg').value, days: +d.querySelector('#trDays').value, password: d.querySelector('#trPw').value } : null));
    d.querySelector('#trTitle').focus();
    d.querySelectorAll('input').forEach((i) => i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); d.close('yes'); } }));
  });
  if (!form) return;
  toast('Création du lien…', 20000);
  const r = await api('/api/share', { method: 'POST', body: { ...form, bs: items.map((it) => it.b) } });
  $('#toast').hidden = true;
  endSelect();
  const d = dialog(`<h2>Lien prêt ✓</h2>
    <div class="linkrow"><input id="trLink" readonly value="${esc(r.url)}"><button class="btn" type="button" id="trCopy">Copier</button></div>
    <p class="muted">Valable jusqu’au ${esc(F.long.format(new Date(r.expires)))}${form.password ? ', protégé par mot de passe (envoie-le séparément)' : ''}. Tu peux le supprimer à tout moment dans ⋯ → Mes liens de transfert.</p>
    <div class="row">${navigator.share ? '<button class="btn" type="button" id="trShare">Partager…</button>' : ''}<button class="btn primary" value="ok">OK</button></div>`);
  d.querySelector('#trCopy').onclick = () => copyText(r.url);
  const sh = d.querySelector('#trShare');
  if (sh) sh.onclick = () => navigator.share({ title: form.title || 'Photos', url: r.url }).catch(() => {});
}
async function showTransfers() {
  let list;
  try { list = (await api('/api/share')).shares; } catch (e) { toast(e.message); return; }
  const now = Date.now();
  const row = (s) => {
    const expired = s.expires !== null && Date.parse(s.expires) < now;
    return `<div class="tr-item${expired ? ' expired' : ''}" data-id="${esc(s.id)}">
      <div><b>${esc(s.title || 'Sans titre')}</b>${s.pw ? ' 🔒' : ''}<br>
      <small class="muted">${s.album ? 'Album famille · sans date de fin' : `${plural(s.n, 'élément')} · ${expired ? 'expiré' : `jusqu’au ${esc(F.dm.format(new Date(s.expires)))}`}`} · ${plural(s.views || 0, 'visite')}, ${plural(s.downloads || 0, 'téléchargement')}</small></div>
      <div class="tr-btns">${expired ? '' : '<button class="btn small-txt" type="button" data-a="copy">Copier</button>'}${isAdmin() ? '<button class="btn small-txt danger" type="button" data-a="del">Supprimer</button>' : ''}</div></div>`;
  };
  const d = dialog(`<h2>Mes liens de transfert</h2>
    <div class="tr-list">${list.length ? list.map(row).join('') : '<p class="muted">Aucun lien pour l’instant. Sélectionne des photos puis touche l’icône 🔗.</p>'}</div>
    <div class="row"><button class="btn primary" value="ok">Fermer</button></div>`);
  d.querySelector('.tr-list').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const el = b.closest('[data-id]');
    const s = list.find((x) => x.id === el.dataset.id);
    if (b.dataset.a === 'copy') copyText(s.url);
    if (b.dataset.a === 'del') {
      try { await api(`/api/share?id=${encodeURIComponent(s.id)}`, { method: 'DELETE' }); el.remove(); toast('Lien supprimé : il ne fonctionne plus.'); } catch (err) { toast(err.message); }
    }
  });
}

// ---------------------------------------------------------------------------------------
// Abonnement (espaces des abonnés)
// ---------------------------------------------------------------------------------------
const STATUS_FR = { active: 'Actif', trialing: 'Période d’essai', past_due: 'Paiement en retard', unpaid: 'Impayé', canceled: 'Résilié', incomplete: 'Paiement incomplet', incomplete_expired: 'Paiement expiré', paused: 'En pause' };
function showAccountBanner() {
  let b = $('#acctBanner');
  const a = S.account;
  const free = a && a.plan === 'free';
  const purge = a && a.purgeOn && (!free || a.used > (a.quota || 0)) ? new Date(a.purgeOn) : null;
  const msg = !a ? '' : purge
    ? `Ton abonnement est terminé : ton espace sera effacé le ${F.dm.format(purge)}. Télécharge tes originaux (menu ⋯ → Exporter) ou reprends l’abonnement.`
    : a.locked
    ? (free ? 'Ton espace est en pause : tu peux regarder et télécharger tes photos, mais plus en ajouter.' : 'Ton abonnement n’est plus actif : ton espace est en lecture seule. Tu peux toujours télécharger tes originaux.')
    : free && !a.storage ? 'Pour envoyer tes photos, branche ton stockage gratuit (10 Go). Touche ici, c’est 5 minutes.'
      : free ? (S.full ? `Envoi refusé : ${S.full.error || 'ton stockage Backblaze est plein.'}`
        : a.used >= 10e9 ? `Ton stockage gratuit Backblaze est plein (${fmtGo(a.used)} sur 10 Go). Touche ici pour voir comment faire de la place.`
          : a.used >= 8e9 ? `Ton stockage Backblaze approche de la limite gratuite : ${fmtGo(a.used)} sur 10 Go.` : '')
        : a.used >= a.quota ? `Ton espace de ${fmtGo(a.quota)} est plein : supprime des éléments pour pouvoir en ajouter.`
          : a.used >= a.quota * 0.9 ? `Ton espace est presque plein (${fmtGo(a.used)} sur ${fmtGo(a.quota)}).` : '';
  if (!msg) { if (b) b.remove(); return; }
  if (!b) {
    b = document.createElement('button');
    b.id = 'acctBanner';
    b.className = 'acct-banner';
    b.onclick = showAccount;
    document.body.appendChild(b);
  }
  b.textContent = msg;
}
function showSecurity() {
  const owner = !S.account;
  const d = dialog(`<h2>Sécurité</h2>
    <ul class="sec-list">
      <li><b>Lien secret</b> : sans lui, rien n’est accessible. Il n’est jamais envoyé dans l’adresse au serveur ni aux sites tiers.</li>
      <li><b>Stockage privé</b> chez Cloudflare (Europe) : aucune photo n’est publique ; chaque affichage utilise un lien signé qui expire vite (1 h pour les originaux, 48 h pour les vignettes).</li>
      <li><b>Chiffré en transit</b> (HTTPS forcé) et <b>au repos</b> (chiffrement AES-256 de Cloudflare R2).</li>
      <li><b>Protection du site</b> : politique de sécurité stricte (CSP) qui bloque tout script étranger, pas d’intégration dans d’autres sites, aucun traceur ni publicité.</li>
      <li><b>Liens de transfert</b> : durée limitée, mot de passe possible, blocage après 10 essais ratés.</li>
      <li><b>Verrouillage Face ID</b> (⋯ → Verrouillage Face ID) : sur un appareil compatible, ton lien secret y est chiffré et ne s’ouvre qu’avec ton visage ou ton empreinte.</li>
      <li><b>Corbeille</b> : un élément supprimé reste récupérable 30 jours dans « Supprimés récemment ».</li>
      <li><b>Copie de secours</b> : chaque nuit, une deuxième copie chiffrée est faite chez un autre hébergeur (si elle est configurée).</li>
    </ul>
    ${owner
      ? '<p class="muted">Ton lien a fuité ou un appareil a été perdu ? Change la variable <code>ADMIN_KEY</code> dans Vercel (Settings → Environment Variables) puis redéploie : l’ancien lien cesse de fonctionner partout.</p>'
      : '<p class="muted">Ton lien a fuité ou un appareil a été perdu ? Remplace-le : l’ancien cesse immédiatement de fonctionner, sur tous les appareils.</p>'}
    <div class="row"><button class="btn" value="no">Fermer</button>${owner ? '' : '<button class="btn danger" type="button" id="rotBtn">Changer mon lien secret</button>'}</div>`);
  const rb = d.querySelector('#rotBtn');
  if (rb) rb.onclick = async () => {
    rb.disabled = true;
    try {
      const r = await api('/api/account', { method: 'POST', body: { action: 'rotate' } });
      S.key = r.key;
      if (lock.mode() === 'prf') { S.keyMem = r.key; await lock.rewrap(r.key).catch(() => { lock.disable(); store.set(KEY_STORE, r.key); }); } else store.set(KEY_STORE, r.key);
      const d2 = dialog(`<h2>Nouveau lien secret ✓</h2><p>L’ancien ne fonctionne plus. Ouvre ce nouveau lien sur tes autres appareils et garde-le précieusement.</p>
        <div class="linkrow"><input readonly value="${esc(r.link)}"><button class="btn" type="button" id="rotCopy">Copier</button></div>
        <div class="row"><button class="btn primary" value="ok">OK</button></div>`);
      d2.querySelector('#rotCopy').onclick = () => copyText(r.link);
    } catch (e) { toast(e.message); rb.disabled = false; }
  };
}
async function showAccount() {
  let a = S.account;
  try { a = { ...a, ...(await api('/api/account')) }; S.account = a; } catch { /* infos déjà connues */ }
  if (a.plan === 'free') return showFreeAccount(a);
  const pct = Math.min(100, (100 * a.used) / a.quota);
  const plan = a.plan === 'year' ? 'Annuel · 19,99 €/an' : 'Mensuel · 1,99 €/mois';
  const d = dialog(`<h2>Mon abonnement</h2>
    <div class="usage"><div style="width:${pct.toFixed(1)}%;${pct > 90 ? 'background:var(--danger)' : ''}"></div></div>
    <p><b>${fmtGo(a.used)}</b> utilisés sur ${fmtGo(a.quota)}</p>
    <p class="muted">${esc(plan)}<br>Statut : ${esc(STATUS_FR[a.status] || a.status)}${a.cancelAt ? `<br>Se termine le ${esc(F.long.format(new Date(a.cancelAt)))}` : ''}${a.email ? `<br>Factures envoyées à ${esc(a.email)}` : ''}</p>
    <p class="muted" style="font-size:14px">Changer de carte, voir les factures ou résilier se fait dans l’espace client sécurisé de Stripe.</p>
    <div class="row"><button class="btn" value="no">Fermer</button><button class="btn primary" type="button" id="portalBtn">Gérer l’abonnement</button></div>`);
  d.querySelector('#portalBtn').onclick = async () => {
    try { const r = await api('/api/account', { method: 'POST', body: { action: 'portal' } }); location.href = r.url; } catch (e) { toast(`Impossible d’ouvrir l’espace client : ${e.message}`); }
  };
  showAccountBanner();
}

// Espace d'un ami : il branche son propre stockage gratuit (Backblaze B2, 10 Go) ou passe à 100 Go (même lien, mêmes photos).
async function showFreeAccount(a) {
  let st = a.storage;
  let used = a.used;
  let capFree = a.capFree !== false;
  try { const r = await api('/api/storage'); st = r.storage; if (st) used = r.used; capFree = r.capFree !== false; } catch { /* infos déjà connues */ }
  const FREE_B2 = 10e9;
  const paused = a.status === 'paused' ? '<p class="note"><b>Espace en pause</b> : tu peux regarder et télécharger tes photos, mais plus en ajouter.</p>' : '';
  if (st) {
    const pct = Math.min(100, (100 * used) / FREE_B2);
    dialog(`<h2>Mon espace</h2>${paused}
      <p class="muted">Tes photos sont rangées dans <b>ton propre stockage Backblaze</b>, en qualité originale.</p>
      <div class="usage"><div style="width:${pct.toFixed(1)}%;${pct > 90 ? 'background:var(--danger)' : ''}"></div></div>
      <p><b>${fmtGo(used)}</b> utilisés sur les 10 Go gratuits de Backblaze</p>
      ${used >= 10e9 ? '<p class="note"><b>Tes 10 Go gratuits sont pleins.</b> Supprime des doublons ou des vidéos (menu ⋯ → Grand ménage), ou autorise le dépassement ci-dessous.</p>' : used >= 8e9 ? '<p class="note">Tu approches des 10 Go gratuits : pense au Grand ménage (menu ⋯).</p>' : ''}
      <label class="check"><input type="checkbox" id="b2Cap" ${capFree ? 'checked' : ''}> Ne jamais dépasser les 10 Go gratuits (les envois sont refusés au-delà)</label>
      <p class="muted" style="font-size:14px">Bucket « ${esc(st.bucket)} » (${esc(st.region)}), branché le ${esc(F.long.format(new Date(st.connected)))}. Pour aller au-delà de 10 Go : ajoute un moyen de paiement chez Backblaze, puis décoche la case (environ 0,006 € par Go et par mois au-delà).</p>
      <div class="row"><button class="btn primary" value="ok">OK</button></div>`);
    const cap = document.querySelector('#b2Cap');
    if (cap) cap.onchange = async () => {
      try { await api('/api/storage', { method: 'POST', body: { action: 'cap', on: cap.checked } }); if (S.account) S.account.capFree = cap.checked; toast(cap.checked ? 'Limite de 10 Go activée' : 'Dépassement autorisé (payant chez Backblaze)'); } catch (e) { toast(e.message); cap.checked = !cap.checked; }
    };
    return;
  }
  const d = dialog(`<h2>Mon espace</h2>${paused}
    <div class="up-box">
      <h3>Mon stockage gratuit · 10 Go</h3>
      <p>Tes photos vont dans <b>ton propre compte Backblaze</b> (gratuit jusqu’à 10 Go, sans carte bancaire). Compte 5 minutes :</p>
      <ol class="b2-steps">
        <li>Crée ton compte sur <a href="https://www.backblaze.com/sign-up/cloud-storage" target="_blank" rel="noopener">backblaze.com</a> et confirme ton e-mail.</li>
        <li>Dans le menu à gauche : <b>Application Keys</b> → <b>Add a New Application Key</b>.</li>
        <li>Nom : <code>photoplus</code> · <b>Allow access to Bucket(s)</b> : <i>All</i> · <b>Type of Access</b> : <i>Read and Write</i> → <b>Create New Key</b>.</li>
        <li>Copie <b>keyID</b> et <b>applicationKey</b> ci-dessous (la seconde n’est montrée qu’une fois).</li>
      </ol>
      <label class="field">keyID<input id="b2Id" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
      <label class="field">applicationKey<input id="b2Key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
      <p class="muted" style="font-size:13px">La clé est gardée chiffrée et sert uniquement à ranger et afficher tes photos. Le site crée tout seul un dossier privé (bucket) dans ton compte.</p>
      <p class="err" id="b2Err"></p>
      <button class="btn primary" type="button" id="b2Go">Brancher mon stockage</button>
    </div>
    <details class="up-box" id="upBox"><summary><b>Ou bien : 100 Go pour 1,99 € par mois</b>, sans rien installer</summary>
      <div class="plans" role="radiogroup" aria-label="Formule" id="upPlans">
        <button class="plan" type="button" role="radio" aria-checked="true" data-plan="month"><span>Mensuel</span><span class="price">1,99 €<small> / mois</small></span></button>
        <button class="plan" type="button" role="radio" aria-checked="false" data-plan="year" hidden><span>Annuel</span><span class="price">19,99 €<small> / an</small></span></button>
      </div>
      <label class="consent"><input type="checkbox" id="upAccept"> <span>J’accepte les <a href="/cgv.html" target="_blank">conditions générales</a> et la <a href="/confidentialite.html" target="_blank">politique de confidentialité</a>, et je demande l’accès immédiat aux 100 Go, ce qui met fin à mon droit de rétractation de 14 jours.</span></label>
      <p class="muted" id="upSoon" hidden>Les abonnements ouvrent très bientôt.</p>
      <p class="err" id="upErr"></p>
      <button class="btn" type="button" id="upGo" disabled>Passer à 100 Go</button>
    </details>
    <div class="row"><button class="btn" value="no">Fermer</button></div>`);
  const b2Go = d.querySelector('#b2Go');
  b2Go.onclick = async () => {
    const keyId = d.querySelector('#b2Id').value.trim();
    const key = d.querySelector('#b2Key').value.trim();
    const err = d.querySelector('#b2Err');
    if (!keyId || !key) { err.textContent = 'Colle le keyID et l’applicationKey.'; return; }
    b2Go.disabled = true;
    b2Go.textContent = 'Vérification…';
    err.textContent = '';
    try {
      await api('/api/storage', { method: 'POST', body: { action: 'connect', keyId, key } });
      S.full = null;
      await load().catch(() => {});
      showAccountBanner();
      toast('Stockage branché ✓ Tu peux envoyer tes photos.');
      showFreeAccount(S.account || a);
    } catch (e) { err.textContent = e.message; b2Go.disabled = false; b2Go.textContent = 'Brancher mon stockage'; }
  };
  let plan = 'month';
  const info = await fetch('/api/checkout').then((r) => r.json()).catch(() => ({ enabled: false, plans: [] }));
  if (!d.open) return;
  const go = d.querySelector('#upGo');
  if ((info.plans || []).includes('year')) d.querySelector('[data-plan=year]').hidden = false;
  d.querySelector('#upSoon').hidden = !!info.enabled;
  const sync = () => (go.disabled = !info.enabled || !d.querySelector('#upAccept').checked);
  d.querySelector('#upAccept').onchange = sync;
  d.querySelector('#upPlans').onclick = (e) => {
    const b = e.target.closest('[data-plan]');
    if (!b) return;
    plan = b.dataset.plan;
    d.querySelectorAll('[data-plan]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
  };
  go.onclick = async () => {
    go.disabled = true;
    try { const r = await api('/api/checkout', { method: 'POST', body: { plan, accept: true } }); location.href = r.url; } catch (e) { d.querySelector('#upErr').textContent = e.message; sync(); }
  };
  sync();
}

// Propriétaire : alerte quand le stockage total approche des 10 Go gratuits.
async function checkFreePool() {
  if (S.account || !isAdmin()) return;
  try {
    const p = await api('/api/friends?summary=1');
    if (p.total < p.free * 0.8) return;
    let b = $('#acctBanner');
    if (!b) {
      b = document.createElement('button');
      b.id = 'acctBanner';
      b.className = 'acct-banner';
      document.body.appendChild(b);
    }
    b.onclick = () => { b.remove(); openFriendsPanel(); };
    b.textContent = p.total >= p.free
      ? `Stockage : ${fmtGo(p.total)}, au-delà des 10 Go gratuits de Cloudflare (environ 0,013 € par Go en plus et par mois).`
      : `Stockage : ${fmtGo(p.total)} sur 10 Go gratuits.`;
  } catch { /* pas grave */ }
}
// ---------------------------------------------------------------------------------------
// Santé de la copie de secours (workflow GitHub chaque nuit → /api/backup)
// ---------------------------------------------------------------------------------------
function backupHealth(r) {
  if (!r || !r.at) return { level: 'none', text: 'Aucun compte rendu reçu pour l’instant' };
  const lastOk = Date.parse(r.lastOk || 0) || 0;
  const h = (Date.now() - lastOk) / 3600000;
  const when = (iso) => new Date(iso).toLocaleString('fr-FR', { dateStyle: 'full', timeStyle: 'short' });
  if (lastOk && h < 36) return { level: 'ok', text: `Dernière copie réussie : ${when(r.lastOk)}` };
  if (!r.ok) return { level: 'bad', text: `La dernière copie a échoué (${when(r.at)})${lastOk ? `. Dernière réussie : ${when(r.lastOk)}` : ''}` };
  return { level: 'bad', text: `Pas de copie réussie depuis ${lastOk ? when(r.lastOk) : 'le début'}` };
}
async function showBackup() {
  let st;
  try { st = await api('/api/backup'); } catch (e) { toast(e.message); return; }
  const r = st.report;
  const hl = backupHealth(r);
  S.backupBadge = hl.level === 'ok' ? '✓' : hl.level === 'bad' ? '⚠️' : '';
  const dot = { ok: '🟢', bad: '🔴', none: '⚪️' }[hl.level];
  const d = dialog(`<h2>Copie de secours</h2>
    <p>Chaque nuit, une copie <b>chiffrée</b> de toutes tes photos part chez un autre hébergeur (Backblaze). Si Cloudflare perdait tout, tu ne perdrais rien.</p>
    <div class="box bk-box"><p><b>${dot} ${esc(hl.text)}</b></p>
      ${r && r.at ? `<p class="muted">${r.files != null ? `${r.files.toLocaleString('fr-FR')} fichiers · ${fmtSize(r.bytes || 0)}` : ''}${r.seconds ? ` · ${Math.max(1, Math.round(r.seconds / 60))} min` : ''}${r.run ? ` · <a href="${esc(r.run)}" target="_blank" rel="noopener">voir le détail</a>` : ''}</p>
      <div class="bk-hist">${(r.history || []).slice(0, 14).reverse().map((x) => `<span class="${x.ok ? 'ok' : 'ko'}" title="${esc(new Date(x.at).toLocaleDateString('fr-FR'))}"></span>`).join('')}</div>` : ''}
    </div>
    ${hl.level === 'none' ? `<p><b>Pour allumer ce voyant</b> (une seule fois) : dans GitHub → ton dépôt <code>photo-plus</code> → Settings → Secrets and variables → Actions → <b>New repository secret</b>, nom <code>BACKUP_REPORT_TOKEN</code>, valeur :</p>
      <div class="linkrow"><input readonly value="${esc(st.token)}"><button class="btn" type="button" id="bkCopy">Copier</button></div>
      <p class="muted" style="font-size:14px">Ce jeton sert seulement à donner des nouvelles de la copie : il n’ouvre aucune photo. Les autres secrets de la copie (clés R2, Backblaze, mot de passe) doivent aussi être en place.</p>` : '<p class="muted" style="font-size:14px">Si une copie échoue ou n’a pas lieu pendant 2 jours, tu reçois une notification (si elles sont activées).</p>'}
    <div class="row">${hl.level !== 'none' ? '<button class="btn" type="button" id="bkTok">Jeton de compte rendu</button>' : ''}<button class="btn primary" value="ok">OK</button></div>`);
  d.querySelector('#bkCopy')?.addEventListener('click', () => copyText(st.token));
  d.querySelector('#bkTok')?.addEventListener('click', () => copyText(st.token));
}

function openFriendsPanel() {
  import('./friends.js').then((m) => m.openFriends({ api, dialog, toast, fmtSize, esc, copyText }));
}

function showLock(msg = '') {
  $('#lock').hidden = false;
  $('#faceBox').hidden = true;
  $('#keyForm').hidden = false;
  $('#lockLead').textContent = 'Ouvre ton lien secret pour voir les photos.';
  $('#lockErr').textContent = msg;
}

// ---------------------------------------------------------------------------------------
// Verrouillage Face ID (passkey de l'appareil)
// ---------------------------------------------------------------------------------------
const RELOCK_MS = 3 * 60 * 1000;
function showFaceLock() {
  $('#lock').hidden = false;
  $('#faceBox').hidden = false;
  $('#keyForm').hidden = true;
  $('#lockLead').textContent = 'Photo + est verrouillé sur cet appareil.';
  $('#lockErr').textContent = '';
}
$('#faceBtn').onclick = async () => {
  $('#lockErr').textContent = '';
  try {
    const k = await lock.unlock();
    if (k) S.keyMem = k;
    S.unlocked = true;
    boot();
  } catch (e) {
    $('#lockErr').textContent = e.name === 'NotAllowedError' ? 'Déverrouillage annulé.' : `Déverrouillage impossible : ${e.message}`;
  }
};
$('#faceAlt').onclick = () => {
  // sans Face ID, il faut retaper / rouvrir le lien secret : on oublie tout ce qui est stocké ici
  lock.disable();
  store.del(KEY_STORE);
  showLock('Le verrou Face ID est désactivé sur cet appareil. Ouvre ton lien secret.');
};
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  const busy = !$('#queue').hidden || ($('#dlg').open && !!$('#exBar'));
  if (lock.enabled() && S.unlocked && hiddenAt && Date.now() - hiddenAt > RELOCK_MS && !busy) location.reload();
});
async function showFaceLockSettings() {
  const on = lock.enabled();
  const ok = await lock.supported();
  const d = dialog(`<h2>Verrouillage Face ID</h2>
    <p>Demande Face ID (ou Touch ID, l’empreinte, le code de l’appareil) à chaque ouverture de Photo + sur <b>cet appareil</b>, et après ${RELOCK_MS / 60000} minutes en arrière-plan.</p>
    ${on ? `<p class="muted">${lock.mode() === 'prf' ? '🔐 Ton lien secret est chiffré sur cet appareil : il est illisible sans ton visage ou ton empreinte.' : 'Verrou d’écran actif. Cet appareil ne permet pas de chiffrer le lien secret, il reste stocké sur l’appareil.'}</p>` : ''}
    ${ok ? '' : '<p class="err">Cet appareil ou ce navigateur ne propose pas Face ID / Touch ID pour les sites web.</p>'}
    <div class="row"><button class="btn" value="no">Fermer</button>${on ? '<button class="btn danger" type="button" id="flOff">Désactiver</button>' : ok ? '<button class="btn primary" type="button" id="flOn">Activer</button>' : ''}</div>`);
  const onBtn = d.querySelector('#flOn');
  if (onBtn) onBtn.onclick = async () => {
    onBtn.disabled = true;
    try {
      const m = await lock.enable(S.key);
      if (m === 'prf') { S.keyMem = S.key; store.del(KEY_STORE); }
      S.unlocked = true;
      d.close();
      toast(m === 'prf' ? 'Verrou Face ID activé : ton lien secret est maintenant chiffré sur cet appareil.' : 'Verrou Face ID activé sur cet appareil.', 5000);
    } catch (e) {
      onBtn.disabled = false;
      toast(e.name === 'NotAllowedError' ? 'Activation annulée.' : `Activation impossible : ${e.message}`);
    }
  };
  const offBtn = d.querySelector('#flOff');
  if (offBtn) offBtn.onclick = () => {
    lock.disable();
    store.set(KEY_STORE, S.key);
    d.close();
    toast('Verrou Face ID désactivé sur cet appareil.');
  };
}
$('#keyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  let k = $('#keyInput').value.trim();
  const m = /[#&](?:k|cle)=([^&]+)/.exec(k);
  if (m) k = decodeURIComponent(m[1]);
  if (!k) return;
  store.set(KEY_STORE, k);
  S.unlocked = true;
  boot();
});

async function boot() {
  const k = readKeyFromUrl();
  if (lock.enabled() && !S.unlocked) return showFaceLock();
  S.key = k;
  if (!S.key) return showLock();
  try {
    await load({ fast: true });
    $('#lock').hidden = true;
    renderTab();
    await Promise.all([loadLib().catch(() => {}), loadPlaces().catch(() => {}), loadComments().catch(() => {}), loadMeta()]);
    refreshAll();
    updateActivityDot();
    openDeepLink();
    if (isAdmin()) {
      await takeSharedFiles();
      fixMissing().then(geocodeMissing).then(autoAnalyze);
      checkFreePool();
      if (!S.account) api('/api/backup').then((st) => { const hl = backupHealth(st.report); S.backupBadge = hl.level === 'ok' ? '✓' : hl.level === 'bad' ? '⚠️' : ''; S.backupBad = hl.level === 'bad'; updateActivityDot(); }).catch(() => {});
      pendingUploads().then((l) => { if (l.length) toast(`${plural(l.length, 'envoi interrompu', 'envois interrompus')} : ajoute à nouveau ${l.length > 1 ? 'les mêmes fichiers' : 'le même fichier'} pour reprendre où ${l.length > 1 ? 'ils en étaient' : 'il en était'}.`, 9000); });
    } else AI.load().then(refreshAll).catch(() => {});
    setTimeout(() => syncOffline().catch(() => {}), 4000);
  } catch (e) {
    if (e.status === 401) { listCache.clear(); store.del(KEY_STORE); S.keyMem = null; lock.disable(); showLock('Ce lien n’est pas (ou plus) valide.'); }
    else showLock(`Impossible de charger : ${e.message}`);
  }
}
/** Ouverture depuis une notification : /?photo=<base> ouvre la photo sur ses commentaires. */
function openDeepLink() {
  const q = new URLSearchParams(location.search);
  if (q.has('souvenir') || q.has('sauvegarde')) {
    const souvenir = q.get('souvenir');
    const bk = q.has('sauvegarde');
    q.delete('souvenir'); q.delete('sauvegarde');
    history.replaceState(history.state, '', location.pathname + (q.toString() ? `?${q}` : '') + location.hash);
    if (bk) { showBackup(); return; }
    S.tab = 'foryou';
    renderTab();
    const m = memories().find((x) => x.id === 'onthisday');
    if (souvenir && m) pushSub({ title: m.title, back: 'Pour toi', grid: true, sub: () => m.sub, items: () => m.list });
    return;
  }
  const gl = [['voyages', 'trip'], ['groupes', 'trip'], ['evenements', 'event'], ['lieux', 'place'], ['saisons', 'season']].find(([k]) => q.has(k));
  if (gl) {
    q.delete(gl[0]);
    history.replaceState(history.state, '', location.pathname + (q.toString() ? `?${q}` : '') + location.hash);
    S.tab = 'albums';
    renderTab();
    openGroupList(gl[1]);
    return;
  }
  const b = q.get('photo');
  if (!b) return;
  q.delete('photo');
  history.replaceState(history.state, '', location.pathname + (q.toString() ? `?${q}` : '') + location.hash);
  const i = S.items.findIndex((it) => it.b === b);
  if (i >= 0) openViewer(S.items, i, { comments: true });
  else toast('Cette photo n’existe plus.');
}
async function reloadAll() {
  await load();
  await loadComments().catch(() => {});
  await loadMeta();
  refreshAll();
  geocodeMissing();
}

// ---------------------------------------------------------------------------------------
// Envoi de fichiers
// ---------------------------------------------------------------------------------------
function put(url, blob, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    if (contentType) xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Stockage : HTTP ${xhr.status}`)));
    xhr.onerror = () => reject(new Error('Réseau interrompu'));
    xhr.send(blob);
  });
}
/** Envoi avec nouvelles tentatives (réseau mobile instable). */
async function putRetry(url, blob, type, onProgress, tries = 3) {
  for (let i = 1; ; i++) {
    try { return await put(url, blob, type, onProgress); } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}
function mimeFor(name, blob) {
  if (blob.type) return blob.type;
  return ({
    heic: 'image/heic', heif: 'image/heif', hif: 'image/heif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
    webp: 'image/webp', gif: 'image/gif', dng: 'image/x-adobe-dng', mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/mp4',
    '3gp': 'video/3gpp', webm: 'video/webm',
  })[ext(name)] || 'application/octet-stream';
}

const queue = { jobs: [], running: 0, done: 0, failed: 0, skipped: 0, total: 0, bytes: 0, sent: 0 };
export function enqueue(entries) {
  if (!entries.length) return;
  $('#queue').hidden = false;
  for (const en of entries) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="n"></span><span class="s">en attente</span>';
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
    ? `Envoi ${Math.min(finished + 1, queue.total)}/${queue.total}…`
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
        if (job.onDone) job.onDone(null);
        if (e.status === 413 && S.account) { S.full = e.data || { error: e.message }; showAccountBanner(); }
      })
      .finally(() => {
        queue.running--;
        updateQueue();
        pump();
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => reloadAll().catch(() => {}), 1500);
      });
  }
}
async function uploadOne(job) {
  const s = job.li.querySelector('.s');
  const { name } = job;
  s.textContent = 'lecture…';
  const blob = job.blob || (await job.getBlob());
  const info = await analyze(blob, name);
  // date donnée par l'import (Snapchat, Google…) ; `soft` : seulement si la photo n'a pas sa propre date EXIF
  const date = job.preset?.date && !(job.preset.soft && info.date && /^(exif|video-apple)$/.test(info.dateSource)) ? job.preset.date : info.date;
  const meta = { ...info.meta, ...(job.preset?.meta || {}), date, source: job.source || 'site web', uploadedAt: new Date().toISOString() };
  if (job.preset?.date && date === job.preset.date) meta.dateSource = job.preset.dateSource || meta.dateSource;
  let last = 0;
  const progress = (p) => {
    queue.sent += p * blob.size - last;
    last = p * blob.size;
    s.textContent = `${Math.round(p * 100)} %`;
    updateQueue();
  };
  const skip = () => {
    if (job.onDone) job.onDone(r && r.b);
    queue.skipped++;
    queue.sent += blob.size;
    job.li.className = 'skip';
    s.textContent = 'déjà présent';
  };
  let r;
  if (blob.size >= BIG) {
    // gros fichier : envoi en morceaux, qui reprend après une coupure (même après avoir fermé la page)
    r = await uploadResumable({
      api, blob, name, onProgress: progress, onStatus: (t) => { s.textContent = t; },
      start: async () => (await api('/api/upload', { method: 'POST', body: { items: [{ name, size: blob.size, date, multipart: true, type: mimeFor(name, blob) }] } })).items[0],
    });
    if (r.error) throw new Error(r.error);
    if (r.exists) return skip();
    // liens des aperçus : redemandés (ceux du début ont pu expirer pendant un long envoi)
    if (r.resumed) r = { ...r, ...(await api('/api/upload', { method: 'POST', body: { items: [{ b: r.b, name, derivedOnly: true }] } })).items[0] };
  } else {
    [r] = (await api('/api/upload', { method: 'POST', body: { items: [{ name, size: blob.size, date }] } })).items;
    if (r.error) throw new Error(r.error);
    if (r.exists) return skip();
    await putRetry(r.o, blob, mimeFor(name, blob), progress);
  }
  queue.sent += blob.size - last;
  s.textContent = 'aperçu…';
  const der = await derivatives(blob, name, info.kind);
  if (der) {
    meta.exif = { ...(meta.exif || {}) };
    if (!meta.exif.width) { meta.exif.width = der.width; meta.exif.height = der.height; }
    if (der.duration) meta.duration = der.duration;
    await Promise.all([putRetry(r.t, der.thumb, 'image/jpeg'), putRetry(r.p, der.preview, 'image/jpeg')]);
  }
  if (info.kind !== 'video' && r.v) {
    const mv = await motionVideo(blob, name).catch(() => null);
    if (mv) { await putRetry(r.v, mv, 'video/mp4'); meta.motion = mv.size; }
  }
  await putRetry(r.m, new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'application/json');
  queue.done++;
  job.li.className = 'done';
  s.textContent = 'ajouté ✓';
  if (job.onDone) job.onDone(r.b);
}
$('#queueClose').onclick = () => {
  $('#queue').hidden = true;
  if (!queue.jobs.length && !queue.running) {
    $('#queueList').innerHTML = '';
    Object.assign(queue, { done: 0, failed: 0, skipped: 0, total: 0, bytes: 0, sent: 0 });
  }
};
window.addEventListener('beforeunload', (e) => {
  if (queue.running || queue.jobs.length) { e.preventDefault(); e.returnValue = ''; }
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

$('#folderInput').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (files.length) sendFolderFiles(files);
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!isAdmin() || !e.dataTransfer?.types?.includes('Files')) return;
  dragDepth++;
  $('#drop').hidden = false;
});
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; } });
window.addEventListener('dragover', (e) => isAdmin() && e.preventDefault());
window.addEventListener('drop', async (e) => {
  if (!isAdmin()) return;
  e.preventDefault();
  dragDepth = 0;
  $('#drop').hidden = true;
  const files = await filesFromDrop(e.dataTransfer);
  sendFolderFiles(files);
});
async function filesFromDrop(dt) {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!entries.length) return [...dt.files];
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) {
      const f = await new Promise((res, rej) => entry.file(res, rej));
      try { Object.defineProperty(f, 'path', { value: entry.fullPath.replace(/^\//, '') }); } catch { /* ignoré */ }
      out.push(f);
    }
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const en of batch) await walk(en);
      } while (batch.length);
    }
  };
  for (const en of entries) await walk(en);
  return out;
}

async function takeSharedFiles() {
  if (!new URLSearchParams(location.search).has('partage')) return;
  history.replaceState(null, '', '/');
  const files = await new Promise((resolve) => {
    const req = indexedDB.open('photoplus-share', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files', { autoIncrement: true });
    req.onerror = () => resolve([]);
    req.onsuccess = () => {
      const tx = req.result.transaction('files', 'readwrite');
      const st = tx.objectStore('files');
      const all = st.getAll();
      all.onsuccess = () => { st.clear(); resolve(all.result || []); };
      all.onerror = () => resolve([]);
    };
  });
  if (files.length) enqueue(files.map((f) => ({ blob: f, name: f.name || `partage-${Date.now()}.jpg`, source: 'partage Android' })));
}

// Réparation automatique (fichiers envoyés par le Raccourci iPhone : vignettes et date)
async function fixMissing() {
  let failed;
  try { failed = new Set(JSON.parse(store.get(FAILED_STORE) || '[]')); } catch { failed = new Set(); }
  const todo = S.items.filter((it) => !it.t && !failed.has(it.b));
  if (!todo.length) return;
  let n = 0;
  for (const it of todo) {
    n++;
    $('#subtitle').textContent = `Préparation des aperçus ${n}/${todo.length}…`;
    try { await fixOne(it); } catch (e) {
      console.warn('Réparation impossible', it.n, e);
      failed.add(it.b);
      store.set(FAILED_STORE, JSON.stringify([...failed].slice(-2000)));
    }
  }
  await reloadAll();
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
    if (der && der.duration) meta.duration = der.duration;
  }
  if (noDate && meta.date) {
    const r = await api('/api/move', { method: 'POST', body: { b, date: meta.date } });
    b = r.b;
  }
  const { items: [r] } = await api('/api/upload', { method: 'POST', body: { items: [{ b, name: f.name, derivedOnly: true }] } });
  if (der) {
    meta.exif = { ...(meta.exif || {}) };
    if (!meta.exif.width) { meta.exif.width = der.width; meta.exif.height = der.height; }
    await Promise.all([putRetry(r.t, der.thumb, 'image/jpeg'), putRetry(r.p, der.preview, 'image/jpeg')]);
  }
  await putRetry(r.m, new Blob([JSON.stringify(meta)], { type: 'application/json' }), 'application/json');
  if (!der) throw new Error('Format non décodable par ce navigateur');
}

// « Vérifier mon installation » : un tour complet en un clic, avec ce qui manque et comment le régler.
async function showCheck() {
  const d = dialog(`<h2>Vérifier mon installation</h2><div class="checks" id="ckList"><p class="muted">Vérification en cours…</p></div>
    <div class="row"><button class="btn" type="button" id="ckAgain">Relancer</button><button class="btn primary" value="ok">OK</button></div>`);
  const ICON = { ok: '✅', warn: '⚠️', bad: '❌', info: 'ℹ️' };
  const rows = [];
  const draw = () => {
    if (!d.open) return;
    d.querySelector('#ckList').innerHTML = rows.map((r, i) => `<div class="ck ck-${r[0]}"><span class="ck-i">${ICON[r[0]]}</span><div><b>${esc(r[1])}</b><br><small class="muted">${esc(r[2] || '')}</small>${r[3] ? `<br><button class="btn small-txt" type="button" data-ck="${i}">${esc(r[3].label)}</button>` : ''}</div></div>`).join('') || '<p class="muted">Vérification en cours…</p>';
  };
  d.querySelector('#ckList').onclick = (e) => { const b = e.target.closest('[data-ck]'); if (b) { const r = rows[+b.dataset.ck]; d.close(); r[3].run(); } };
  d.querySelector('#ckAgain').onclick = () => { d.close(); showCheck(); };
  const add = (...r) => { rows.push(r); draw(); };
  let srv;
  try { srv = await api('/api/check'); } catch (e) { add('bad', 'Serveur injoignable', e.message); return; }
  const c = srv.checks;
  // stockage
  add(c.storage.ok ? 'ok' : 'bad', `Stockage (${c.storage.where || 'R2'})`, c.storage.ok ? `Écriture et lecture OK en ${c.storage.ms} ms.` : `Erreur : ${c.storage.error || 'lecture différente'}. Vérifie les clés du stockage dans Vercel.`);
  // envoi direct depuis ce navigateur (règles CORS du bucket)
  try {
    const r = await fetch(c.corsUrl, { method: 'PUT', body: new Blob(['ok'], { type: 'text/plain' }), headers: { 'Content-Type': 'text/plain' } });
    add(r.ok ? 'ok' : 'bad', 'Envoi direct depuis ce site', r.ok ? 'Le stockage accepte les envois venant de cette adresse.' : `Le stockage a répondu ${r.status}.`);
  } catch {
    add('bad', 'Envoi direct depuis ce site', `Le stockage refuse les envois venant de ${location.origin} : ajoute cette adresse dans les règles CORS du bucket.`);
  }
  // notifications sur cet appareil
  let ps = { supported: false };
  try { ps = await pushState(); } catch { /* non pris en charge */ }
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (!ps.supported) add('warn', 'Notifications sur cet appareil', ios && !standalone ? 'Sur iPhone, ajoute d’abord Photo + à l’écran d’accueil (Partager → Sur l’écran d’accueil), puis ouvre-le depuis l’icône.' : 'Ce navigateur ne prend pas en charge les notifications.');
  else if (ps.perm === 'denied') add('bad', 'Notifications sur cet appareil', 'Bloquées dans les réglages du navigateur pour ce site.');
  else if (!ps.sub) add('warn', 'Notifications sur cet appareil', `Pas activées ici (${plural(c.push.devices || 0, 'appareil inscrit', 'appareils inscrits')} en tout).`, { label: 'Activer', run: showNotifications });
  else add('ok', 'Notifications sur cet appareil', `Activées (${plural(c.push.devices || 0, 'appareil inscrit', 'appareils inscrits')}).`, { label: 'Envoyer un essai', run: async () => { try { await api('/api/push', { method: 'POST', body: { sub: ps.sub.toJSON(), test: true } }); toast('Essai envoyé : la notification doit arriver dans quelques secondes.'); } catch (e) { toast(`Échec : ${e.message}`, 6000); } } });
  // application installée
  add(standalone ? 'ok' : 'info', 'App sur l’écran d’accueil', standalone ? 'Ouverte comme une app.' : 'Pas installée sur cet appareil (facultatif, mais utile sur téléphone).');
  // Raccourci iPhone : dernier envoi reçu
  if (isAdmin()) {
    const sc = S.items.filter((it) => it.m && /raccourci/i.test(it.m.src || ''));
    const last = sc.reduce((m, it) => (it.u > m ? it.u : m), '');
    add(sc.length ? 'ok' : 'info', 'Raccourci iPhone', sc.length ? `${plural(sc.length, 'élément reçu')} par le Raccourci, dernier le ${new Date(last).toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short' })}.` : 'Rien reçu par le Raccourci pour l’instant.', { label: 'Voir le mode d’emploi', run: showIphoneHelp });
    const noThumb = S.items.filter((it) => !it.t).length;
    if (noThumb) add('warn', 'Aperçus', `${plural(noThumb, 'élément')} sans aperçu (format que ce navigateur ne sait pas lire, ou en cours de préparation).`);
  }
  if (srv.owner) {
    const e = c.env;
    add(e.accountSecret ? 'ok' : 'warn', 'Secret des comptes (ACCOUNT_SECRET)', e.accountSecret ? 'Défini.' : 'Absent : si tu changes un jour ton lien administrateur, les clés Backblaze de tes amis ne seraient plus lisibles. Ajoute ACCOUNT_SECRET dans Vercel (une longue phrase aléatoire), une fois pour toutes.');
    add(e.viewKey ? 'ok' : 'info', 'Lien consultation (VIEW_KEY)', e.viewKey ? 'Défini : ta famille peut regarder sans pouvoir modifier.' : 'Pas défini (facultatif).');
    add(e.cronSecret ? 'ok' : 'info', 'Tâche du matin protégée (CRON_SECRET)', e.cronSecret ? 'Défini.' : 'Pas défini (facultatif) : la tâche ne fait de toute façon rien de plus d’une fois par jour.');
    const ran = c.daily && c.daily.last;
    add(ran ? 'ok' : 'warn', 'Tâche du matin (Ce jour-là, alertes, fins d’abonnement)', ran ? `Dernier passage : ${ran}.` : 'Jamais passée : vérifie l’onglet Cron Jobs du projet sur Vercel.');
    const h = backupHealth(c.backup);
    add(h.level === 'ok' ? 'ok' : h.level === 'bad' ? 'bad' : 'warn', 'Copie de secours chiffrée', h.text, { label: 'Détails', run: showBackup });
    add(e.stripe ? 'ok' : 'info', 'Paiements Stripe', e.stripe ? 'Branchés.' : 'Pas branchés (facultatif : seulement pour vendre des espaces de 100 Go).');
  } else if (c.account) {
    const a = c.account;
    if (!a.storage) add('warn', 'Stockage Backblaze', 'Pas encore branché : tu ne peux pas envoyer de photos.', { label: 'Brancher', run: showAccount });
    else if (a.b2used != null) add(a.b2used >= 10e9 ? 'bad' : a.b2used >= 8e9 ? 'warn' : 'ok', 'Place sur Backblaze', `${fmtGo(a.b2used)} sur 10 Go gratuits${a.capFree ? ' (limite activée)' : ' (dépassement autorisé, payant)'}.`, { label: 'Mon espace', run: showAccount });
  }
}

/** Import Google Photos : albums et favoris Google recréés une fois les fichiers envoyés. */
async function addAlbumsAndFavs(albums, favs) {
  await mutateLib((l) => {
    for (const a of albums) {
      let x = l.albums.find((y) => y.name === a.name && y.src === 'google');
      if (!x) {
        x = { id: 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: a.name, items: [], created: new Date().toISOString(), src: 'google' };
        l.albums.push(x);
      }
      x.items = [...new Set([...x.items, ...a.items])];
    }
    l.favorites = [...new Set([...(l.favorites || []), ...favs])];
  });
  refreshAll();
  toast(`${albums.length ? plural(albums.length, 'album Google recréé', 'albums Google recréés') : ''}${albums.length && favs.length ? ', ' : ''}${favs.length ? plural(favs.length, 'favori', 'favoris') : ''} ✓`, 6000);
}
const openTakeout = (files) => import('./takeout.js').then((m) => m.openTakeoutImport({ dialog, enqueue, toast, files, addAlbumsAndFavs }));
const MEDIA_FILE = /\.(jpe?g|png|webp|heic|heif|gif|avif|tiff?|dng|cr2|cr3|nef|arw|raf|orf|rw2|mp4|mov|m4v|3gp|webm|avi|mkv|mts)$/i;
/** Fichiers venant d'un dossier (choix « Envoyer un dossier » ou glisser-déposer) : export Google, Snapchat, ou photos. */
async function sendFolderFiles(files) {
  const { looksLikeTakeout } = await import('./takeout.js');
  if (looksLikeTakeout(files)) return openTakeout(files);
  if (files.some((f) => /\.zip$/i.test(f.name) || f.name === 'memories_history.json')) {
    const { openSnapImport } = await import('./snap.js');
    return openSnapImport({ dialog, enqueue, toast, files });
  }
  const media = files.filter((f) => !/^\./.test(f.name) && !/(^|\/)\./.test(f.webkitRelativePath || '') && (MEDIA_FILE.test(f.name) || /^(image|video)\//.test(f.type)));
  if (!media.length) { toast('Aucune photo ni vidéo dans ce dossier.'); return; }
  const skipped = files.length - media.length;
  if (skipped) toast(`${plural(media.length, 'fichier')} à envoyer (${plural(skipped, 'autre fichier ignoré', 'autres fichiers ignorés')}).`, 5000);
  enqueue(media.map((f) => ({ blob: f, name: f.name })));
}

// Photos animées Android (Motion Photos) envoyées avant que le site sache en extraire la vidéo :
// on relit le début de chaque photo (256 Ko) et, si elle contient une vidéo, on la range à côté (v/<base>.mp4).
const MOTION_STORE = 'photoplus.motionChecked';
function motionCandidates() {
  let seen;
  try { seen = new Set(JSON.parse(store.get(MOTION_STORE) || '[]')); } catch { seen = new Set(); }
  return S.items.filter((it) => !it.video && !it.lv && !it.live && /^(jpe?g|heic|heif)$/.test(it.ext) && !seen.has(it.b)
    && !/apple|iphone/i.test((it.m && it.m.cam) || '') && it.s > 20000 && it.s < 80e6);
}
async function backfillMotion() {
  const todo = motionCandidates();
  if (!todo.length) { toast('Aucune photo à vérifier : tout est déjà à jour.'); return; }
  let seen;
  try { seen = new Set(JSON.parse(store.get(MOTION_STORE) || '[]')); } catch { seen = new Set(); }
  const save = () => store.set(MOTION_STORE, JSON.stringify([...seen].slice(-20000)));
  let found = 0;
  let n = 0;
  const marker = /MotionPhoto|MicroVideo|MotionPhoto_Data/i;
  for (const it of todo) {
    n++;
    $('#subtitle').textContent = `Photos animées : ${n}/${todo.length} vérifiées, ${found} trouvée${found > 1 ? 's' : ''}…`;
    try {
      const f = await api(`/api/file?b=${encodeURIComponent(it.b)}`);
      let hit = false;
      try {
        const head = await fetch(f.o, { headers: { Range: 'bytes=0-262143' } });
        hit = marker.test(new TextDecoder('latin1').decode(await head.arrayBuffer()));
        if (!hit) {
          const tail = await fetch(f.o, { headers: { Range: 'bytes=-64' } });
          hit = tail.status === 206 && /SEFT/.test(new TextDecoder('latin1').decode(await tail.arrayBuffer()));
        }
      } catch { hit = true; } // lecture partielle refusée : on vérifie sur le fichier entier
      if (hit) {
        const res = await fetch(f.o);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const mv = await motionVideo(await res.blob(), f.name);
        if (mv) {
          const { items: [r] } = await api('/api/upload', { method: 'POST', body: { items: [{ b: it.b, name: f.name, derivedOnly: true }] } });
          await putRetry(r.v, mv, 'video/mp4');
          found++;
        }
      }
      seen.add(it.b);
      if (n % 10 === 0) save();
    } catch (e) { console.warn('photo animée', it.n, e); }
  }
  save();
  refreshAll();
  toast(found ? `${plural(found, 'photo animée récupérée', 'photos animées récupérées')} : touche LIVE dans la visionneuse pour les voir bouger.` : 'Aucune photo animée trouvée parmi les photos vérifiées.', 7000);
  if (found) await reloadAll();
}

// ---------------------------------------------------------------------------------------
// Menu « … »
// ---------------------------------------------------------------------------------------
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; });
$('#menuBtn').onclick = (e) => {
  e.stopPropagation();
  const m = $('#menu');
  if (!m.hidden) { m.hidden = true; return; }
  const items = [
    ['zoomin', 'Agrandir les vignettes', '⊕'],
    ['zoomout', 'Réduire les vignettes', '⊖'],
    ['map', 'Carte des lieux', ''],
    ['slideshow', 'Diaporama', '▶︎'],
    null,
    S.account && ['account', S.account.plan === 'free' ? 'Mon espace' : 'Mon abonnement', S.account.plan === 'free' ? (S.account.storage ? 'Backblaze' : 'à brancher') : `${Math.round((100 * S.account.used) / S.account.quota)} %`],
    !S.account && isAdmin() && ['friends', 'Espaces de mes amis', ''],
    S.account ? null : false,
    ['links', 'Mes liens de transfert', ''],
    ['export', 'Exporter toute ma photothèque', '⇩'],
    ['security', 'Sécurité et confidentialité', ''],
    isAdmin() && ['check', 'Vérifier mon installation', ''],
    ['facelock', 'Verrouillage Face ID', lock.enabled() ? 'Activé' : ''],
    isAdmin() && ['activity', 'Activité de ta famille', unseenActivity() ? `${unseenActivity()} nouveau${unseenActivity() > 1 ? 'x' : ''}` : ''],
    isAdmin() && ['notif', 'Notifications', ''],
    isAdmin() && ['usage', 'Espace utilisé et coût', ''],
    isAdmin() && ['ai', 'Analyse sur cet appareil', aiBadge()],
    isAdmin() && ['clean', 'Grand ménage', ''],
    isAdmin() && !S.account && ['backup', 'Copie de secours', S.backupBadge || ''],
    isAdmin() && ['trash', 'Supprimés récemment', S.trash.length ? String(S.trash.length) : ''],
    isAdmin() && ['dups', 'Doublons', ''],
    isAdmin() && motionCandidates().length && ['motion', 'Récupérer les photos animées Android', String(motionCandidates().length)],
    isAdmin() && !isIOS && ['folder', 'Envoyer un dossier entier', ''],
    isAdmin() && ['google', 'Importer depuis Google Photos', ''],
    isAdmin() && ['snap', 'Importer mes Souvenirs Snapchat', ''],
    isAdmin() && ['iphone', 'Envoyer depuis l’iPhone (Raccourci)', ''],
    isAdmin() && ['autobackup', 'Sauvegarde automatique de l’iPhone', ''],
    ['lang', window.PP_LANG === 'en' ? 'Version française' : 'English version', window.PP_LANG === 'en' ? 'FR' : 'EN'],
    ['install', 'Installer l’app sur ce téléphone', ''],
    ['link', 'Copier le lien secret', ''],
    ['logout', 'Oublier le lien sur cet appareil', ''],
  ].filter((x) => x !== false);
  m.innerHTML = items.map((x) => (x ? `<button data-act="${x[0]}"><span>${x[1]}</span><span class="muted">${x[2]}</span></button>` : '<hr>')).join('');
  m.hidden = false;
};
document.addEventListener('click', (e) => { if (!e.target.closest('#menu')) $('#menu').hidden = true; });
$('#menu').addEventListener('click', async (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  $('#menu').hidden = true;
  if (act === 'zoomin') zoomGrid(-1);
  if (act === 'zoomout') zoomGrid(1);
  if (act === 'map') openMapView(undefined, S.stack.length ? 'Retour' : $('#title').textContent);
  if (act === 'slideshow') {
    const sub = S.stack[S.stack.length - 1];
    const src = (sub && sub.items ? sub.items() : S.items).filter((it) => !it.video && thumbUrl(it));
    if (src.length) openViewer(src, 0, { slideshow: true });
  }
  if (act === 'snap') { const { openSnapImport } = await import('./snap.js'); openSnapImport({ dialog, enqueue, toast }); }
  if (act === 'iphone') showIphoneHelp();
  if (act === 'google') openTakeout();
  if (act === 'folder') $('#folderInput').click();
  if (act === 'account') showAccount();
  if (act === 'friends') openFriendsPanel();
  if (act === 'links') showTransfers();
  if (act === 'export') import('./export.js').then((m) => m.openExport({ api, dialog, toast, fmtSize, esc, lib: S.lib, byB: S.byB }));
  if (act === 'security') showSecurity();
  if (act === 'check') showCheck();
  if (act === 'lang' && window.ppSetLang) window.ppSetLang(window.PP_LANG === 'en' ? 'fr' : 'en');
  if (act === 'install') {
    if (installPrompt) { installPrompt.prompt(); installPrompt = null; } else {
      dialog(`<h2>Installer Photo +</h2>
        <p><strong>iPhone (Safari)</strong> : bouton Partager ⬆︎ → « Sur l’écran d’accueil ». L’app s’ouvre alors en plein écran comme une vraie app.</p>
        <p><strong>Android (Chrome)</strong> : menu ⋮ → « Installer l’application ». « Photo + » apparaît ensuite dans le menu Partager de Google Photos et de la Galerie.</p>
        <div class="row"><button class="btn primary" value="ok">OK</button></div>`);
    }
  }
  if (act === 'link') {
    const link = `${location.origin}/#k=${encodeURIComponent(S.key)}`;
    try { await navigator.clipboard.writeText(link); toast(isAdmin() ? 'Lien administrateur copié : ne le partage pas.' : 'Lien copié'); } catch {
      dialog(`<h2>Ton lien secret</h2><p class="copy">${esc(link)}</p><div class="row"><button class="btn primary" value="ok">OK</button></div>`);
    }
  }
  if (act === 'logout') {
    store.del(KEY_STORE); store.del(OFF_STORE); lock.disable(); await listCache.clear();
    // photos et listes gardées pour le hors ligne : effacées de cet appareil
    if ('caches' in window) for (const k of await caches.keys()) if (/^photoplus-(data|offline)-/.test(k)) await caches.delete(k);
    location.reload();
  }
  if (act === 'facelock') showFaceLockSettings();
  if (act === 'autobackup') showAutoBackupHelp();
  if (act === 'trash') openTrash();
  if (act === 'activity') showActivity();
  if (act === 'notif') showNotifications();
  if (act === 'usage') import('./usage.js').then((m) => m.openUsage({ api, dialog, toast, fmtSize, esc, items: S.items, account: S.account }));
  if (act === 'dups') openDups();
  if (act === 'motion') backfillMotion();
  if (act === 'ai') showAnalysis();
  if (act === 'clean') openClean();
  if (act === 'backup') showBackup();
});

function showAutoBackupHelp() {
  dialog(`
    <h2>Sauvegarde automatique de l’iPhone</h2>
    <p>Chaque nuit, l’iPhone envoie tout seul les photos et vidéos des derniers jours, en <strong>original</strong> (HEIC, ProRAW, vidéos 4K). Ce qui est déjà sauvegardé est ignoré.</p>
    <p><strong>1. Le raccourci</strong> (2 minutes, une seule fois)</p>
    <ol>
      <li>Crée d’abord le raccourci « Photo + » (menu ⋯ → Envoyer depuis l’iPhone), avec l’étape « Si exists… ».</li>
      <li>Dans Raccourcis, <strong>duplique-le</strong> et renomme la copie « Photo + auto ».</li>
      <li>Au tout début de la copie, ajoute <strong>Rechercher des photos</strong> : filtre <em>Date d’ajout</em> → <em>est dans les derniers</em> → <code>3 jours</code>, sans limite.</li>
      <li>Dans <strong>Répéter avec chaque élément</strong>, remplace l’entrée par <em>Photos</em> (le résultat de « Rechercher des photos »).</li>
    </ol>
    <p><strong>2. L’automatisation</strong></p>
    <ol>
      <li>Raccourcis → onglet <strong>Automatisation</strong> → <strong>+</strong> → <strong>Heure de la journée</strong>.</li>
      <li>Choisis par exemple <code>3:00</code>, <strong>Tous les jours</strong>, puis coche <strong>Exécuter immédiatement</strong> (et désactive « Me notifier lors de l’exécution » si tu préfères).</li>
      <li>Action : <strong>Exécuter le raccourci</strong> → « Photo + auto ».</li>
    </ol>
    <p class="note">Les Live Photos gardent leur vidéo si tu as ajouté les étapes « Live Photos » au raccourci « Photo + » avant de le dupliquer.</p>
    <p class="note">Conseils : laisse l’iPhone en charge et en Wi-Fi la nuit. Si des photos sont encore « optimisées » dans iCloud, l’iPhone télécharge d’abord l’original, ce qui peut prendre du temps la première fois. Les aperçus sont préparés à la prochaine ouverture de Photo +.</p>
    <div class="row"><button class="btn primary" value="ok">OK</button></div>`);
}

function showIphoneHelp() {
  const url = `${location.origin}/api/shortcut`;
  dialog(`
    <h2>Raccourci iPhone « Photo + »</h2>
    <p>Il apparaît dans le menu <strong>Partager</strong> de l’app Photos et envoie les fichiers d’origine, sans conversion.</p>
    <ol>
      <li>Ouvre l’app <strong>Raccourcis</strong> → <strong>+</strong> → nomme-le « Photo + ».</li>
      <li>Touche ⓘ (Détails) → active <strong>Afficher dans la feuille de partage</strong> → types acceptés : <em>Images</em> et <em>Médias</em>.</li>
      <li>Ajoute l’action <strong>Répéter avec chaque élément</strong> (entrée : <em>Entrée du raccourci</em>). Dans la boucle :</li>
      <li><strong>Obtenir les détails des images</strong> → <em>Date de la prise de vue</em> de <em>Élément répété</em>.</li>
      <li><strong>Formater la date</strong> → format <em>Personnalisé</em> : <code>yyyy-MM-dd HH:mm:ss</code>.</li>
      <li><strong>Obtenir le nom</strong> de <em>Élément répété</em> (avec l’extension, ex. IMG_1234.HEIC).</li>
      <li><strong>Obtenir le contenu de l’URL</strong> : URL <code>${esc(url)}</code>, méthode <em>POST</em>, en-tête <code>Authorization</code> = <code class="copy">Bearer ${esc(S.key)}</code>, corps <em>JSON</em> avec <code>name</code> = Nom et <code>date</code> = Date formatée.</li>
      <li><strong>Obtenir la valeur du dictionnaire</strong> pour la clé <code>exists</code>, puis <strong>Si</strong> la valeur <em>est</em> <code>0</code> (ou « Faux ») :</li>
      <li>dans le « Si » : <strong>Obtenir la valeur du dictionnaire</strong> pour la clé <code>url</code> (du résultat de l’étape 7), puis <strong>Obtenir le contenu de l’URL</strong> : URL = <em>Valeur du dictionnaire</em>, méthode <em>PUT</em>, corps <em>Fichier</em> = <em>Élément répété</em>.</li>
    </ol>
    <p><strong>Live Photos</strong> (facultatif, pour garder aussi la petite vidéo) : toujours dans le « Si », après l’étape 9 :</p>
    <ol start="10">
      <li><strong>Obtenir les détails des images</strong> → <em>Type de photo</em> de <em>Élément répété</em>, puis <strong>Si</strong> <em>Type de photo</em> <em>contient</em> <code>Live</code> :</li>
      <li><strong>Encoder le média</strong> : <em>Élément répété</em> (taille : <em>Passthrough</em>, « Audio seulement » désactivé). Ça donne la vidéo de la Live Photo.</li>
      <li><strong>Remplacer le texte</strong> : dans le <em>Nom</em> (étape 6), remplace <code>\\.[A-Za-z]+$</code> par <code>.MOV</code> (active « Expression régulière »).</li>
      <li>Recommence les étapes 7 à 9 avec <code>name</code> = <em>Texte mis à jour</em>, la même <code>date</code>, et pour le PUT le corps <em>Média encodé</em>.</li>
    </ol>
    <p class="note">Le site reconnaît tout seul la vidéo (même nom, même heure) et affiche le bouton LIVE sur la photo. La photo reste l’original exact ; la vidéo est réencodée par l’iPhone, sans perte visible. Si ton iPhone n’a pas « Type de photo », choisis « Type de média ».</p>
    <p class="note">Le « Si » évite de renvoyer un fichier déjà sauvegardé : c’est ce qui permet la <strong>sauvegarde automatique quotidienne</strong> (menu ⋯).</p>
    <p class="note">Ensuite : Photos → sélectionne des photos/vidéos → Partager → « Photo + ». Les aperçus sont préparés automatiquement à la prochaine ouverture du site. Garde ce raccourci pour toi : il contient ta clé.</p>
    <div class="row"><button class="btn" value="copy">Copier l’en-tête</button><button class="btn primary" value="ok">OK</button></div>`, (v) => {
    if (v === 'copy') navigator.clipboard?.writeText(`Bearer ${S.key}`).then(() => toast('En-tête copié'), () => {});
  });
}

// ---------------------------------------------------------------------------------------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('SW', e));
window.addEventListener('hashchange', () => { if (/[#&](k|cle)=/.test(location.hash)) boot(); });
boot();
