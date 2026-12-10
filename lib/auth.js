// Connexion, sessions et appareils (sans base de données, tout est rangé dans le bucket du site).
//
// Qui se connecte (« sujet ») :
//   owner  propriétaire du site (ADMIN_KEY)      view  lien consultation du propriétaire (VIEW_KEY)
//   <uid>  ami ou abonné (16 caractères hexadécimaux)
//
// Fichiers :
//   sess/<sujet>/<id>.json   une session = un appareil connecté (révocable). Jeton : ps_<sujet>_<secret>,
//                            seul le SHA-256 du secret sert d'identifiant : le jeton lui-même n'est jamais stocké.
//   pk/<sujet>/<id>.json     une passkey (clé publique seulement : Face ID, Touch ID, empreinte…)
//   auth/<sujet>.json        réglages : { link: false } coupe la connexion par lien secret ; codes de secours (hachés)
//   pair/<id>.json           lien « connecter un autre appareil », valable 10 minutes, une seule fois
//
// Les anciens liens secrets (#k=…) restent la porte d'entrée de secours : ouverts, ils sont échangés
// contre une session, et la clé n'est plus gardée sur l'appareil. Le propriétaire peut ensuite les
// désactiver une fois ses passkeys et ses codes de secours en place.
import crypto from 'node:crypto';
import { main } from './r2.js';

export const SESSION_DAYS = 180;       // durée maximale d'une session de navigateur
export const IDLE_DAYS = 60;           // déconnexion après 60 jours sans ouverture
const TOUCH_MS = 3600e3;               // « vu pour la dernière fois » mis à jour au plus une fois par heure
const CACHE_MS = 15000;                // une révocation s'applique partout en 15 secondes au plus
export const SUBJECT_RE = /^(owner|view|[a-f0-9]{16})$/;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const fp = (s) => (s ? sha('fp:' + s).slice(0, 12) : null);
export const authSecret = () => {
  const s = process.env.ACCOUNT_SECRET || process.env.ADMIN_KEY;
  if (!s) throw new Error('ACCOUNT_SECRET non configurée');
  return s;
};

/** Empreinte de la clé d'environnement : changer ADMIN_KEY / VIEW_KEY dans Vercel déconnecte toutes les sessions qui en dépendent. */
export function keyFp(subject) {
  if (subject === 'owner') return fp(process.env.ADMIN_KEY);
  if (subject === 'view') return fp(process.env.VIEW_KEY);
  return null;
}

// --- Description de l'appareil ------------------------------------------------------------
export function deviceOf(req, name) {
  const ua = String(req.headers['user-agent'] || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : /Shortcuts|CFNetwork|Darwin/.test(ua) ? 'Apple (Raccourci)' : 'Appareil';
  const br = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  let city = '';
  try { city = decodeURIComponent(String(req.headers['x-vercel-ip-city'] || '')); } catch { city = ''; }
  const country = String(req.headers['x-vercel-ip-country'] || '').slice(0, 2);
  const clean = (s) => String(s || '').normalize('NFC').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
  return { name: clean(name) || [os, br].filter(Boolean).join(' · '), os, browser: br, place: [city, country].filter(Boolean).join(', ').slice(0, 60) };
}

// --- Sessions ----------------------------------------------------------------------------
const cache = new Map();
function parseToken(token) {
  const m = /^ps_(owner|view|[a-f0-9]{16})_([A-Za-z0-9_-]{40,60})$/.exec(String(token || ''));
  return m ? { subject: m[1], id: sha(m[2]).slice(0, 32) } : null;
}
const sessKey = (subject, id) => `sess/${subject}/${id}.json`;

/** Crée une session ; `api` = jeton sans expiration pour le Raccourci iPhone. Retourne { token, session }. */
export async function createSession(req, { subject, role, via, device, api = false }) {
  if (!SUBJECT_RE.test(subject)) throw new Error('Sujet invalide');
  const secret = rand(32);
  const id = sha(secret).slice(0, 32);
  const now = new Date();
  const d = deviceOf(req, device);
  const s = {
    id, subject, role, via, api: !!api, name: d.name, os: d.os, browser: d.browser, place: d.place,
    created: now.toISOString(), seen: now.toISOString(),
    exp: api ? null : new Date(now.getTime() + SESSION_DAYS * 86400e3).toISOString(),
    kfp: keyFp(subject),
  };
  await main.putText(sessKey(subject, id), JSON.stringify(s), { ifNoneMatch: '*' });
  return { token: `ps_${subject}_${secret}`, session: s };
}

function valid(s) {
  if (!s) return false;
  const now = Date.now();
  if (s.exp && Date.parse(s.exp) < now) return false;
  if (!s.api && Date.parse(s.seen) < now - IDLE_DAYS * 86400e3) return false;
  if ((s.subject === 'owner' || s.subject === 'view') && s.kfp !== keyFp(s.subject)) return false;
  return true;
}

/** Session correspondant au jeton, ou null (inconnue, expirée, révoquée). */
export async function sessionFor(token, req) {
  const p = parseToken(token);
  if (!p) return null;
  const ck = `${p.subject}/${p.id}`;
  const c = cache.get(ck);
  let s;
  if (c && c.t > Date.now() - CACHE_MS) s = c.s;
  else {
    try { s = JSON.parse((await main.getText(sessKey(p.subject, p.id))) || 'null'); } catch { s = null; }
    cache.set(ck, { s, t: Date.now() });
    if (cache.size > 2000) for (const [k, v] of cache) if (v.t < Date.now() - CACHE_MS) cache.delete(k);
  }
  if (!valid(s)) return null;
  if (req && Date.now() - Date.parse(s.seen) > TOUCH_MS) {
    // dernière activité (une fois par heure au plus) : sert à la liste des appareils et à l'expiration
    const d = deviceOf(req);
    s.seen = new Date().toISOString();
    if (d.place) s.place = d.place;
    cache.set(ck, { s, t: Date.now() });
    await main.putText(sessKey(p.subject, p.id), JSON.stringify(s)).catch(() => {});
  }
  return s;
}

export async function listSessions(subject) {
  const objs = await main.listAll(`sess/${subject}/`);
  const out = await Promise.all(objs.map(async (o) => {
    try { return JSON.parse(await main.getText(o.key)); } catch { return null; }
  }));
  return out.filter(valid).sort((a, b) => (a.seen < b.seen ? 1 : -1));
}

export async function revokeSession(subject, id) {
  if (!SUBJECT_RE.test(subject) || !/^[a-f0-9]{32}$/.test(id)) return false;
  await main.del(sessKey(subject, id));
  cache.delete(`${subject}/${id}`);
  return true;
}

/** Déconnecte tous les appareils d'un sujet (sauf `keep`). Retourne le nombre de sessions fermées. */
export async function revokeAll(subject, keep = null, { apiToo = true } = {}) {
  if (!SUBJECT_RE.test(subject)) return 0;
  const objs = await main.listAll(`sess/${subject}/`);
  let n = 0;
  for (const o of objs) {
    const id = o.key.slice(o.key.lastIndexOf('/') + 1, -5);
    if (id === keep) continue;
    if (!apiToo) {
      try { if (JSON.parse(await main.getText(o.key)).api) continue; } catch { /* illisible : supprimée */ }
    }
    await main.del(o.key).catch(() => {});
    cache.delete(`${subject}/${id}`);
    n++;
  }
  return n;
}

export function publicSession(s, currentId) {
  return { id: s.id, name: s.name, os: s.os, browser: s.browser, place: s.place || '', created: s.created, seen: s.seen, exp: s.exp,
    via: s.via, api: !!s.api, role: s.role, subject: s.subject, current: s.id === currentId };
}

// --- Réglages : lien secret autorisé ou non, codes de secours ------------------------------
const setCache = new Map();
export async function settings(subject, { fresh = false } = {}) {
  const c = setCache.get(subject);
  if (!fresh && c && c.t > Date.now() - CACHE_MS) return c.v;
  let r = null;
  try { r = await main.getWithEtag(`auth/${subject}.json`); } catch { r = null; }
  let v = {};
  try { v = r ? JSON.parse(r.text) : {}; } catch { v = {}; }
  v._etag = r ? r.etag : null;
  setCache.set(subject, { v, t: Date.now() });
  return v;
}
export async function updateSettings(subject, fn) {
  for (let i = 0; i < 4; i++) {
    const cur = await settings(subject, { fresh: true });
    const { _etag, ...data } = cur;
    const next = fn({ ...data }) || data;
    next.updated = new Date().toISOString();
    try {
      await main.putText(`auth/${subject}.json`, JSON.stringify(next), _etag ? { ifMatch: _etag } : { ifNoneMatch: '*' });
      setCache.delete(subject);
      return next;
    } catch (e) { if (e.status !== 412 || i === 3) throw e; }
  }
  return null;
}
/** La connexion par lien secret est-elle permise pour ce sujet ? (LINK_LOGIN_FORCE=1 dans Vercel : toujours, pour le propriétaire) */
export async function linkAllowed(subject) {
  if (subject === 'view') return true;
  if (subject === 'owner' && process.env.LINK_LOGIN_FORCE === '1') return true;
  return (await settings(subject)).link !== false;
}

// --- Codes de secours ----------------------------------------------------------------------
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford : sans I, L, O, U (pas de confusion)
function code20() {
  const b = crypto.randomBytes(20);
  return Array.from(b, (x) => B32[x & 31]).join('');
}
const codeHash = (subject, body) => sha(`rc:${subject}:${body}`);
/** 10 nouveaux codes (les anciens ne marchent plus). Retourne les codes en clair : montrés une seule fois. */
export async function newRecoveryCodes(subject) {
  const codes = Array.from({ length: 10 }, code20);
  await updateSettings(subject, (s) => ({ ...s, codes: codes.map((c) => ({ h: codeHash(subject, c) })), codesAt: new Date().toISOString() }));
  return codes.map((c) => `PP-${subject}-${c.match(/.{5}/g).join('-')}`);
}
export function parseRecoveryCode(input) {
  const t = String(input || '').trim().replace(/\s+/g, '').toUpperCase();
  const m = /^PP-?(OWNER|[A-F0-9]{16})-?([0-9A-Z-]{20,30})$/.exec(t);
  if (!m) return null;
  const body = m[2].replace(/-/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (body.length !== 20) return null;
  return { subject: m[1].toLowerCase(), body };
}
/** Consomme un code de secours (usage unique). true si le code était bon. */
export async function useRecoveryCode(subject, body) {
  const h = codeHash(subject, body);
  if (!((await settings(subject, { fresh: true })).codes || []).some((x) => x.h === h && !x.used)) return false;
  let ok = false;
  await updateSettings(subject, (s) => {
    ok = false;
    const c = (s.codes || []).find((x) => x.h === h && !x.used);
    if (!c) return s;
    c.used = new Date().toISOString();
    ok = true;
    return s;
  }).catch(() => { ok = false; });
  return ok;
}
export const codesLeft = (s) => (s.codes || []).filter((c) => !c.used).length;

// --- Liens « connecter un autre appareil » -------------------------------------------------
export async function newPairing({ subject, role }) {
  const secret = rand(24);
  const id = sha(secret).slice(0, 32);
  const exp = new Date(Date.now() + 10 * 60000).toISOString();
  await main.putText(`pair/${id}.json`, JSON.stringify({ subject, role, exp }), { ifNoneMatch: '*' });
  return { token: `pa_${secret}`, exp };
}
export async function usePairing(token) {
  const m = /^pa_([A-Za-z0-9_-]{30,40})$/.exec(String(token || ''));
  if (!m) return null;
  const key = `pair/${sha(m[1]).slice(0, 32)}.json`;
  const txt = await main.getText(key);
  if (!txt) return null;
  await main.del(key); // une seule fois
  const p = JSON.parse(txt);
  return Date.parse(p.exp) > Date.now() ? p : null;
}

// --- Passkeys ------------------------------------------------------------------------------
const pkKey = (subject, cid) => `pk/${subject}/${sha(cid).slice(0, 32)}.json`;
export async function savePasskey(subject, pk) {
  await main.putText(pkKey(subject, pk.credId), JSON.stringify(pk));
}
export async function getPasskey(subject, cid) {
  const r = await main.getWithEtag(pkKey(subject, cid));
  if (!r) return null;
  return { pk: JSON.parse(r.text), etag: r.etag };
}
export async function listPasskeys(subject) {
  const objs = await main.listAll(`pk/${subject}/`);
  const out = await Promise.all(objs.map(async (o) => { try { return JSON.parse(await main.getText(o.key)); } catch { return null; } }));
  return out.filter(Boolean).sort((a, b) => (a.created < b.created ? -1 : 1));
}
export async function deletePasskey(subject, cid) { await main.del(pkKey(subject, cid)); }
export const publicPasskey = (p) => ({ id: p.credId, name: p.name, created: p.created, used: p.used || null, synced: !!p.backedUp, role: p.role });

/** Ménage quotidien : sessions expirées et liens d'appairage périmés. */
export async function purgeAuth() {
  let n = 0;
  for (const o of await main.listAll('sess/')) {
    try {
      const s = JSON.parse(await main.getText(o.key));
      if (!valid(s)) { await main.del(o.key); n++; }
    } catch { /* ignoré */ }
  }
  for (const o of await main.listAll('pair/')) {
    if (Date.parse(o.lastModified) < Date.now() - 3600e3) { await main.del(o.key).catch(() => {}); n++; }
  }
  return n;
}

/**
 * Remise à zéro de la sécurité d'un espace (nouveau lien secret) : tous les appareils déconnectés (sauf `keep`),
 * toutes les passkeys supprimées (quelqu'un qui aurait eu le lien a pu en ajouter une), codes de secours annulés,
 * connexion par lien réactivée.
 */
export async function resetSubject(subject, keep = null) {
  const revoked = await revokeAll(subject, keep);
  for (const o of await main.listAll(`pk/${subject}/`)) await main.del(o.key).catch(() => {});
  await updateSettings(subject, () => ({ link: true, codes: [] })).catch(() => {});
  return revoked;
}
