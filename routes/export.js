import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { listAll, makeSigner } from '../lib/r2.js';
import { trashMap, forbiddenFor } from '../lib/trash.js';

// Export complet de la photothèque (copie locale, originaux octet pour octet).
//  GET            → { items: [{ b, n, s, md5 }] }  (md5 = empreinte connue quand l'ETag est un MD5 simple)
//  POST { bs }    → { urls: { b: url } }        (liens de lecture valables 2 h, demandés au fil de l'export)
export default handler(async (req, res, role, { px }) => {
  const [originals, trash, no] = await Promise.all([listAll(`${px}o/`), trashMap(px), forbiddenFor(role, px)]);
  const items = [];
  for (const o of originals) {
    const m = /^o\/([^/]+)\/(.+)$/.exec(o.key.slice(px.length));
    if (!m || !BASE_RE.test(m[1]) || trash.has(m[1]) || (no && no.has(m[1]))) continue; // pas les éléments de la corbeille
    items.push({ b: m[1], n: m[2], s: o.size, md5: /^[a-f0-9]{32}$/.test(o.etag || '') ? o.etag : null, key: o.key });
  }
  if (req.method === 'GET') {
    items.sort((x, y) => (x.b < y.b ? -1 : 1));
    return send(res, 200, { items: items.map(({ key, ...it }) => it) });
  }
  const { bs } = await readJson(req);
  const want = new Set((Array.isArray(bs) ? bs : []).slice(0, 300));
  const signer = makeSigner({ expires: 2 * 3600 });
  const urls = {};
  for (const it of items) if (want.has(it.b)) urls[it.b] = signer.presign('GET', it.key);
  send(res, 200, { urls });
}, { methods: ['GET', 'POST'] });
