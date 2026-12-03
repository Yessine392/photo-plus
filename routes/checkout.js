import { send, readJson } from '../lib/http.js';
import { stripe, stripeReady, testMode } from '../lib/stripe.js';
import { newUid } from '../lib/accounts.js';
import { siteUrl } from '../lib/site.js';

// GET  → formules disponibles.   POST { plan: 'month' | 'year', accept: true } → { url } (page de paiement Stripe)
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
    const body = await readJson(req);
    const plan = body.plan === 'year' ? 'year' : 'month';
    if (!plans[plan]) return send(res, 400, { error: 'Formule indisponible' });
    if (body.accept !== true) return send(res, 400, { error: 'Merci d’accepter les conditions générales.' });
    const site = siteUrl(req);
    const uid = newUid();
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
      metadata: { uid, plan, cgv_acceptees: accepted },
      subscription_data: { metadata: { uid, plan } },
    });
    send(res, 200, { url: session.url });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}
