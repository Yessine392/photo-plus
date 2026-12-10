import crypto from 'node:crypto';
import { accountForKey, isActive } from './accounts.js';
import { storage } from './r2.js';
import { storageConfig } from './byo.js';
import { invalidate } from './listcache.js';
import { recordError } from './monitor.js';
import { siteUrl } from './site.js';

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
 * Contexte d'accès :
 *  - propriétaire du site (ADMIN_KEY / VIEW_KEY) : préfixe vide, comme avant ;
 *  - abonné : son propre espace u/<uid>/, lecture seule si l'abonnement n'est plus actif.
 */
export async function authOf(req) {
  const role = roleOf(req);
  if (role) return { role, px: '', owner: true };
  const key = bearer(req);
  if (key.length < 24) return null;
  const acct = await accountForKey(key);
  if (!acct) return null;
  const active = isActive(acct);
  // ami avec son propre stockage Backblaze : ses photos sont dans son bucket
  const own = acct.storage ? storageConfig(acct.storage) : null;
  return { role: active ? 'admin' : 'view', px: `u/${acct.uid}/`, acct, locked: !active, own };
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
      const ctx = await authOf(req);
      if (!ctx) {
        await new Promise((ok) => setTimeout(ok, 500)); // freine les essais de clés
        return send(res, 401, { error: 'Lien secret invalide' });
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
      // suivi des erreurs (lib/monitor.js) : notée, et le propriétaire est prévenu d'une erreur nouvelle
      await recordError({ side: 'serveur', message: e.message || String(e), stack: e.stack, where: `${req.method} ${new URL(req.url, 'http://x').pathname}`, px: ctxPx(req) }, { site: siteUrl(req) });
      if (!res.headersSent) send(res, 500, { error: String(e.message || e) });
    }
  };
}
const ctxPx = (req) => (roleOf(req) ? '' : 'u/');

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
