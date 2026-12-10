import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { putText, getText, listAll, del, head, main } from '../lib/r2.js';
import { newShareId, hashPassword, SHARE_ID_RE } from '../lib/shares.js';
import { siteUrl } from '../lib/site.js';

// Gestion de mes liens de transfert.
//  GET              → { shares: [...] }
//  POST { bs, days, password?, title?, message? } → { id, url, expires }
//  POST { album, password?, message? } → lien « famille » d'un album, en lecture seule et sans date de fin :
//        le contenu suit l'album (les photos ajoutées plus tard apparaissent aussi).
//        contrib: true → la famille peut aussi AJOUTER ses photos à l'album (routes/t.js, action upload/added)
//  POST { id, contrib } → active / coupe les ajouts de la famille sur un album partagé
//  DELETE ?id=…     → supprime le lien (les photos ne sont pas touchées)
const MAX_ITEMS = 2000;

export default handler(async (req, res, role, { px, acct }) => {
  const site = siteUrl(req);
  // les liens donnent accès aux originaux (et parfois le droit d'ajouter des photos) : propriétaire de l'espace seulement
  if (role !== 'admin') return send(res, 403, { error: 'Accès en lecture seule' });
  if (req.method === 'GET') {
    const objs = await listAll(`${px}shares/`);
    const shares = (await Promise.all(objs.map(async (o) => {
      try { return JSON.parse(await getText(o.key)); } catch { return null; }
    }))).filter(Boolean);
    // compteurs à jour
    await Promise.all(shares.map(async (s) => {
      try { const full = JSON.parse(await main.getText(`share/${s.id}.json`)); s.downloads = full.downloads || 0; s.views = full.views || 0; s.contrib = !!full.contrib; s.added = full.added || 0; } catch { s.gone = true; }
      s.url = `${site}/t.html#${s.id}`;
    }));
    shares.sort((a, b) => (a.created < b.created ? 1 : -1));
    return send(res, 200, { shares });
  }
  if (req.method === 'DELETE') {
    const id = new URL(req.url, 'http://x').searchParams.get('id') || '';
    if (!SHARE_ID_RE.test(id)) return send(res, 400, { error: 'Lien invalide' });
    if (!(await head(`${px}shares/${id}.json`))) return send(res, 404, { error: 'Lien introuvable' });
    await Promise.all([main.del(`share/${id}.json`), del(`${px}shares/${id}.json`)]);
    return send(res, 200, { ok: true });
  }
  const body = await readJson(req);
  if (body.id !== undefined && body.contrib !== undefined) {
    // album famille existant : autoriser (ou non) la famille à y ajouter ses photos
    const id = String(body.id);
    if (!SHARE_ID_RE.test(id) || !(await head(`${px}shares/${id}.json`))) return send(res, 404, { error: 'Lien introuvable' });
    for (let i = 0; i < 3; i++) {
      const r = await main.getWithEtag(`share/${id}.json`);
      if (!r) return send(res, 404, { error: 'Lien introuvable' });
      const sh = JSON.parse(r.text);
      if (!sh.album || sh.px !== px) return send(res, 400, { error: 'Seul un album partagé peut recevoir des photos' });
      sh.contrib = !!body.contrib;
      try { await main.putText(`share/${id}.json`, JSON.stringify(sh), { ifMatch: r.etag }); break; } catch (e) { if (e.status !== 412 || i === 2) throw e; }
    }
    const idx = JSON.parse((await getText(`${px}shares/${id}.json`)) || '{}');
    await putText(`${px}shares/${id}.json`, JSON.stringify({ ...idx, contrib: !!body.contrib }));
    return send(res, 200, { ok: true, contrib: !!body.contrib });
  }
  if (body.album !== undefined) {
    const album = String(body.album);
    if (!/^a[a-z0-9]{1,20}$/.test(album)) return send(res, 400, { error: 'Album invalide' });
    const lib = JSON.parse((await getText(`${px}state/library.json`).catch(() => null)) || '{}');
    const a = (lib.albums || []).find((x) => x.id === album);
    if (!a) return send(res, 404, { error: 'Album introuvable' });
    const pw = String(body.password || '');
    const id = newShareId();
    const created = new Date().toISOString();
    const title = String(a.name || '').slice(0, 80);
    const share = { px, ...(acct ? { uid: acct.uid } : {}), album, title, message: String(body.message || '').trim().slice(0, 1000), created, expires: null, pw: pw ? hashPassword(pw) : null, downloads: 0, views: 0, contrib: !!body.contrib };
    await main.putText(`share/${id}.json`, JSON.stringify(share), { ifNoneMatch: '*' });
    await putText(`${px}shares/${id}.json`, JSON.stringify({ id, title, album, n: a.items.length, created, expires: null, pw: !!pw, contrib: !!body.contrib }));
    return send(res, 200, { id, url: `${site}/t.html#${id}`, expires: null });
  }
  const bs = [...new Set((Array.isArray(body.bs) ? body.bs : []).filter((b) => BASE_RE.test(String(b))))].slice(0, MAX_ITEMS);
  if (!bs.length) return send(res, 400, { error: 'Aucun élément sélectionné' });
  const days = Math.min(30, Math.max(1, Math.round(Number(body.days) || 7)));
  const title = String(body.title || '').trim().slice(0, 80);
  const message = String(body.message || '').trim().slice(0, 1000);
  const pw = String(body.password || '');
  const id = newShareId();
  const created = new Date();
  const expires = new Date(created.getTime() + days * 86400000);
  const share = {
    px, ...(acct ? { uid: acct.uid } : {}), items: bs, title, message, created: created.toISOString(), expires: expires.toISOString(),
    pw: pw ? hashPassword(pw) : null, downloads: 0, views: 0,
  };
  await main.putText(`share/${id}.json`, JSON.stringify(share), { ifNoneMatch: '*' });
  await putText(`${px}shares/${id}.json`, JSON.stringify({ id, title, n: bs.length, created: share.created, expires: share.expires, pw: !!pw }));
  send(res, 200, { id, url: `${site}/t.html#${id}`, expires: share.expires });
}, { methods: ['GET', 'POST', 'DELETE'] });
