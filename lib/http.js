import crypto from 'node:crypto';
import { accountForKey, accountForUid, isActive } from './accounts.js';
import { storage } from './r2.js';
import { storageConfig } from './byo.js';
import { invalidate } from './listcache.js';
import { sessionFor, linkAllowed } from './auth.js';
import { memLimited, ipTag, hit, blocked, tooMany } from './ratelimit.js';

const same = (a, b) => {
  if (!a || !b) return false;
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

const bearer = (req) => {
  const h = req.headers['authorization'] || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
};

/** Rôle associé à la clé secrète envoyée : 'admin' (tout), 'view' (consultation) ou null. */
export function roleOf(req) {
  const key = bearer(req);
  if (same(key, process.env.ADMIN_KEY)) return 'admin';
  if (process.env.VIEW_KEY && same(key, process.env.VIEW_KEY)) return 'view';
  return null;
}

/**
 * Contexte d'accès. Deux façons de prouver qui l'on est :
 *  - un jeton de session « ps_… » (obtenu par passkey, code de secours ou en ouvrant son lien secret) ;
 *  - l'ancien lien secret lui-même (ADMIN_KEY, VIEW_KEY, clé d'abonné), tant qu'il n'a pas été désactivé.
 * Contexte : { role, px, owner?, acct?, locked?, own?, subject, session?, manage }
 *  - subject : 'owner' | 'view' | <uid>   - manage : peut gérer ses appareils, passkeys, codes de secours
 * Renvoie null (inconnu) ou { denied: message } (lien secret désactivé).
 */
export async function authOf(req) {
  const tok = bearer(req);
  if (tok.startsWith('ps_')) {
    const s = await sessionFor(tok, req);
    if (!s) return null;
    if (s.subject === 'owner' || s.subject === 'view') {
      return { role: s.subject === 'owner' ? s.role : 'view', px: '', owner: true, subject: s.subject, session: s, manage: s.subject === 'owner' && s.role === 'admin' };
    }
    const a = await acctCached(s.subject);
    if (!a) return null;
    return acctCtx(a, { subject: s.subject, session: s, manage: s.role === 'admin', role: s.role });
  }
  const role = roleOf(req);
  if (role) {
    const subject = role === 'admin' ? 'owner' : 'view';
    if (!(await linkAllowed(subject))) return { denied: LINK_OFF };
    return { role, px: '', owner: true, subject, manage: role === 'admin' };
  }
  if (tok.length < 24) return null;
  const acct = await accountForKey(tok);
  if (!acct) return null;
  if (!(await linkAllowed(acct.uid))) return { denied: LINK_OFF };
  return acctCtx(acct, { subject: acct.uid, manage: true, role: 'admin' });
}
const uidCache = new Map();
async function acctCached(uid) {
  const c = uidCache.get(uid);
  if (c && c.t > Date.now() - 15000) return c.a;
  const r = await accountForUid(uid);
  const a = r ? r.a : null;
  uidCache.set(uid, { a, t: Date.now() });
  if (uidCache.size > 1000) uidCache.clear();
  return a;
}
const LINK_OFF = 'La connexion par lien secret est désactivée pour cet espace : connecte-toi avec ta passkey (Face ID, Touch ID…) ou un code de secours.';

function acctCtx(acct, { subject, session, manage, role: want }) {
  const active = isActive(acct);
  // ami avec son propre stockage Backblaze : ses photos sont dans son bucket
  const own = acct.storage ? storageConfig(acct.storage) : null;
  return { role: active && want === 'admin' ? 'admin' : 'view', px: `u/${acct.uid}/`, acct, locked: !active, own, subject, session, manage };
}

export function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export async function readJson(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const txt = Buffer.concat(chunks).toString('utf8');
  return txt ? JSON.parse(txt) : {};
}

/** Enveloppe commune : contrôle d'accès + gestion d'erreurs. */
export function handler(fn, { need = 'view', methods = ['GET'] } = {}) {
  return async (req, res) => {
    try {
      if (!methods.includes(req.method)) return send(res, 405, { error: 'Méthode non autorisée' });
      if (!process.env.ADMIN_KEY) return send(res, 500, { error: 'ADMIN_KEY non configurée sur le serveur' });
      // rafales : au plus 600 appels par minute et par connexion sur une même instance
      if (memLimited('api:' + ipTag(req), 600, 60000)) return tooMany(res, send);
      const ctx = await authOf(req);
      if (!ctx || ctx.denied) {
        // mauvais jetons en série depuis la même connexion : bloqués une heure
        if (await blocked('authfail', req)) return tooMany(res, send);
        await hit('authfail', req);
        await new Promise((ok) => setTimeout(ok, 500)); // freine les essais de clés
        return send(res, 401, { error: ctx ? ctx.denied : 'Lien secret invalide ou session expirée', linkOff: !!ctx });
      }
      if (need === 'admin' && ctx.role !== 'admin') {
        return send(res, 403, { error: ctx.locked ? 'Abonnement inactif : ton espace est en lecture seule.' : 'Accès en lecture seule' });
      }
      // une écriture peut changer la liste des fichiers : le cache de liste de l'espace est effacé
      const run = async () => {
        if (req.method !== 'GET' && ctx.role === 'admin') await invalidate(ctx.px);
        return fn(req, res, ctx.role, ctx);
      };
      if (ctx.own) await storage.run(ctx.own, run);
      else await run();
    } catch (e) {
      console.error(e);
      send(res, 500, { error: String(e.message || e) });
    }
  };
}

// --- Conventions de nommage dans le bucket -------------------------------------------
//  o/<base>/<nom>   original, octet pour octet
//  t/<base>.jpg     vignette (~480 px)
//  p/<base>.jpg     aperçu (~2048 px), lisible partout
//  m/<base>.json    métadonnées (EXIF, lieu, source…)
//  <base> = AAAAMMJJ-HHMMSS_<id 16 car.>  (date de prise de vue, heure locale)
export const BASE_RE = /^\d{8}-\d{6}_[a-z0-9]{16}$/;
export const NO_DATE = '00000000-000000';

export function safeName(name) {
  const n = String(name || 'fichier')
    .normalize('NFC')
    .replace(/[\\/\u0000-\u001f]/g, '_')
    .replace(/[^\p{L}\p{N}._ ()+,-]/gu, '_')
    .trim()
    .slice(-120);
  return n && n !== '.' && n !== '..' ? n : 'fichier';
}

export function newId() {
  return crypto.randomBytes(10).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(16, '0').slice(0, 16);
}

/** Convertit une date (ISO, « 2024-03-16 18:22:07 », « 20240316-182207 »…) en AAAAMMJJ-HHMMSS (heure locale de prise de vue). */
export function stamp(date) {
  const m = /(\d{4})\D?(\d{2})\D?(\d{2})(?:\D{1,3}(\d{2})\D?(\d{2})(?:\D?(\d{2}))?)?/.exec(String(date || ''));
  if (!m || +m[1] < 1900) return NO_DATE;
  return `${m[1]}${m[2]}${m[3]}-${m[4] || '00'}${m[5] || '00'}${m[6] || '00'}`;
}

/** Identifiant stable : renvoyer deux fois la même photo ne crée pas de doublon. */
export function stableId(...parts) {
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}
