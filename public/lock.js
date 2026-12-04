// Verrouillage par Face ID / Touch ID / empreinte (passkey WebAuthn), propre à chaque appareil.
//
// Si l'appareil gère l'extension « PRF » (iPhone iOS 18+, Mac, Chrome/Android récents), la clé secrète
// est CHIFFRÉE (AES-256-GCM) avec un secret que seule la passkey peut produire, après Face ID :
// sans le visage ou l'empreinte, la clé stockée sur l'appareil est illisible.
// Sinon, Face ID sert de verrou d'écran (la clé reste stockée en clair sur l'appareil).
const REC = 'photoplus.lock';
const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));

function read() { try { return JSON.parse(localStorage.getItem(REC) || 'null'); } catch { return null; } }
function write(r) { try { r ? localStorage.setItem(REC, JSON.stringify(r)) : localStorage.removeItem(REC); } catch { /* ignoré */ } }

export const enabled = () => !!read();
export const mode = () => read()?.mode || null;

export async function supported() {
  try { return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); } catch { return false; }
}

async function aesKey(prfOut, salt) {
  const base = await crypto.subtle.importKey('raw', prfOut, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('photoplus-lock') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function assert(rec) {
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: rand(32),
      rpId: location.hostname,
      allowCredentials: [{ type: 'public-key', id: unb64(rec.id) }],
      userVerification: 'required',
      timeout: 60000,
      extensions: { prf: { eval: { first: unb64(rec.prfSalt) } } },
    },
  });
  if (!cred) throw new Error('Déverrouillage annulé');
  // le drapeau « UV » (bit 2) confirme que Face ID / le code a bien été vérifié
  const flags = new Uint8Array(cred.response.authenticatorData)[32];
  if (!(flags & 0x04)) throw new Error('Vérification biométrique absente');
  return cred.getClientExtensionResults()?.prf?.results?.first || null;
}

/** Active le verrou et renvoie le mode obtenu : 'prf' (clé chiffrée) ou 'gate' (verrou d'écran). */
export async function enable(secretKey) {
  const prfSalt = rand(32);
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Photo +', id: location.hostname },
      user: { id: rand(16), name: 'Photo +', displayName: 'Photo + (verrou de cet appareil)' },
      challenge: rand(32),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      timeout: 60000,
      extensions: { prf: {} },
    },
  });
  const rec = { id: b64(cred.rawId), prfSalt: b64(prfSalt), mode: 'gate', at: new Date().toISOString() };
  // une deuxième vérification produit le secret PRF (l'iPhone ne le donne pas à la création)
  let prf = null;
  try { prf = await assert(rec); } catch (e) { if (e.name === 'NotAllowedError') throw e; }
  if (prf) {
    const salt = rand(16);
    const iv = rand(12);
    const key = await aesKey(prf, salt);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(secretKey));
    Object.assign(rec, { mode: 'prf', salt: b64(salt), iv: b64(iv), ct: b64(ct) });
  }
  write(rec);
  return rec.mode;
}

/** Demande Face ID. Renvoie la clé déchiffrée (mode prf) ou null (mode gate : la clé est déjà stockée). */
export async function unlock() {
  const rec = read();
  if (!rec) return null;
  const prf = await assert(rec);
  if (rec.mode !== 'prf') return null;
  if (!prf) throw new Error('Cet appareil n’a pas renvoyé le secret de déverrouillage.');
  const key = await aesKey(prf, unb64(rec.salt));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(rec.iv) }, key, unb64(rec.ct));
  return new TextDecoder().decode(pt);
}

export function disable() { write(null); }

/** Met à jour la clé chiffrée (après un changement de lien secret). */
export async function rewrap(secretKey) {
  const rec = read();
  if (!rec || rec.mode !== 'prf') return;
  const prf = await assert(rec);
  const iv = rand(12);
  const key = await aesKey(prf, unb64(rec.salt));
  rec.iv = b64(iv);
  rec.ct = b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(secretKey)));
  write(rec);
}
