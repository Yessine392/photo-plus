import { handler, send, readJson } from '../lib/http.js';
import { getWithEtag, putText } from '../lib/r2.js';
import { libraryForViewer } from '../lib/trash.js';

// Petits fichiers d'état partagés entre appareils :
//  library : favoris, albums, photos masquées, dates et lieux corrigés
//  places  : noms des lieux (géocodage inverse mis en cache)
//  ai      : analyse faite sur l'appareil (mots-clés de la recherche par contenu, netteté, empreintes visuelles)
//  people  : personnes reconnues (visages regroupés sur l'appareil, prénoms donnés)
const NAMES = { library: 'state/library.json', places: 'state/places.json', ai: 'state/ai.json', people: 'state/people.json' };
const MB = 1024 * 1024;
const MAXES = { ai: 12 * MB, people: 8 * MB };

export default handler(async (req, res, role, { px }) => {
  // « s » : sur Vercel, le paramètre « name » de l'adresse est écrasé par celui de la route api/[name].js
  const sp = new URL(req.url, 'http://x').searchParams;
  const name = [sp.get('s'), ...sp.getAll('name')].find((v) => v && Object.hasOwn(NAMES, v));
  const key = NAMES[name] && px + NAMES[name];
  if (!key) return send(res, 400, { error: 'État inconnu' });
  if (req.method === 'GET') {
    const r = await getWithEtag(key);
    let data = null;
    try { data = r ? JSON.parse(r.text) : null; } catch { data = null; }
    // lien consultation : l'album « Masqués » n'existe pas pour lui
    if (role !== 'admin' && name === 'library') data = libraryForViewer(data);
    return send(res, 200, { data, etag: r ? r.etag : null });
  }
  if (role !== 'admin') return send(res, 403, { error: 'Accès en lecture seule' });
  const { data, etag } = await readJson(req);
  const body = JSON.stringify(data ?? {});
  if (body.length > (MAXES[name] || 2 * MB)) return send(res, 413, { error: 'État trop volumineux' });
  try {
    const newEtag = await putText(key, body, etag ? { ifMatch: etag } : { ifNoneMatch: '*' });
    send(res, 200, { etag: newEtag });
  } catch (e) {
    if (e.status === 412) return send(res, 409, { error: e.message });
    throw e;
  }
}, { methods: ['GET', 'PUT'] });
