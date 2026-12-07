// Notifications « Web Push » (standard du web, sans service tiers ni dépendance) :
//  - clés VAPID créées automatiquement au premier usage et gardées dans le bucket (state/vapid.json) ;
//  - abonnements des appareils du propriétaire dans <px>state/push.json ;
//  - chiffrement du message selon la RFC 8291 (aes128gcm), signature JWT ES256 (RFC 8292).
// Sur iPhone, il faut avoir ajouté le site à l'écran d'accueil (iOS 16.4 ou plus récent).
import crypto from 'node:crypto';
import { getText, getWithEtag, putText, main } from './r2.js';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');
const PUSH_FILE = 'state/push.json';
const MAX_SUBS = 20;

let vapidCache = null;
/** { publicKey (base64url, 65 octets), jwk (clé privée) } */
export async function vapid() {
  if (vapidCache) return vapidCache;
  const txt = await main.getText('state/vapid.json').catch(() => null);
  if (txt) {
    try { vapidCache = JSON.parse(txt); return vapidCache; } catch { /* recréée ci-dessous */ }
  }
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const v = { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)])), jwk };
  try {
    await main.putText('state/vapid.json', JSON.stringify(v), { ifNoneMatch: '*' });
    vapidCache = v;
  } catch (e) {
    if (e.status !== 412) throw e;
    vapidCache = JSON.parse(await main.getText('state/vapid.json')); // créée au même moment ailleurs
  }
  return vapidCache;
}

function jwt(aud, sub, jwk) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub }));
  const key = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64u(sig)}`;
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

/** Chiffre `payload` pour un abonnement (RFC 8291). Exporté pour les tests. */
export function encrypt(payload, keys, { salt = crypto.randomBytes(16), ecdh = null } = {}) {
  const uaPublic = unb64u(keys.p256dh);
  const auth = unb64u(keys.auth);
  const local = ecdh || crypto.createECDH('prime256v1');
  if (!ecdh) local.generateKeys();
  const asPublic = local.getPublicKey();
  const secret = local.computeSecret(uaPublic);
  const prkKey = hmac(auth, secret);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ct]);
}

export async function sendPush(sub, message, contact) {
  const v = await vapid();
  const aud = new URL(sub.endpoint).origin;
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'normal',
      Authorization: `vapid t=${jwt(aud, contact, v.jwk)}, k=${v.publicKey}`,
    },
    body: encrypt(JSON.stringify(message), sub.keys),
  });
  return res.status;
}

export async function readSubs(px) {
  const r = await getWithEtag(px + PUSH_FILE).catch(() => null);
  let subs = [];
  try { subs = r ? JSON.parse(r.text) : []; } catch { subs = []; }
  return { subs: Array.isArray(subs) ? subs : [], etag: r ? r.etag : null };
}

export async function updateSubs(px, fn) {
  for (let i = 0; i < 5; i++) {
    const { subs, etag } = await readSubs(px);
    const next = fn(subs).slice(-MAX_SUBS);
    try {
      await putText(px + PUSH_FILE, JSON.stringify(next), etag ? { ifMatch: etag } : { ifNoneMatch: '*' });
      return next;
    } catch (e) { if (e.status !== 412) throw e; }
  }
  throw new Error('Conflit répété');
}

export const validSub = (s) => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000
  && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';

/** Prévient tous les appareils abonnés du propriétaire de l'espace. Ne lève jamais d'erreur. */
export async function notifyOwner(px, message, contact, filter = () => true) {
  try {
    const { subs: all } = await readSubs(px);
    const subs = all.filter(filter);
    if (!subs.length) return 0;
    const results = await Promise.all(subs.map((s) => sendPush(s, message, contact).catch(() => 0)));
    const gone = subs.filter((s, i) => results[i] === 404 || results[i] === 410).map((s) => s.endpoint);
    if (gone.length) await updateSubs(px, (l) => l.filter((s) => !gone.includes(s.endpoint))).catch(() => {});
    return results.filter((st) => st >= 200 && st < 300).length;
  } catch (e) {
    console.warn('notification', e.message);
    return 0;
  }
}
