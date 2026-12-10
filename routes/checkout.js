import { send, readJson, authOf } from '../lib/http.js';
import { stripe, stripeReady, testMode } from '../lib/stripe.js';
import { newUid, isFree } from '../lib/accounts.js';
import { siteUrl } from '../lib/site.js';
import { take, tooMany } from '../lib/ratelimit.js';

// GET  → formules disponibles.   POST { plan: 'month' | 'year', accept: true } → { url } (page de paiement Stripe)
// Un ami qui a un espace gratuit envoie son lien secret (Authorization) : on agrandit SON espace (mêmes photos, même lien).
const PLANS = () => ({
  month: process.env.STRIPE_PRICE_MONTH,
  year: process.env.STRIPE_PRICE_YEAR,
});

export default async function checkout(req, res) {
  try {
    const plans = PLANS();
    if (req.method === 'GET') {
      return send(res, 200, { enabled: stripeReady(), test: testMode(), plans: Object.keys(plans).filter((k) => plans[k]) });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'Méthode non autorisée' });
    if (!stripeReady()) return send(res, 503, { error: 'Les abonnements ouvrent bientôt.' });
    if (!(await take('checkout', req))) return tooMany(res, send);
    const body = await readJson(req);
    const plan = body.plan === 'year' ? 'year' : 'month';
    if (!plans[plan]) return send(res, 400, { error: 'Formule indisponible' });
    if (body.accept !== true) return send(res, 400, { error: 'Merci d’accepter les conditions générales.' });
    const site = siteUrl(req);
    const me = req.headers.authorization ? await authOf(req) : null;
    if (me && me.denied) return send(res, 401, { error: me.denied });
    if (me && !me.acct) return send(res, 400, { error: 'Le propriétaire du site n’a pas besoin d’abonnement.' });
    if (me && !isFree(me.acct)) return send(res, 400, { error: 'Tu as déjà un abonnement.' });
    if (me && me.acct.storage) return send(res, 400, { error: 'Tes photos sont dans ton propre stockage Backblaze : pour plus de place, augmente-le directement chez Backblaze.' });
    const upgrade = !!me;
    const uid = upgrade ? me.acct.uid : newUid();
    const accepted = new Date().toISOString();
    const session = await stripe('POST', 'checkout/sessions', {
      mode: 'subscription',
      line_items: { 0: { price: plans[plan], quantity: 1 } },
      success_url: `${site}/bienvenue.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${site}/offre.html?annule=1`,
      locale: 'fr',
      allow_promotion_codes: 'true',
      billing_address_collection: 'auto',
      client_reference_id: uid,
      metadata: { uid, plan, cgv_acceptees: accepted, ...(upgrade ? { upgrade: '1' } : {}) },
      subscription_data: { metadata: { uid, plan, ...(upgrade ? { upgrade: '1' } : {}) } },
    });
    send(res, 200, { url: session.url });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}
