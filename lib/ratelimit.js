// Limitation de débit, sans base de données :
//  - en mémoire (par instance Vercel) : freine les rafales sur toute l'API, gratuit et instantané ;
//  - persistante dans le bucket (rl/<portée>/<fenêtre>/<ip>) : pour ce qui doit tenir entre les instances
//    (mauvais liens secrets, codes de secours, inscriptions, paiements). Écrit seulement quand il le faut,
//    donc presque rien n'est consommé en usage normal. Les vieux compteurs sont effacés par /api/daily.
import crypto from 'node:crypto';
import { main } from './r2.js';

export function clientIp(req) {
  const h = req.headers || {};
  const ip = String(h['x-real-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || '').trim();
  return ip || 'inconnue';
}
const secret = () => process.env.ACCOUNT_SECRET || process.env.ADMIN_KEY || 'dev';
/** L'adresse IP n'est jamais stockée telle quelle. */
export const ipTag = (req) => crypto.createHmac('sha256', secret()).update('ip:' + clientIp(req)).digest('hex').slice(0, 20);

// --- en mémoire --------------------------------------------------------------------------
const mem = new Map();
/** true si la requête dépasse `max` appels par `windowMs` pour cette clé (dans cette instance). */
export function memLimited(key, max, windowMs) {
  const now = Date.now();
  let e = mem.get(key);
  if (!e || e.reset < now) { e = { n: 0, reset: now + windowMs }; mem.set(key, e); }
  e.n++;
  if (mem.size > 5000) for (const [k, v] of mem) if (v.reset < now) mem.delete(k);
  return e.n > max;
}

// --- persistante -------------------------------------------------------------------------
export const LIMITS = {
  authfail: { max: 30, windowMs: 3600e3 },    // mauvais liens / codes / passkeys : 30 par heure et par adresse
  recover: { max: 10, windowMs: 3600e3 },     // essais de code de secours
  signup: { max: 5, windowMs: 3600e3 },       // inscriptions libres
  checkout: { max: 20, windowMs: 3600e3 },    // pages de paiement Stripe
  sharepw: { max: 60, windowMs: 3600e3 },     // mots de passe de liens de transfert, tous liens confondus
};

const keyOf = (scope, req) => {
  const { windowMs } = LIMITS[scope];
  const win = Math.floor(Date.now() / windowMs);
  return `rl/${scope}/${win}/${ipTag(req)}.json`;
};

/** Nombre d'événements déjà comptés dans la fenêtre courante. */
export async function count(scope, req) {
  try { return (JSON.parse((await main.getText(keyOf(scope, req))) || '{}').n) || 0; } catch { return 0; }
}
/** Compte un événement (best effort). Retourne le nouveau total. */
export async function hit(scope, req) {
  const key = keyOf(scope, req);
  try {
    const r = await main.getWithEtag(key);
    const n = ((r && JSON.parse(r.text).n) || 0) + 1;
    await main.putText(key, JSON.stringify({ n }), r ? { ifMatch: r.etag } : { ifNoneMatch: '*' }).catch(() => {});
    return n;
  } catch { return 0; }
}
/** true si la limite est déjà atteinte (à vérifier AVANT de tenter l'action). */
export async function blocked(scope, req) {
  if (memLimited(`${scope}:${ipTag(req)}`, LIMITS[scope].max, LIMITS[scope].windowMs)) return true;
  return (await count(scope, req)) >= LIMITS[scope].max;
}
/** Vérifie la limite et compte l'événement en une fois (inscriptions, paiements). */
export async function take(scope, req) {
  if (await blocked(scope, req)) return false;
  await hit(scope, req);
  return true;
}

export function tooMany(res, send) {
  res.setHeader('Retry-After', '3600');
  return send(res, 429, { error: 'Trop d’essais depuis cette connexion. Réessaie dans une heure.' });
}

/** Efface les compteurs des fenêtres terminées (appelé par la tâche quotidienne). */
export async function purgeOld() {
  let n = 0;
  for (const scope of Object.keys(LIMITS)) {
    const win = Math.floor(Date.now() / LIMITS[scope].windowMs);
    const objs = await main.listAll(`rl/${scope}/`);
    for (const o of objs) {
      const w = Number(o.key.split('/')[2]);
      if (w < win - 1) { await main.del(o.key).catch(() => {}); n++; }
    }
  }
  return n;
}
