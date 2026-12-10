import crypto from 'node:crypto';
import { send, readJson } from '../lib/http.js';
import { createFriend, newUid, FREE_QUOTA } from '../lib/accounts.js';
import { connectB2 } from '../lib/byo.js';
import { siteUrl } from '../lib/site.js';
import { take, tooMany } from '../lib/ratelimit.js';

// Inscription libre (sans invitation) : prénom + clé Backblaze de la personne.
// Le compte n'est créé que si la clé marche : ses photos vont chez elle, rien n'est stocké chez le propriétaire
// (à part son petit fichier de compte), donc une inscription ne coûte rien et ne peut pas être « gratuite aux frais du site ».
// SIGNUP_OPEN=0 dans Vercel ferme les inscriptions.
//  GET  → { open }
//  POST { name, keyId, key, accept: true } → { link, key }
const open = () => process.env.SIGNUP_OPEN !== '0';
const cleanName = (s) => String(s || '').normalize('NFC').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);

export default async function signup(req, res) {
  try {
    if (req.method === 'GET') return send(res, 200, { open: open() });
    if (req.method !== 'POST') return send(res, 405, { error: 'Méthode non autorisée' });
    if (!open()) return send(res, 403, { error: 'Les inscriptions sont fermées pour le moment.' });
    if (!(await take('signup', req))) return tooMany(res, send); // 5 inscriptions par heure et par connexion
    const body = await readJson(req);
    const name = cleanName(body.name);
    if (!name) return send(res, 400, { error: 'Indique ton prénom.' });
    if (body.accept !== true) return send(res, 400, { error: 'Merci d’accepter les conditions et la politique de confidentialité.' });
    const uid = newUid();
    let storage;
    try {
      storage = await connectB2({ keyId: body.keyId, key: body.key, origin: siteUrl(req), uid, prev: null });
    } catch (e) {
      await new Promise((ok) => setTimeout(ok, 400 + crypto.randomInt(400))); // freine les essais en rafale
      if (e.status === 400) return send(res, 400, { error: e.message });
      console.error(e);
      return send(res, 502, { error: `Backblaze : ${e.message}` });
    }
    const { key } = await createFriend({ name, quota: FREE_QUOTA, uid, storage, self: true });
    send(res, 200, { key, link: `${siteUrl(req)}/#k=${key}` });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}
