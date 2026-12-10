// Vérification WebAuthn (passkeys : Face ID, Touch ID, empreinte, Windows Hello, clé de sécurité), sans dépendance.
// Seul ce dont le site a besoin est implémenté :
//  - enregistrement avec attestation « none » (on fait confiance à l'appareil, comme Apple, Google et GitHub) ;
//  - connexion par passkey « découvrable » (aucun identifiant à taper : l'appareil propose la passkey du site) ;
//  - algorithmes ES256 (-7, le plus courant), EdDSA (-8) et RS256 (-257).
// Les défis (challenges) ne sont pas stockés : ils sont signés (HMAC) et expirent au bout de 5 minutes.
import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');
const sha256 = (d) => crypto.createHash('sha256').update(d).digest();

// --- CBOR (sous-ensemble utilisé par WebAuthn) ------------------------------------------
export function cborDecode(buf) {
  let pos = 0;
  const need = (n) => { if (pos + n > buf.length) throw new Error('CBOR tronqué'); };
  const readLen = (info) => {
    if (info < 24) return info;
    if (info === 24) { need(1); return buf[pos++]; }
    if (info === 25) { need(2); const v = buf.readUInt16BE(pos); pos += 2; return v; }
    if (info === 26) { need(4); const v = buf.readUInt32BE(pos); pos += 4; return v; }
    if (info === 27) { need(8); const v = Number(buf.readBigUInt64BE(pos)); pos += 8; return v; }
    throw new Error('CBOR : longueur indéfinie non gérée');
  };
  const item = (depth = 0) => {
    if (depth > 16) throw new Error('CBOR trop imbriqué');
    need(1);
    const b = buf[pos++];
    const major = b >> 5;
    const info = b & 31;
    switch (major) {
      case 0: return readLen(info);
      case 1: return -1 - readLen(info);
      case 2: { const n = readLen(info); need(n); const v = buf.subarray(pos, pos + n); pos += n; return v; }
      case 3: { const n = readLen(info); need(n); const v = buf.subarray(pos, pos + n).toString('utf8'); pos += n; return v; }
      case 4: { const n = readLen(info); const a = []; for (let i = 0; i < n; i++) a.push(item(depth + 1)); return a; }
      case 5: { const n = readLen(info); const m = new Map(); for (let i = 0; i < n; i++) { const k = item(depth + 1); m.set(k, item(depth + 1)); } return m; }
      case 6: readLen(info); return item(depth + 1); // étiquette : ignorée
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        throw new Error('CBOR : valeur simple non gérée');
      default: throw new Error('CBOR invalide');
    }
  };
  const value = item();
  return { value, length: pos };
}

// --- Données d'authentification -----------------------------------------------------------
export function parseAuthData(buf) {
  if (buf.length < 37) throw new Error('authenticatorData trop court');
  const out = { rpIdHash: buf.subarray(0, 32), flags: buf[32], counter: buf.readUInt32BE(33) };
  out.up = !!(out.flags & 0x01);
  out.uv = !!(out.flags & 0x04);
  out.be = !!(out.flags & 0x08); // passkey synchronisée possible (trousseau iCloud, Google…)
  out.bs = !!(out.flags & 0x10); // passkey effectivement synchronisée
  if (out.flags & 0x40) {
    if (buf.length < 55) throw new Error('attestedCredentialData tronqué');
    const len = buf.readUInt16BE(53);
    out.credId = buf.subarray(55, 55 + len);
    const { value, length } = cborDecode(buf.subarray(55 + len));
    out.cose = value;
    out.coseLen = length;
  }
  return out;
}

/** Clé publique COSE → JWK (stockable en JSON, importable par node:crypto). */
export function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw new Error('Clé COSE invalide');
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7) {
    if (cose.get(-1) !== 1) throw new Error('Courbe non gérée');
    return { alg: -7, jwk: { kty: 'EC', crv: 'P-256', x: b64u(cose.get(-2)), y: b64u(cose.get(-3)) } };
  }
  if (kty === 1 && alg === -8) {
    if (cose.get(-1) !== 6) throw new Error('Courbe non gérée');
    return { alg: -8, jwk: { kty: 'OKP', crv: 'Ed25519', x: b64u(cose.get(-2)) } };
  }
  if (kty === 3 && alg === -257) {
    return { alg: -257, jwk: { kty: 'RSA', n: b64u(cose.get(-1)), e: b64u(cose.get(-2)) } };
  }
  throw new Error(`Algorithme de passkey non géré (${alg})`);
}

function verifySig(alg, jwk, data, sig) {
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  if (alg === -7) return crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, sig);
  if (alg === -8) return crypto.verify(null, data, key, sig);
  if (alg === -257) return crypto.verify('sha256', data, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, sig);
  return false;
}

// --- Défis signés -------------------------------------------------------------------------
const CHALLENGE_TTL = 5 * 60 * 1000;
const usedChallenges = new Map(); // anti-rejeu (dans cette instance) pendant la durée de vie du défi

/** Défi = 8 octets d'horodatage + 16 aléatoires + 16 de HMAC(but, sujet). */
export function newChallenge(secret, purpose, subject = '') {
  const ts = Buffer.alloc(8);
  ts.writeBigUInt64BE(BigInt(Date.now()));
  const rnd = crypto.randomBytes(16);
  const mac = crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${purpose}|${subject}|`), ts, rnd])).digest().subarray(0, 16);
  return b64u(Buffer.concat([ts, rnd, mac]));
}

export function checkChallenge(secret, challenge, purpose, subject = '') {
  const raw = fromB64u(challenge);
  if (raw.length !== 40) return false;
  const ts = raw.subarray(0, 8);
  const rnd = raw.subarray(8, 24);
  const mac = crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${purpose}|${subject}|`), ts, rnd])).digest().subarray(0, 16);
  if (!crypto.timingSafeEqual(mac, raw.subarray(24))) return false;
  const age = Date.now() - Number(ts.readBigUInt64BE());
  if (age < -60000 || age > CHALLENGE_TTL) return false;
  const now = Date.now();
  for (const [k, t] of usedChallenges) if (t < now - CHALLENGE_TTL) usedChallenges.delete(k);
  if (usedChallenges.has(challenge)) return false;
  usedChallenges.set(challenge, now);
  return true;
}

function checkClientData(clientDataJSON, { type, challengeOk, origins }) {
  let cd;
  try { cd = JSON.parse(fromB64u(clientDataJSON).toString('utf8')); } catch { throw new Error('clientDataJSON illisible'); }
  if (cd.type !== type) throw new Error('Type de réponse inattendu');
  if (!challengeOk(cd.challenge)) throw new Error('Défi expiré ou invalide : réessaie.');
  if (!origins.includes(cd.origin)) throw new Error(`Origine refusée (${cd.origin})`);
  if (cd.crossOrigin === true) throw new Error('Appel depuis un autre site refusé');
  return cd;
}

/**
 * Vérifie un enregistrement (navigator.credentials.create).
 * Retourne { credId (b64url), alg, jwk, counter, backedUp }.
 */
export function verifyRegistration({ response, rpId, origins, challengeOk }) {
  checkClientData(response.clientDataJSON, { type: 'webauthn.create', challengeOk, origins });
  const { value: att } = cborDecode(fromB64u(response.attestationObject));
  if (!(att instanceof Map)) throw new Error('attestationObject invalide');
  const ad = parseAuthData(att.get('authData'));
  if (!ad.rpIdHash.equals(sha256(rpId))) throw new Error('Passkey créée pour un autre site');
  if (!ad.up) throw new Error('Présence de l’utilisateur non confirmée');
  if (!ad.uv) throw new Error('Face ID, Touch ID ou le code de l’appareil est nécessaire');
  if (!ad.credId) throw new Error('Identifiant de passkey absent');
  const { alg, jwk } = coseToJwk(ad.cose);
  crypto.createPublicKey({ key: jwk, format: 'jwk' }); // clé valide ?
  return { credId: b64u(ad.credId), alg, jwk, counter: ad.counter, backedUp: ad.bs };
}

/**
 * Vérifie une connexion (navigator.credentials.get) avec la clé publique enregistrée.
 * Retourne { counter, backedUp }.
 */
export function verifyAssertion({ response, rpId, origins, challengeOk, pk }) {
  checkClientData(response.clientDataJSON, { type: 'webauthn.get', challengeOk, origins });
  const authData = fromB64u(response.authenticatorData);
  const ad = parseAuthData(authData);
  if (!ad.rpIdHash.equals(sha256(rpId))) throw new Error('Passkey d’un autre site');
  if (!ad.up) throw new Error('Présence de l’utilisateur non confirmée');
  if (!ad.uv) throw new Error('Face ID, Touch ID ou le code de l’appareil est nécessaire');
  const data = Buffer.concat([authData, sha256(fromB64u(response.clientDataJSON))]);
  if (!verifySig(pk.alg, pk.jwk, data, fromB64u(response.signature))) throw new Error('Signature de la passkey invalide');
  // compteur : s'il est utilisé (clés physiques) il doit augmenter, sinon c'est peut-être un clone
  if (ad.counter !== 0 || (pk.counter || 0) !== 0) {
    if (ad.counter <= (pk.counter || 0)) throw new Error('Compteur de la passkey incohérent (clé clonée ?)');
  }
  return { counter: ad.counter, backedUp: ad.bs };
}
