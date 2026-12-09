import { handler, send, readJson } from '../lib/http.js';
import { updateAccount, isFree, usedBytes } from '../lib/accounts.js';
import { connectB2, publicStorage } from '../lib/byo.js';
import { listAll } from '../lib/r2.js';
import { siteUrl } from '../lib/site.js';

// « Mon propre stockage gratuit » (amis uniquement).
//  GET                                      → { storage, used }   (used = place prise dans SON bucket)
//  POST { action: 'connect', keyId, key }   → vérifie la clé Backblaze, prépare le bucket, l'enregistre (chiffrée)
// On ne branche un stockage que sur un espace encore vide : les photos ne sont jamais déplacées en douce.
export default handler(async (req, res, role, ctx) => {
  const a = ctx.acct;
  if (!a) return send(res, 403, { error: 'Réservé aux espaces des amis' });
  if (req.method === 'GET') {
    const used = a.storage ? await usedBytes(ctx.px) : 0;
    if (a.storage) await updateAccount(a.uid, { b2used: used, b2usedAt: new Date().toISOString() }).catch(() => {});
    return send(res, 200, { storage: publicStorage(a.storage), used, capFree: a.capFree !== false });
  }
  const body = await readJson(req);
  if (body.action === 'cap') {
    // « Ne jamais dépasser les 10 Go gratuits » (oui par défaut)
    await updateAccount(a.uid, { capFree: body.on !== false });
    return send(res, 200, { capFree: body.on !== false });
  }
  if (!isFree(a)) return send(res, 400, { error: 'Ton abonnement inclut déjà 100 Go.' });
  if (body.action !== 'connect') return send(res, 400, { error: 'Action inconnue' });
  if (!a.storage && (await listAll(`${ctx.px}o/`)).length) {
    return send(res, 409, { error: 'Ton espace contient déjà des photos : demande à la personne qui t’a invité de les déplacer d’abord.' });
  }
  try {
    const st = await connectB2({ keyId: body.keyId, key: body.key, origin: siteUrl(req), uid: a.uid, prev: a.storage });
    await updateAccount(a.uid, { storage: st });
    send(res, 200, { storage: publicStorage(st) });
  } catch (e) {
    if (e.status === 400) return send(res, 400, { error: e.message });
    console.error(e);
    send(res, 502, { error: `Backblaze : ${e.message}` });
  }
}, { need: 'admin', methods: ['GET', 'POST'] });
