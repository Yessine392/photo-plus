import { handler, send, BASE_RE } from '../lib/http.js';
import { listAll, makeSigner, getText, rfc3986 } from '../lib/r2.js';
import { forbiddenFor } from '../lib/trash.js';

// Donne les liens (valables 1 h) vers l'original, son téléchargement, l'aperçu et les métadonnées.
export default handler(async (req, res, role, { px }) => {
  const b = new URL(req.url, 'http://x').searchParams.get('b') || '';
  if (!BASE_RE.test(b)) return send(res, 400, { error: 'Identifiant invalide' });
  // lien consultation : ni les éléments masqués, ni la corbeille
  const no = await forbiddenFor(role, px, { withTrash: true });
  if (no && no.has(b)) return send(res, 404, { error: 'Introuvable' });
  const [objs, metaTxt] = await Promise.all([listAll(`${px}o/${b}/`), getText(`${px}m/${b}.json`)]);
  if (!objs.length) return send(res, 404, { error: 'Introuvable' });
  const key = objs[0].key;
  const name = key.slice(key.lastIndexOf('/') + 1);
  const signer = makeSigner({ expires: 3600 });
  let meta = null;
  try { meta = metaTxt ? JSON.parse(metaTxt) : null; } catch { /* ignoré */ }
  const dlName = (meta && meta.originalName) || name;
  send(res, 200, {
    name,
    size: objs[0].size,
    o: signer.presign('GET', key),
    dl: signer.presign('GET', key, {
      query: { 'response-content-disposition': `attachment; filename="${dlName.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${rfc3986(dlName)}` },
    }),
    p: signer.presign('GET', `${px}p/${b}.jpg`),
    v: signer.presign('GET', `${px}v/${b}.mp4`), // vidéo d'une photo animée Android, si elle existe
    meta,
  });
});
