import crypto from 'node:crypto';
import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { getWithEtag, putText } from '../lib/r2.js';

// Commentaires sur les photos, rangés dans un seul petit fichier state/comments.json :
//   { "<base>": [ { id, t (texte), at (date ISO), by (prénom, facultatif) }, … ], … }
// Le serveur fait lui-même la lecture-modification-écriture (avec If-Match), ce qui permet
// aux personnes qui ont le lien « consultation » d'ajouter un commentaire sans pouvoir
// toucher au reste. Seul le propriétaire (lien admin) peut supprimer un commentaire.
const FILE = 'state/comments.json';
const MAX_TEXT = 2000;
const MAX_PER_PHOTO = 300;
const MAX_FILE = 3 * 1024 * 1024;

const clean = (s, n) => String(s || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, n);

async function read(key) {
  const r = await getWithEtag(key);
  let data = {};
  try { data = r ? JSON.parse(r.text) || {} : {}; } catch { data = {}; }
  if (typeof data !== 'object' || Array.isArray(data)) data = {};
  return { data, etag: r ? r.etag : null };
}

async function mutate(key, fn) {
  for (let i = 0; i < 8; i++) {
    if (i) await new Promise((ok) => setTimeout(ok, 40 + Math.random() * 120 * i)); // petite attente aléatoire
    const { data, etag } = await read(key);
    const out = fn(data);
    if (out && out.error) return out;
    const body = JSON.stringify(data);
    if (body.length > MAX_FILE) return { error: 'Trop de commentaires enregistrés', status: 413 };
    try {
      await putText(key, body, etag ? { ifMatch: etag } : { ifNoneMatch: '*' });
      return { data, ...out };
    } catch (e) {
      if (e.status !== 412) throw e; // modifié ailleurs entre-temps : on relit et on recommence
    }
  }
  return { error: 'Conflit répété, réessaie dans un instant', status: 409 };
}

export default handler(async (req, res, role, { px }) => {
  const key = px + FILE;
  if (req.method === 'GET') {
    const { data } = await read(key);
    return send(res, 200, { data });
  }
  const body = await readJson(req);
  const b = String(body.b || '');
  if (!BASE_RE.test(b)) return send(res, 400, { error: 'Photo inconnue' });

  if (req.method === 'POST') {
    const t = clean(body.text, MAX_TEXT);
    if (!t) return send(res, 400, { error: 'Commentaire vide' });
    const c = { id: crypto.randomBytes(6).toString('base64url'), t, at: new Date().toISOString() };
    const by = clean(body.by, 40);
    if (by) c.by = by;
    if (role !== 'admin') c.guest = 1;
    const r = await mutate(key, (d) => {
      const list = Array.isArray(d[b]) ? d[b] : [];
      if (list.length >= MAX_PER_PHOTO) return { error: 'Trop de commentaires sur cette photo', status: 413 };
      d[b] = [...list, c];
      return {};
    });
    if (r.error) return send(res, r.status, { error: r.error });
    return send(res, 200, { comment: c, list: r.data[b] });
  }

  // DELETE
  if (role !== 'admin') return send(res, 403, { error: 'Seul le propriétaire peut supprimer un commentaire' });
  const id = String(body.id || '');
  const r = await mutate(key, (d) => {
    const list = Array.isArray(d[b]) ? d[b] : [];
    const next = list.filter((c) => c.id !== id);
    if (next.length) d[b] = next; else delete d[b];
    return {};
  });
  if (r.error) return send(res, r.status, { error: r.error });
  send(res, 200, { list: r.data[b] || [] });
}, { methods: ['GET', 'POST', 'DELETE'] });
