// Comptes des abonnés, stockés dans le bucket (pas de base de données) :
//   acct/<sha256(clé)>.json   { uid, email, status, plan, quota, customer, subscription, created }
//   uid/<uid>.json            { h }  → retrouve le compte depuis Stripe (métadonnée uid)
// La clé secrète elle-même n'est jamais stockée : elle est dérivée de la session de paiement.
import crypto from 'node:crypto';
import { main, listAll as listHere } from './r2.js';

const { getText, getWithEtag, putText, listAll } = main; // les comptes sont toujours dans le bucket du site

export const QUOTA = Number(process.env.SUB_QUOTA_BYTES || 100e9); // 100 Go
// Espaces gratuits des amis : rien n'est offert sur le bucket du site (0 octet), l'ami branche son propre
// stockage gratuit (Backblaze B2, 10 Go) ou passe à l'abonnement. FREE_QUOTA_BYTES permet d'offrir un peu de place.
export const FREE_QUOTA = Number(process.env.FREE_QUOTA_BYTES || 0);
export const FREE_POOL = 10e9; // 10 Go gratuits chez Cloudflare (alerte du propriétaire)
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
/** Compte gratuit (ami invité), qu'il soit en cours ou revenu au gratuit après un abonnement. */
export const isFree = (a) => !!a && a.plan === 'free';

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

/**
 * Crée le compte (idempotent). Retourne la clé d'accès, ou null si l'abonné a depuis remplacé
 * son lien secret (l'ancienne page de bienvenue ne doit plus redonner accès).
 */
export async function provision({ sessionId, uid, email, customer, subscription, plan }) {
  if (!UID_RE.test(uid || '')) throw new Error('uid invalide');
  const key = keyForSession(sessionId);
  const h = sha(key);
  const map = await getText(`uid/${uid}.json`);
  if (map) {
    let cur = null;
    try { cur = JSON.parse(map).h; } catch { /* ignoré */ }
    return cur === h ? key : null;
  }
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
  const purgeOn = a.endedAt && !a.storage && !a.purgedAt && !(isActive(a) && a.plan !== 'free') ? new Date(Date.parse(a.endedAt) + 30 * 86400000).toISOString() : null;
  return { email: a.email, name: a.name || null, status: a.status, plan: a.plan, free: !!a.free, quota: a.quota ?? QUOTA, created: a.created, cancelAt: a.cancelAt || null, purgeOn,
    capFree: a.capFree !== false,
    storage: a.storage ? { provider: 'Backblaze B2', bucket: a.storage.bucket, region: a.storage.region, connected: a.storage.connected } : null };
}

/** Espace utilisé par un abonné ou un ami : tout ce qui est rangé sous son préfixe (originaux, aperçus, vidéos…). */
export async function usedBytes(px) {
  // dans le stockage de la requête (celui de l'ami s'il a branché le sien)
  return (await listHere(px)).reduce((s, o) => s + o.size, 0);
}

let totalCache = null;
/** Taille de tout le bucket (propriétaire + amis + abonnés), gardée 60 s en mémoire. */
export async function totalBytes({ fresh = false } = {}) {
  if (!fresh && totalCache && totalCache.t > Date.now() - 60000) return totalCache.v;
  const v = (await listAll('')).reduce((s, o) => s + o.size, 0);
  totalCache = { v, t: Date.now() };
  return v;
}

/**
 * Peut-on ajouter `adding` octets à ce compte ? Retourne null si oui, sinon { status, error, … }.
 * Ami avec son propre stockage : c'est Backblaze qui fixe la limite (10 Go gratuits).
 */
export const B2_FREE = 10e9; // 10 Go gratuits chez Backblaze
export async function checkRoom(acct, px, adding) {
  if (acct.storage) {
    // Par défaut on ne dépasse pas les 10 Go gratuits de Backblaze (au-delà, c'est l'ami qui paierait).
    // Place prise : dernière mesure (faite à l'ouverture de la photothèque), pour ne pas relister le bucket à chaque envoi.
    if (acct.capFree === false) return null;
    const used = acct.b2used || 0;
    if (used + adding > B2_FREE) {
      return { error: 'Ton stockage gratuit Backblaze (10 Go) est plein. Fais de la place, ou autorise le dépassement (payant chez Backblaze) dans Mon espace.', used, quota: B2_FREE, b2: true };
    }
    return null;
  }
  const GB = (n) => `${(n / 1e9).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Go`;
  const quota = acct.quota ?? QUOTA;
  const used = quota > 0 ? await usedBytes(px) : 0;
  if (used + adding > quota) {
    return isFree(acct)
      ? { error: quota > 0 ? `Tes ${GB(quota)} offerts sont pleins. Branche ton stockage gratuit Backblaze (10 Go) ou passe à 100 Go.` : 'Pour envoyer des photos, branche ton stockage gratuit Backblaze (10 Go), ou passe à 100 Go.', used, quota, connect: true }
      : { error: `Espace plein : ${GB(used)} utilisés sur ${GB(quota)}.`, used, quota };
  }
  return null;
}

/** Crée l'espace gratuit d'un ami. La clé n'est montrée qu'une fois (on peut en générer une nouvelle ensuite). */
export async function createFriend({ name, quota, uid = newUid(), storage = null, self = false }) {
  const key = 'pp_' + crypto.randomBytes(30).toString('base64url');
  const h = sha(key);
  const a = { uid, name: name || null, email: null, status: 'active', plan: 'free', free: true, quota, freeQuota: quota, created: new Date().toISOString(),
    ...(storage ? { storage } : {}), ...(self ? { self: true } : {}) };
  await putText(`acct/${h}.json`, JSON.stringify(a), { ifNoneMatch: '*' });
  await putText(`uid/${uid}.json`, JSON.stringify({ h }), { ifNoneMatch: '*' });
  return { key, uid };
}

/** Tous les comptes (amis et abonnés), pour la page d'administration. */
export async function listAccounts() {
  const maps = await listAll('uid/');
  const out = await Promise.all(maps.map(async (o) => {
    const uid = o.key.slice(4, -5);
    try { const r = await accountForUid(uid); return r && r.a; } catch { return null; }
  }));
  return out.filter(Boolean);
}

/** Remplace le lien secret d'un abonné : l'ancien cesse immédiatement de fonctionner partout. */
export async function rotateKey(acct) {
  const key = 'pp_' + crypto.randomBytes(30).toString('base64url');
  const h = sha(key);
  const { h: oldH, ...data } = acct;
  data.rotated = new Date().toISOString();
  await putText(`acct/${h}.json`, JSON.stringify(data), { ifNoneMatch: '*' });
  await putText(`uid/${acct.uid}.json`, JSON.stringify({ h }));
  cache.delete(h);
  await main.del(`acct/${oldH}.json`);
  cache.delete(oldH);
  return key;
}
