import { send } from '../lib/http.js';
import { stripe } from '../lib/stripe.js';
import { provision, updateAccount, QUOTA } from '../lib/accounts.js';
import { siteUrl } from '../lib/site.js';

/** Après le paiement : crée l'espace de l'abonné et renvoie son lien secret (toujours le même pour cette session). */
export async function provisionFromSession(s) {
  const uid = (s.metadata && s.metadata.uid) || s.client_reference_id;
  if (s.metadata && s.metadata.upgrade === '1') {
    // Un ami passe de son espace gratuit à l'abonnement : on agrandit son espace, son lien ne change pas.
    const ok = await updateAccount(uid, {
      status: 'active', plan: s.metadata.plan || 'month', quota: QUOTA,
      email: (s.customer_details && s.customer_details.email) || s.customer_email || null,
      customer: typeof s.customer === 'string' ? s.customer : s.customer && s.customer.id,
      subscription: typeof s.subscription === 'string' ? s.subscription : s.subscription && s.subscription.id,
    });
    if (!ok) throw new Error('Espace gratuit introuvable');
    return { upgraded: true };
  }
  return provision({
    sessionId: s.id,
    uid,
    email: (s.customer_details && s.customer_details.email) || s.customer_email || null,
    customer: typeof s.customer === 'string' ? s.customer : s.customer && s.customer.id,
    subscription: typeof s.subscription === 'string' ? s.subscription : s.subscription && s.subscription.id,
    plan: s.metadata && s.metadata.plan,
  });
}

export default async function welcome(req, res) {
  try {
    const id = new URL(req.url, 'http://x').searchParams.get('session_id') || '';
    if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(id)) return send(res, 400, { error: 'Session de paiement invalide' });
    const s = await stripe('GET', `checkout/sessions/${id}`);
    if (s.status !== 'complete') return send(res, 402, { error: 'Le paiement n’est pas (encore) finalisé.' });
    const key = await provisionFromSession(s);
    if (key && key.upgraded) return send(res, 200, { upgraded: true, email: (s.customer_details && s.customer_details.email) || null });
    if (!key) return send(res, 410, { error: 'Ce lien secret a été remplacé depuis. Utilise ton nouveau lien.' });
    const link = `${siteUrl(req)}/#k=${key}`;
    send(res, 200, { key, link, email: (s.customer_details && s.customer_details.email) || null });
  } catch (e) {
    console.error(e);
    send(res, e.status === 404 ? 404 : 500, { error: String(e.message || e) });
  }
}
