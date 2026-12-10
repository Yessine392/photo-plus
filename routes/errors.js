import { handler, send, readJson } from '../lib/http.js';
import { main } from '../lib/r2.js';
import { recordError, readErrors, FILE } from '../lib/monitor.js';
import { siteUrl } from '../lib/site.js';

/**
 * Suivi des erreurs (lib/monitor.js).
 *  GET ?health=1  (sans clé)  → { ok } : le site répond et le stockage aussi. Sert à la surveillance
 *                               (.github/workflows/monitor.yml), qui ouvre un ticket GitHub si le site tombe.
 *  POST (toute clé valide)    { message, where, stack, url } : erreur vue dans un navigateur (public/errors.js)
 *  GET  (propriétaire)        → { list } : erreurs récentes, regroupées
 *  DELETE (propriétaire)      → efface la liste (« c'est réglé »)
 */
const tracked = handler(async (req, res, role, ctx) => {
  if (req.method === 'POST') {
    const b = await readJson(req);
    await recordError({ side: 'navigateur', message: b.message, where: b.where, stack: b.stack, url: b.url, ua: req.headers['user-agent'], px: ctx.px }, { site: siteUrl(req) });
    return send(res, 200, { ok: true });
  }
  if (ctx.acct || role !== 'admin') return send(res, 403, { error: 'Réservé au propriétaire du site' });
  if (req.method === 'DELETE') {
    await main.del(FILE);
    return send(res, 200, { ok: true });
  }
  const { data } = await readErrors();
  send(res, 200, { list: data.list });
}, { methods: ['GET', 'POST', 'DELETE'] });

async function health(req, res) {
  const t0 = Date.now();
  try {
    await main.head('state/daily.json'); // une seule petite requête : null (absent) convient aussi
    send(res, 200, { ok: true, storage: true, ms: Date.now() - t0 });
  } catch (e) {
    console.error(e);
    send(res, 503, { ok: false, storage: false, error: String(e.message || e).slice(0, 200) });
  }
}

export default function errors(req, res) {
  if (req.method === 'GET' && new URL(req.url, 'http://x').searchParams.has('health')) return health(req, res);
  return tracked(req, res);
}
