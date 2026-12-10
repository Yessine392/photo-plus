import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { listAll, makeSigner } from '../lib/r2.js';

/**
 * Liens d'envoi des fichiers « de lecture » d'une vidéo, fabriqués dans le navigateur (public/video.js) :
 *  s/<base>.mp4 : version légère H.264 (≈ 720p, démarrage immédiat), lue à la place de l'original ;
 *  k/<base>.jpg : planche de petites images (aperçu quand on glisse dans la vidéo) ;
 *  t/, p/       : vignette et aperçu, si la vidéo n'en avait pas (vidéo envoyée par le Raccourci, HEVC…).
 * L'original (o/<base>/…) n'est jamais modifié. Corps : { b, want: ['s', 'k', 't', 'p'] }
 */
const KEYS = { s: (b) => `s/${b}.mp4`, k: (b) => `k/${b}.jpg`, t: (b) => `t/${b}.jpg`, p: (b) => `p/${b}.jpg` };

export default handler(async (req, res, role, { px }) => {
  const { b, want } = await readJson(req);
  if (!BASE_RE.test(b || '')) return send(res, 400, { error: 'Identifiant invalide' });
  if (!(await listAll(`${px}o/${b}/`)).length) return send(res, 404, { error: 'Introuvable' });
  const signer = makeSigner({ expires: 6 * 3600 });
  const out = {};
  for (const k of Array.isArray(want) ? want : []) if (Object.hasOwn(KEYS, k)) out[k] = signer.presign('PUT', px + KEYS[k](b));
  send(res, 200, out);
}, { need: 'admin', methods: ['POST'] });
