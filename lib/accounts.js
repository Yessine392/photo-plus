// Comptes des abonnés, stockés dans le bucket (pas de base de données) :
//   acct/<sha256(clé)>.json   { uid, email, status, plan, quota, customer, subscription, created }
//   uid/<uid>.json            { h }  → retrouve le compte depuis Stripe (métadonnée uid)
// La clé secrète elle-même n'est jamais stockée : elle est dérivée de la session de paiement.
import crypto from 'node:crypto';
import { getText, getWithEtag, putText, listAll } from './r2.js';

export const QUOTA = Number(process.env.SUB_QUOTA_BYTES || 100e9); // 100 Go
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function secret() {
  const s = process.env.ACCOUNT_SECRET || process.env.ADMIN_KEY;
  if (!s) throw new Error('ACCOUNT_SECRET non configurée');
  return s;
}

/** Clé d'accès de l'abonné, toujours la même pour une session de paiement donnée. */
export function keyForSession(sessionId) {
  return 'pp_' + crypto.createHmac('sha256', secret()).update('session:' + sessionId).digest('base64url').slice(0, 40);
}
export const newUid = () => crypto.randomBytes(8).toString('hex');
export const UID_RE = /^[a-f0-9]{16}$/;

export function isActive(a) {
  return a && ['active', 'trialing'].includes(a.status);
}

const cache = new Map(); // évite de relire le compte à chaque requête d'une même instance
export async function accountForKey(key) {
  const h = sha(key);
  const c = cache.get(h);
  if (c && c.t > Date.now() - 30000) return c.a;
  const txt = await getText(`acct/${h}.json`);
  let a = null;
  try { a = txt ? JSON.parse(txt) : null; } catch { a = null; }
  if (a) a.h = h;
  cache.set(h, { a, t: Date.now() });
  return a;
}

export async function accountForUid(uid) {
  if (!UID_RE.test(uid || '')) return null;
  const txt = await getText(`uid/${uid}.json`);
  if (!txt) return null;
  const { h } = JSON.parse(txt);
  const r = await getWithEtag(`acct/${h}.json`);
  if (!r) return null;
  return { a: { ...JSON.parse(r.text), h }, etag: r.etag };
}

/** Crée le compte (idempotent). Retourne la clé d'accès. */
export async function provision({ sessionId, uid, email, customer, subscription, plan }) {
  if (!UID_RE.test(uid || '')) throw new Error('uid invalide');
  const key = keyForSession(sessionId);
  const h = sha(key);
  const existing = await getText(`acct/${h}.json`);
  if (!existing) {
    const a = { uid, email: email || null, status: 'active', plan: plan || null, quota: QUOTA, customer: customer || null, subscription: subscription || null, created: new Date().toISOString() };
    try { await putText(`acct/${h}.json`, JSON.stringify(a), { ifNoneMatch: '*' }); } catch (e) { if (e.status !== 412) throw e; }
    try { await putText(`uid/${uid}.json`, JSON.stringify({ h }), { ifNoneMatch: '*' }); } catch (e) { if (e.status !== 412) throw e; }
  }
  cache.delete(h);
  return key;
}

/** Met à jour le compte d'un abonné (statut d'abonnement venant de Stripe). */
export async function updateAccount(uid, patch) {
  for (let i = 0; i < 3; i++) {
    const r = await accountForUid(uid);
    if (!r) return false;
    const { h, ...a } = r.a;
    Object.assign(a, patch, { updated: new Date().toISOString() });
    try {
      await putText(`acct/${h}.json`, JSON.stringify(a), { ifMatch: r.etag });
      cache.delete(h);
      return true;
    } catch (e) { if (e.status !== 412) throw e; }
  }
  throw new Error('Conflit répété sur le compte');
}

export function publicAccount(a) {
  return { email: a.email, status: a.status, plan: a.plan, quota: a.quota || QUOTA, created: a.created, cancelAt: a.cancelAt || null };
}

/** Espace utilisé par un abonné (originaux + vignettes + aperçus). */
export async function usedBytes(px) {
  const lists = await Promise.all(['o/', 't/', 'p/'].map((p) => listAll(px + p)));
  return lists.flat().reduce((s, o) => s + o.size, 0);
}
