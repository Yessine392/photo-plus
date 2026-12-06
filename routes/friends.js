import { handler, send, readJson } from '../lib/http.js';
import { listAll } from '../lib/r2.js';
import { FREE_QUOTA, FREE_POOL, FREE_STOP, QUOTA, createFriend, listAccounts, accountForUid, updateAccount, rotateKey, totalBytes, isFree } from '../lib/accounts.js';
import { stripeReady } from '../lib/stripe.js';
import { siteUrl } from '../lib/site.js';

// Espaces gratuits pour les amis (propriétaire du site uniquement).
//  GET                                → réserve gratuite (10 Go) + liste des amis et abonnés avec leur espace utilisé
//  GET ?summary=1                     → seulement la réserve (pour l'alerte au chargement)
//  POST { action: 'create', name, quotaGB }  → { link } (montré une seule fois)
//  POST { action: 'link', uid }       → nouveau lien ; l'ancien cesse de fonctionner
//  POST { action: 'quota', uid, quotaGB }
//  POST { action: 'pause' | 'resume', uid }  → en pause : l'ami peut regarder et télécharger, plus envoyer
const QUOTAS_GB = [0.5, 1, 2, 3, 5];
const cleanName = (s) => String(s || '').normalize('NFC').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);

function pool(total) {
  return { total, free: FREE_POOL, stopAt: FREE_POOL * FREE_STOP, friendQuota: FREE_QUOTA, paidQuota: QUOTA, payments: stripeReady() };
}

export default handler(async (req, res, role, ctx) => {
  if (!ctx.owner) return send(res, 403, { error: 'Réservé au propriétaire du site' });
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET') {
    if (url.searchParams.has('summary')) return send(res, 200, pool(await totalBytes()));
    const [all, accts] = await Promise.all([listAll(''), listAccounts()]);
    const total = all.reduce((s, o) => s + o.size, 0);
    const per = {};
    let owner = 0;
    for (const o of all) {
      const m = /^u\/([a-f0-9]{16})\//.exec(o.key);
      if (m) per[m[1]] = (per[m[1]] || 0) + o.size;
      else if (!/^(acct|uid|share)\//.test(o.key)) owner += o.size;
    }
    const people = accts.map((a) => ({
      uid: a.uid, name: a.name || null, email: a.email || null, plan: a.plan, free: !!a.free, status: a.status,
      quota: a.quota || QUOTA, used: per[a.uid] || 0, created: a.created,
    })).sort((a, b) => (a.created < b.created ? 1 : -1));
    return send(res, 200, { ...pool(total), owner, people });
  }

  const body = await readJson(req);
  const gb = Number(body.quotaGB);
  const quota = QUOTAS_GB.includes(gb) ? gb * 1e9 : FREE_QUOTA;
  if (body.action === 'create') {
    const name = cleanName(body.name);
    if (!name) return send(res, 400, { error: 'Donne un prénom pour t’y retrouver' });
    const { key, uid } = await createFriend({ name, quota });
    return send(res, 200, { uid, link: `${siteUrl(req)}/#k=${key}` });
  }
  const r = await accountForUid(String(body.uid || ''));
  if (!r) return send(res, 404, { error: 'Compte introuvable' });
  const a = r.a;
  if (body.action === 'link') {
    const key = await rotateKey(a);
    return send(res, 200, { link: `${siteUrl(req)}/#k=${key}` });
  }
  if (!isFree(a)) return send(res, 400, { error: 'Ce compte a un abonnement payant : il se gère dans Stripe.' });
  if (body.action === 'quota') {
    await updateAccount(a.uid, { quota, freeQuota: quota });
    return send(res, 200, { ok: true });
  }
  if (body.action === 'pause' || body.action === 'resume') {
    await updateAccount(a.uid, { status: body.action === 'pause' ? 'paused' : 'active' });
    return send(res, 200, { ok: true });
  }
  send(res, 400, { error: 'Action inconnue' });
}, { need: 'admin', methods: ['GET', 'POST'] });
