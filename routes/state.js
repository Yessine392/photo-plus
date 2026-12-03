import { handler, send, readJson } from '../lib/http.js';
import { getWithEtag, putText } from '../lib/r2.js';

// Petits fichiers d'état partagés entre appareils :
//  library : favoris et albums      places : noms des lieux (géocodage inverse mis en cache)
const NAMES = { library: 'state/library.json', places: 'state/places.json' };
const MAX = 2 * 1024 * 1024;

export default handler(async (req, res, role, { px }) => {
  const name = new URL(req.url, 'http://x').searchParams.get('name');
  const key = NAMES[name] && px + NAMES[name];
  if (!key) return send(res, 400, { error: 'État inconnu' });
  if (req.method === 'GET') {
    const r = await getWithEtag(key);
    let data = null;
    try { data = r ? JSON.parse(r.text) : null; } catch { data = null; }
    return send(res, 200, { data, etag: r ? r.etag : null });
  }
  if (role !== 'admin') return send(res, 403, { error: 'Accès en lecture seule' });
  const { data, etag } = await readJson(req);
  const body = JSON.stringify(data ?? {});
  if (body.length > MAX) return send(res, 413, { error: 'État trop volumineux' });
  try {
    const newEtag = await putText(key, body, etag ? { ifMatch: etag } : { ifNoneMatch: '*' });
    send(res, 200, { etag: newEtag });
  } catch (e) {
    if (e.status === 412) return send(res, 409, { error: e.message });
    throw e;
  }
}, { methods: ['GET', 'PUT'] });
