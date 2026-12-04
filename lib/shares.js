// Liens de transfert (façon SwissTransfer) : un lien public, limité dans le temps, éventuellement protégé
// par mot de passe, qui donne accès aux originaux d'une sélection. Rien n'est copié : le lien pointe
// vers les fichiers existants, donc il ne consomme pas d'espace.
//   share/<id>.json      { px, items:[b] | album:<id d'album>, title, message, created, expires, pw:{salt,hash}|null, downloads, views }
//   <px>shares/<id>.json { id, title, n, created, expires, pw }   ← liste des liens de son propriétaire
import crypto from 'node:crypto';

export const SHARE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const newShareId = () => crypto.randomBytes(16).toString('base64url');

export function hashPassword(pw, salt = crypto.randomBytes(16).toString('base64url')) {
  const hash = crypto.scryptSync(String(pw), salt, 32).toString('base64url');
  return { salt, hash };
}
export function checkPassword(pw, rec) {
  if (!rec) return true;
  if (!pw) return false;
  const { hash } = hashPassword(pw, rec.salt);
  const a = Buffer.from(hash);
  const b = Buffer.from(rec.hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// expires = null : lien d'album « famille », sans date de fin (révocable à tout moment)
export const isExpired = (s) => !s || (s.expires !== null && Date.parse(s.expires) < Date.now());
