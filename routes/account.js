import { handler, send, readJson } from '../lib/http.js';
import { stripe } from '../lib/stripe.js';
import { publicAccount, usedBytes, rotateKey } from '../lib/accounts.js';
import { siteUrl } from '../lib/site.js';
import { resetSubject } from '../lib/auth.js';

// GET : infos de l'abonnement (abonnés uniquement).  POST { action: 'portal' } : lien vers l'espace client Stripe
// (changer de carte, télécharger les factures, résilier).
export default handler(async (req, res, role, ctx) => {
  if (!ctx.acct) return send(res, 404, { error: 'Pas d’abonnement sur ce lien' });
  if (req.method === 'GET') {
    return send(res, 200, { ...publicAccount(ctx.acct), used: await usedBytes(ctx.px), locked: !!ctx.locked });
  }
  const { action } = await readJson(req);
  if (action === 'rotate') {
    if (!ctx.manage) return send(res, 403, { error: 'Réservé au titulaire de l’espace' });
    const key = await rotateKey(ctx.acct);
    // le lien a peut-être fuité : autres appareils déconnectés, passkeys et codes de secours à refaire
    const revoked = await resetSubject(ctx.acct.uid, ctx.session ? ctx.session.id : null);
    return send(res, 200, { key, link: `${siteUrl(req)}/#k=${key}`, revoked });
  }
  if (action !== 'portal') return send(res, 400, { error: 'Action inconnue' });
  if (!ctx.acct.customer) return send(res, 400, { error: 'Client Stripe introuvable' });
  const s = await stripe('POST', 'billing_portal/sessions', { customer: ctx.acct.customer, return_url: `${siteUrl(req)}/`, locale: 'fr' });
  send(res, 200, { url: s.url });
}, { methods: ['GET', 'POST'] });
