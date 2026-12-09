import { send } from '../lib/http.js';
import { verifyWebhook } from '../lib/stripe.js';
import { updateAccount, accountForUid, FREE_QUOTA, QUOTA } from '../lib/accounts.js';
import { provisionFromSession } from './welcome.js';

// Webhook Stripe : crée le compte dès que le paiement est validé et suit l'état de l'abonnement
// (impayé ou résilié → espace en lecture seule ; les photos restent téléchargeables).
async function rawBody(req) {
  // On lit le flux AVANT de toucher à req.body (que Vercel analyserait en JSON, ce qui casserait la signature).
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (chunks.length) return Buffer.concat(chunks).toString('utf8');
  const b = req.body;
  if (typeof b === 'string') return b;
  if (Buffer.isBuffer(b)) return b.toString('utf8');
  return '';
}

export default async function webhook(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Méthode non autorisée' });
  try {
    const raw = await rawBody(req);
    if (!verifyWebhook(raw, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET)) {
      return send(res, 400, { error: 'Signature invalide' });
    }
    const ev = JSON.parse(raw);
    const o = ev.data && ev.data.object;
    switch (ev.type) {
      case 'checkout.session.completed':
        if (o.mode === 'subscription') await provisionFromSession(o);
        break;
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const uid = o.metadata && o.metadata.uid;
        const status = ev.type.endsWith('deleted') ? 'canceled' : o.status;
        const cur = uid ? await accountForUid(uid) : null;
        if (cur && cur.a.free && status === 'incomplete') break; // paiement en cours : on ne touche à rien
        if (cur && cur.a.free && !['active', 'trialing'].includes(status)) {
          // Ancien ami gratuit : à la fin de l'abonnement il retrouve son espace gratuit (rien n'est bloqué ni supprimé).
          // Ses photos restées sur le bucket du site au-delà de son espace gratuit seront effacées 30 jours après (lib/retention.js).
          await updateAccount(uid, { status: 'active', plan: 'free', quota: cur.a.freeQuota || FREE_QUOTA, subStatus: status, subscription: o.id, cancelAt: null,
            endedAt: status === 'canceled' ? cur.a.endedAt || new Date().toISOString() : cur.a.endedAt || null, reminded: null });
        } else if (uid) {
          await updateAccount(uid, {
            ...(cur && cur.a.free ? { plan: o.metadata.plan || 'month', quota: QUOTA } : {}),
            status,
            // fin d'abonnement : lecture seule 30 jours, puis effacement (lib/retention.js) ; reprise → on annule
            endedAt: status === 'canceled' ? (cur && cur.a.endedAt) || new Date().toISOString() : ['active', 'trialing'].includes(status) ? null : (cur && cur.a.endedAt) || null,
            ...(['active', 'trialing'].includes(status) ? { reminded: null } : {}),
            subscription: o.id,
            customer: o.customer,
            cancelAt: o.cancel_at ? new Date(o.cancel_at * 1000).toISOString() : null,
            periodEnd: o.current_period_end ? new Date(o.current_period_end * 1000).toISOString() : null,
          });
        }
        break;
      }
      default:
    }
    send(res, 200, { received: true });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}

// Vercel : garder le corps brut pour vérifier la signature.
export const config = { api: { bodyParser: false } };
