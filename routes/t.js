import { send, readJson, BASE_RE, safeName, stamp, stableId } from '../lib/http.js';
import { getWithEtag, getText, putText, listAll, makeSigner, rfc3986, main, storage, head } from '../lib/r2.js';
import { accountForUid, checkRoom } from '../lib/accounts.js';
import { storageConfig } from '../lib/byo.js';
import { SHARE_ID_RE, checkPassword, isExpired } from '../lib/shares.js';
import { readComments, addComment, toggleReaction, clean } from '../lib/comments.js';
import { notifyOwner } from '../lib/push.js';
import { siteUrl } from '../lib/site.js';
import { guestMessage } from './comments.js';
import { invalidate, listing } from '../lib/listcache.js';

// Ajouts de la famille dans un album partagé (si le propriétaire l'a permis) : au plus 1 Go par fichier,
// 30 Go par lien en tout, et la place de l'espace (abonné) est vérifiée comme pour ses propres envois.
const GUEST_MAX_FILE = 1e9;
const GUEST_MAX_TOTAL = Number(process.env.GUEST_MAX_BYTES || 30e9);

// Page publique d'un lien de transfert (aucune clé secrète nécessaire, seulement l'identifiant du lien).
//  POST { id, password?, action?: 'open' | 'download' }
//   open     → { title, message, expires, items:[{ n, s, t, p, o, video }] }  (compte une visite)
//   download → compte un téléchargement
//   comment  { b, text, by } / react { b, emoji, by } → albums « famille » seulement : commentaires et réactions
//   upload   { files: [{ name, size, date }], by } → albums famille ouverts aux ajouts : liens d'envoi direct
//   added    { bs, by } → range dans l'album les fichiers envoyés (vérifiés dans le stockage)
const DL_HEADER = (name) => `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${rfc3986(name)}`;
const isVideo = (n) => /\.(mov|mp4|m4v|3gp|webm|avi|mkv)$/i.test(n);

async function bump(id, field) {
  for (let i = 0; i < 3; i++) {
    const r = await main.getWithEtag(`share/${id}.json`);
    if (!r) return;
    const s = JSON.parse(r.text);
    s[field] = (s[field] || 0) + 1;
    try { await main.putText(`share/${id}.json`, JSON.stringify(s), { ifMatch: r.etag }); return; } catch (e) { if (e.status !== 412) return; }
  }
}

/** 10 mauvais mots de passe → lien bloqué 15 minutes. */
async function failedAttempt(id) {
  for (let i = 0; i < 3; i++) {
    const r = await main.getWithEtag(`share/${id}.json`);
    if (!r) return;
    const s = JSON.parse(r.text);
    s.fails = (s.fails || 0) + 1;
    if (s.fails >= 10) { s.fails = 0; s.lockUntil = new Date(Date.now() + 15 * 60000).toISOString(); }
    try { await main.putText(`share/${id}.json`, JSON.stringify(s), { ifMatch: r.etag }); return; } catch (e) { if (e.status !== 412) return; }
  }
}

export default async function t(req, res) {
  // Le lien est indexé dans le bucket du site ; les photos d'un ami qui a son propre stockage sont chez lui.
  try {
    if (req.method !== 'POST') return send(res, 405, { error: 'Méthode non autorisée' });
    const body = await readJson(req);
    req.body = body;
    const id = body.id;
    let cfg = null;
    if (SHARE_ID_RE.test(id || '')) {
      const r = await main.getWithEtag(`share/${id}.json`);
      const s = r ? JSON.parse(r.text) : null;
      if (s && s.uid) {
        const a = await accountForUid(s.uid);
        if (a && a.a.storage) cfg = storageConfig(a.a.storage);
      }
    }
    return cfg ? storage.run(cfg, () => open(req, res)) : open(req, res);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}

async function open(req, res) {
  try {
    if (req.method !== 'POST') return send(res, 405, { error: 'Méthode non autorisée' });
    const body = await readJson(req);
    const { id, password, action = 'open' } = body;
    if (!SHARE_ID_RE.test(id || '')) return send(res, 404, { error: 'Ce lien n’existe pas.' });
    const r = await main.getWithEtag(`share/${id}.json`);
    if (!r) return send(res, 404, { error: 'Ce lien n’existe pas ou a été supprimé.' });
    const s = JSON.parse(r.text);
    if (isExpired(s)) return send(res, 410, { error: 'Ce lien a expiré.' });
    if (s.pw && s.lockUntil && Date.parse(s.lockUntil) > Date.now()) {
      return send(res, 429, { error: 'Trop d’essais de mot de passe. Réessaie dans un quart d’heure.' });
    }
    if (!checkPassword(password, s.pw)) {
      await new Promise((ok) => setTimeout(ok, 600)); // freine les essais en rafale
      if (password) await failedAttempt(id).catch(() => {});
      return send(res, 401, { needPassword: true, wrong: !!password, title: s.title || '' });
    }
    if (action === 'download') { await bump(id, 'downloads'); return send(res, 200, { ok: true }); }

    if (action === 'comment' || action === 'react') {
      if (!s.album) return send(res, 403, { error: 'Les commentaires ne sont possibles que sur un album partagé.' });
      const px = s.px || '';
      const lib = JSON.parse((await getText(`${px}state/library.json`).catch(() => null)) || '{}');
      const a = (lib.albums || []).find((x) => x.id === s.album);
      const b = String(body.b || '');
      if (!a || !a.items.includes(b)) return send(res, 404, { error: 'Photo introuvable dans cet album' });
      const author = { by: clean(body.by, 40), guest: true };
      const r = action === 'react'
        ? await toggleReaction(px, b, String(body.emoji || ''), author)
        : await addComment(px, b, body.text, author);
      if (r.error) return send(res, r.status, { error: r.error });
      const entry = r.comment || (r.on && r.entry);
      if (entry) {
        const site = siteUrl(req);
        const m = guestMessage(entry, b, site);
        m.body = `${m.body} · album « ${a.name} »`.slice(0, 220);
        await notifyOwner(px, m, site);
      }
      return send(res, 200, r);
    }

    if (action === 'upload' || action === 'added') return guestAdd(req, res, s, id, body);

    const remaining = s.expires ? Math.floor((Date.parse(s.expires) - Date.now()) / 1000) : Infinity;
    const signer = makeSigner({ expires: Math.max(60, Math.min(3 * 3600, remaining)) });
    const px = s.px || '';
    let title = s.title || '';
    let wanted;
    if (s.album) {
      // album « famille » : on lit le contenu actuel de l'album
      const lib = JSON.parse((await getText(`${px}state/library.json`).catch(() => null)) || '{}');
      const a = (lib.albums || []).find((x) => x.id === s.album);
      if (!a) return send(res, 410, { error: 'Cet album n’existe plus.' });
      title = a.name || title;
      const hid = new Set(lib.hidden || []); // les photos masquées ne sortent jamais par un lien famille
      wanted = new Set(a.items.filter((b) => !hid.has(b)));
    } else wanted = new Set(s.items);
    // Liste en une fois les fichiers de l'espace (cache de 2 minutes partagé avec la photothèque, lib/listcache.js).
    const L = await listing(px);
    const { o: originals, t: thumbs, p: previews } = L;
    const trash = new Set(L.x.map((o) => o.key.slice(px.length + 2)));
    const hasT = new Set(thumbs.map((o) => o.key.slice(px.length + 2, -4)));
    const hasP = new Set(previews.map((o) => o.key.slice(px.length + 2, -4)));
    const comments = s.album ? (await readComments(px).catch(() => ({ data: {} }))).data : {};
    // vidéos : version de lecture légère, si elle a été préparée (state/video.json, voir routes/video.js)
    let vids = {}; let trims = {};
    try {
      const vj = JSON.parse((await getText(`${px}state/video.json`).catch(() => null)) || '{}') || {};
      vids = vj.items || {}; trims = vj.trim || {};
    } catch { vids = {}; }
    const items = [];
    for (const o of originals) {
      const m = /^o\/([^/]+)\/(.+)$/.exec(o.key.slice(px.length));
      if (!m || !wanted.has(m[1]) || trash.has(m[1])) continue;
      const [, b, n] = m;
      items.push({
        n, s: o.size, d: b.slice(0, 15), video: isVideo(n),
        ...(s.album ? { b, c: comments[b] || [] } : {}),
        t: hasT.has(b) ? signer.presign('GET', `${px}t/${b}.jpg`) : null,
        p: hasP.has(b) ? signer.presign('GET', `${px}p/${b}.jpg`) : null,
        o: signer.presign('GET', o.key),
        ...(isVideo(n) && (vids[b] || trims[b]) ? {
          vi: { ...(vids[b] || {}), tr: trims[b] || null },
          sv: vids[b] && vids[b].s > 0 ? signer.presign('GET', `${px}s/${b}.mp4`) : null,
          k: vids[b] && vids[b].sb ? signer.presign('GET', `${px}k/${b}.jpg`) : null,
        } : {}),
        dl: signer.presign('GET', o.key, { query: { 'response-content-disposition': DL_HEADER(n) } }),
      });
    }
    items.sort((a, b) => (a.d < b.d ? -1 : 1));
    await bump(id, 'views').catch(() => {});
    send(res, 200, { title, message: s.message || '', expires: s.expires, created: s.created, album: !!s.album, comments: !!s.album, contrib: !!(s.album && s.contrib), items });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}

async function guestAdd(req, res, s, id, body) {
  if (!s.album || !s.contrib) return send(res, 403, { error: 'Cet album ne reçoit pas de photos.' });
  const px = s.px || '';
  const by = clean(body.by, 40);
  if (!by) return send(res, 400, { error: 'Indique ton prénom.' });
  if (body.action === 'upload') {
    const files = (Array.isArray(body.files) ? body.files : []).slice(0, 20);
    if (!files.length) return send(res, 400, { error: 'Aucun fichier' });
    const size = files.reduce((n, f) => n + (Number(f.size) || 0), 0);
    if (files.some((f) => !(Number(f.size) > 0) || Number(f.size) > GUEST_MAX_FILE)) return send(res, 413, { error: 'Fichier trop gros (1 Go au plus par fichier).' });
    if ((s.addedBytes || 0) + size > GUEST_MAX_TOTAL) return send(res, 413, { error: 'Cet album a reçu le maximum de photos possible par ce lien.' });
    if (s.uid) {
      const a = await accountForUid(s.uid);
      if (!a) return send(res, 410, { error: 'Cet album n’existe plus.' });
      const full = await checkRoom(a.a, px, size);
      if (full) return send(res, 413, { error: 'L’espace de la personne qui partage cet album est plein.' });
    }
    await reserve(id, size, files.length);
    const signer = makeSigner({ expires: 3 * 3600 });
    const out = await Promise.all(files.map(async (f) => {
      const name = safeName(f.name);
      const st = stamp(f.date);
      let b = `${st}_${stableId(name, st)}`;
      let key = `${px}o/${b}/${name}`;
      const ex = await head(key);
      if (ex && ex.size === Number(f.size)) return { b, exists: true };
      if (ex) { b = `${st}_${stableId(name, f.size, st)}`; key = `${px}o/${b}/${name}`; if (await head(key)) return { b, exists: true }; }
      if (!BASE_RE.test(b)) return { error: 'Date invalide' };
      return {
        b,
        o: signer.presign('PUT', key, { headers: { 'content-length': Number(f.size) } }),
        t: signer.presign('PUT', `${px}t/${b}.jpg`),
        p: signer.presign('PUT', `${px}p/${b}.jpg`),
        m: signer.presign('PUT', `${px}m/${b}.json`),
      };
    }));
    return send(res, 200, { items: out });
  }
  // added : les fichiers sont-ils bien arrivés ? → dans l'album
  const bs = [...new Set((Array.isArray(body.bs) ? body.bs : []).map(String).filter((b) => BASE_RE.test(b)))].slice(0, 200);
  const ok = [];
  for (let i = 0; i < bs.length; i += 20) {
    const found = await Promise.all(bs.slice(i, i + 20).map((b) => listAll(`${px}o/${b}/`).then((l) => l.length > 0).catch(() => false)));
    bs.slice(i, i + 20).forEach((b, k) => found[k] && ok.push(b));
  }
  if (!ok.length) return send(res, 400, { error: 'Aucun fichier reçu' });
  let name = '';
  for (let i = 0; i < 4; i++) {
    const r = await getWithEtag(`${px}state/library.json`);
    const lib = r ? JSON.parse(r.text) : { favorites: [], albums: [] };
    const a = (lib.albums || []).find((x) => x.id === s.album);
    if (!a) return send(res, 410, { error: 'Cet album n’existe plus.' });
    name = a.name;
    a.items = [...new Set([...a.items, ...ok])];
    a.by = { ...(a.by || {}) };
    for (const b of ok) a.by[b] = by; // qui a ajouté quoi
    try {
      await putText(`${px}state/library.json`, JSON.stringify(lib), r ? { ifMatch: r.etag } : { ifNoneMatch: '*' });
      break;
    } catch (e) { if (e.status !== 412 || i === 3) throw e; }
  }
  await invalidate(px);
  const site = siteUrl(req);
  await notifyOwner(px, { title: `${by} a ajouté ${ok.length > 1 ? `${ok.length} photos` : 'une photo'} 📷`, body: `Dans l’album « ${name} »`, url: `${site}/?photo=${ok[0]}` }, site);
  return send(res, 200, { ok: ok.length });
}

/** Compte la place réservée par les ajouts de la famille sur ce lien. */
async function reserve(id, bytes, n) {
  for (let i = 0; i < 3; i++) {
    const r = await main.getWithEtag(`share/${id}.json`);
    if (!r) return;
    const sh = JSON.parse(r.text);
    sh.addedBytes = (sh.addedBytes || 0) + bytes;
    sh.added = (sh.added || 0) + n;
    try { await main.putText(`share/${id}.json`, JSON.stringify(sh), { ifMatch: r.etag }); return; } catch (e) { if (e.status !== 412) return; }
  }
}
