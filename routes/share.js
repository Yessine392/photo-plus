import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { putText, getText, listAll, del, head, main } from '../lib/r2.js';
import { newShareId, hashPassword, SHARE_ID_RE } from '../lib/shares.js';
import { siteUrl } from '../lib/site.js';

// Gestion de mes liens de transfert.
//  GET              → { shares: [...] }
//  POST { bs, days, password?, title?, message? } → { id, url, expires }
//  POST { album, password?, message? } → lien « famille » d'un album, en lecture seule et sans date de fin :
//        le contenu suit l'album (les photos ajoutées plus tard apparaissent aussi).
//  DELETE ?id=…     → supprime le lien (les photos ne sont pas touchées)
const MAX_ITEMS = 2000;

export default handler(async (req, res, role, { px, acct }) => {
  const site = siteUrl(req);
  if (req.method === 'GET') {
    const objs = await listAll(`${px}shares/`);
    const shares = (await Promise.all(objs.map(async (o) => {
      try { return JSON.parse(await getText(o.key)); } catch { return null; }
    }))).filter(Boolean);
    // compteurs à jour
    await Promise.all(shares.map(async (s) => {
      try { const full = JSON.parse(await main.getText(`share/${s.id}.json`)); s.downloads = full.downloads || 0; s.views = full.views || 0; } catch { s.gone = true; }
      s.url = `${site}/t.html#${s.id}`;
    }));
    shares.sort((a, b) => (a.created < b.created ? 1 : -1));
    return send(res, 200, { shares });
  }
  if (role !== 'admin') return send(res, 403, { error: 'Accès en lecture seule' });
  if (req.method === 'DELETE') {
    const id = new URL(req.url, 'http://x').searchParams.get('id') || '';
    if (!SHARE_ID_RE.test(id)) return send(res, 400, { error: 'Lien invalide' });
    if (!(await head(`${px}shares/${id}.json`))) return send(res, 404, { error: 'Lien introuvable' });
    await Promise.all([main.del(`share/${id}.json`), del(`${px}shares/${id}.json`)]);
    return send(res, 200, { ok: true });
  }
  const body = await readJson(req);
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
    const share = { px, ...(acct ? { uid: acct.uid } : {}), album, title, message: String(body.message || '').trim().slice(0, 1000), created, expires: null, pw: pw ? hashPassword(pw) : null, downloads: 0, views: 0 };
    await main.putText(`share/${id}.json`, JSON.stringify(share), { ifNoneMatch: '*' });
    await putText(`${px}shares/${id}.json`, JSON.stringify({ id, title, album, n: a.items.length, created, expires: null, pw: !!pw }));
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
