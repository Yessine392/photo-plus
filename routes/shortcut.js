import { handler, send, readJson, safeName, BASE_RE, stamp, stableId } from '../lib/http.js';
import { makeSigner, head } from '../lib/r2.js';
import { checkRoom } from '../lib/accounts.js';

/**
 * Point d'entrée simplifié pour le Raccourci iOS.
 * Corps : { name: "IMG_1234.HEIC", date: "2024-03-16 18:22:07" }
 * Réponse : { url, exists } → le Raccourci envoie ensuite le fichier tel quel avec PUT sur `url`.
 */
export default handler(async (req, res, role, { px, acct }) => {
  const body = await readJson(req);
  // Ami ou abonné : la taille est obligatoire et imposée dans l'URL signée (sinon le quota pourrait être contourné).
  const size = Number(body.size);
  if (acct) {
    if (!acct.storage && !(size > 0)) return send(res, 400, { error: 'Ajoute le champ « size » (Taille du fichier) dans le Raccourci.' });
    const full = await checkRoom(acct, px, size);
    if (full) return send(res, 413, full);
  }
  const name = safeName(body.name);
  const st = stamp(body.date);
  const b = `${st}_${stableId(name, st)}`;
  if (!BASE_RE.test(b)) return send(res, 400, { error: 'Date invalide' });
  const key = `${px}o/${b}/${name}`;
  const exists = !!(await head(key));
  send(res, 200, { exists, url: makeSigner({ expires: 12 * 3600 }).presign('PUT', key, acct && size > 0 ? { headers: { 'content-length': size } } : {}), b });
}, { need: 'admin', methods: ['POST'] });
