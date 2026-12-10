import { handler, send, readJson, BASE_RE, safeName } from '../lib/http.js';
import { head, del } from '../lib/r2.js';
import { checkRoom } from '../lib/accounts.js';
import { signParts, listParts, completeMultipart, abortMultipart } from '../lib/multipart.js';

/**
 * Suite d'un envoi en morceaux commencé par /api/upload (multipart: true).
 *  POST { action: 'sign', b, name, uploadId, parts: [1, 2, …] }  → { urls: { 1: url, … } }
 *  POST { action: 'list', b, name, uploadId }                    → { parts: [{ n, etag, size }] }  (reprise)
 *  POST { action: 'complete', b, name, uploadId, parts: [{ n, etag }], size }  (size : taille attendue, vérifiée)
 *  POST { action: 'abort', b, name, uploadId }
 */
export default handler(async (req, res, role, { px, acct }) => {
  const body = await readJson(req);
  const b = String(body.b || '');
  const uploadId = String(body.uploadId || '');
  if (!BASE_RE.test(b) || !uploadId || uploadId.length > 1024) return send(res, 400, { error: 'Envoi inconnu' });
  const key = `${px}o/${b}/${safeName(body.name)}`;
  try {
    if (body.action === 'sign') {
      const nums = (Array.isArray(body.parts) ? body.parts : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 10000).slice(0, 200);
      return send(res, 200, { urls: signParts(key, uploadId, nums) });
    }
    if (body.action === 'list') return send(res, 200, { parts: await listParts(key, uploadId) });
    if (body.action === 'abort') { await abortMultipart(key, uploadId); return send(res, 200, { ok: true }); }
    if (body.action === 'complete') {
      const parts = (Array.isArray(body.parts) ? body.parts : [])
        .map((p) => ({ n: Number(p.n), etag: String(p.etag || '') }))
        .filter((p) => Number.isInteger(p.n) && p.n >= 1 && p.n <= 10000 && p.etag && p.etag.length < 200);
      if (!parts.length) return send(res, 400, { error: 'Aucun morceau' });
      await completeMultipart(key, uploadId, parts);
      const h = await head(key);
      // le stockage accepte d'assembler un sous-ensemble des morceaux : sans ce contrôle, un fichier tronqué serait gardé
      const want = Number(body.size);
      if (Number.isFinite(want) && want > 0 && (!h || h.size !== want)) {
        await del(key);
        return send(res, 409, { error: `Fichier incomplet (${h ? h.size : 0} octets reçus sur ${want}) : l’envoi va recommencer.`, restart: true });
      }
      if (acct) {
        // abonné ou ami : le quota est revérifié sur le fichier assemblé
        const full = await checkRoom(acct, px, 0);
        if (full) { await del(key); return send(res, 413, full); }
      }
      return send(res, 200, { size: h ? h.size : null });
    }
  } catch (e) {
    // envoi expiré ou déjà terminé : le navigateur recommencera depuis le début
    if (e.status === 404) return send(res, 410, { error: 'Cet envoi n’existe plus, il va recommencer.' });
    throw e;
  }
  send(res, 400, { error: 'Action inconnue' });
}, { need: 'admin', methods: ['POST'] });
