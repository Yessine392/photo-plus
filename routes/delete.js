import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { trashItem, restoreItem, purgeItem } from '../lib/trash.js';

// POST { b | bs, action?: 'trash' (défaut) | 'restore' | 'purge' }
//  trash   → met dans « Supprimés récemment » (effacé pour de bon au bout de 30 jours)
//  restore → sort de la corbeille
//  purge   → efface définitivement, tout de suite
export default handler(async (req, res, role, { px }) => {
  const body = await readJson(req);
  const bs = [...new Set(Array.isArray(body.bs) ? body.bs : [body.b])].filter((b) => BASE_RE.test(String(b || ''))).slice(0, 500);
  if (!bs.length) return send(res, 400, { error: 'Identifiant invalide' });
  const action = body.action || 'trash';
  const fn = { trash: trashItem, restore: restoreItem, purge: purgeItem }[action];
  if (!fn) return send(res, 400, { error: 'Action inconnue' });
  for (let i = 0; i < bs.length; i += 20) await Promise.all(bs.slice(i, i + 20).map((b) => fn(px, b)));
  send(res, 200, { ok: true, n: bs.length });
}, { need: 'admin', methods: ['POST'] });
