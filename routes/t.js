import { send, readJson } from '../lib/http.js';
import { getWithEtag, getText, putText, listAll, makeSigner, rfc3986, main, storage } from '../lib/r2.js';
import { accountForUid } from '../lib/accounts.js';
import { storageConfig } from '../lib/byo.js';
import { trashMap } from '../lib/trash.js';
import { SHARE_ID_RE, checkPassword, isExpired } from '../lib/shares.js';
import { readComments, addComment, toggleReaction, clean } from '../lib/comments.js';
import { notifyOwner } from '../lib/push.js';
import { siteUrl } from '../lib/site.js';
import { guestMessage } from './comments.js';

// Page publique d'un lien de transfert (aucune clé secrète nécessaire, seulement l'identifiant du lien).
//  POST { id, password?, action?: 'open' | 'download' }
//   open     → { title, message, expires, items:[{ n, s, t, p, o, video }] }  (compte une visite)
//   download → compte un téléchargement
//   comment  { b, text, by } / react { b, emoji, by } → albums « famille » seulement : commentaires et réactions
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
    const trash = await trashMap(px);
    // Liste en une fois les originaux de l'espace (plus rapide que d'interroger chaque élément).
    const [originals, thumbs, previews] = await Promise.all([listAll(`${px}o/`), listAll(`${px}t/`), listAll(`${px}p/`)]);
    const hasT = new Set(thumbs.map((o) => o.key.slice(px.length + 2, -4)));
    const hasP = new Set(previews.map((o) => o.key.slice(px.length + 2, -4)));
    const comments = s.album ? (await readComments(px).catch(() => ({ data: {} }))).data : {};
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
        dl: signer.presign('GET', o.key, { query: { 'response-content-disposition': DL_HEADER(n) } }),
      });
    }
    items.sort((a, b) => (a.d < b.d ? -1 : 1));
    await bump(id, 'views').catch(() => {});
    send(res, 200, { title, message: s.message || '', expires: s.expires, created: s.created, album: !!s.album, comments: !!s.album, items });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}
