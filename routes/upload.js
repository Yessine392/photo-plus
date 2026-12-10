import { handler, send, readJson, BASE_RE, safeName, stamp, stableId } from '../lib/http.js';
import { head, makeSigner } from '../lib/r2.js';
import { initMultipart, partSizeFor } from '../lib/multipart.js';
import { checkRoom } from '../lib/accounts.js';

/**
 * Demande des URL d'envoi direct vers R2 (le fichier ne transite pas par Vercel,
 * donc aucune limite de taille côté Vercel et aucune recompression).
 * Corps : { items: [{ name, size?, date?, b?, derivedOnly?, multipart?, type?, md5? }] }
 * md5 (hexadécimal) : la réponse donne `md5` (base64), à envoyer tel quel dans l'en-tête Content-MD5 du PUT.
 * Gros fichiers (multipart: true) : envoi en morceaux qui peut reprendre après une coupure (voir routes/multipart.js).
 */
export default handler(async (req, res, role, ctx) => {
  const { px, acct } = ctx;
  const body = await readJson(req);
  const list = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
  if (acct) {
    // Abonné : la taille de chaque original est imposée (signée) et le quota vérifié.
    if (list.some((it) => !it.derivedOnly && !(Number(it.size) >= 0))) return send(res, 400, { error: 'Taille du fichier manquante' });
    const adding = list.reduce((s, it) => s + (it.derivedOnly ? 0 : Number(it.size)), 0);
    const full = await checkRoom(acct, px, adding);
    if (full) return send(res, 413, full);
  }
  const signer = makeSigner({ expires: 12 * 3600 });
  const out = await Promise.all(
    list.map(async (it) => {
      const name = safeName(it.name);
      let b = it.derivedOnly ? it.b : null;
      let key;
      if (!it.derivedOnly) {
        const st = stamp(it.date);
        b = `${st}_${stableId(name, st)}`;
        key = `${px}o/${b}/${name}`;
        const existing = await head(key);
        if (existing && (it.size == null || existing.size === Number(it.size))) return { b, key, exists: true };
        if (existing) {
          // Même nom et même date mais contenu différent : on garde les deux.
          b = `${st}_${stableId(name, it.size, st)}`;
          key = `${px}o/${b}/${name}`;
          if (await head(key)) return { b, key, exists: true };
        }
      }
      if (!BASE_RE.test(b || '')) return { error: 'Identifiant invalide' };
      const r = { b, key };
      if (!it.derivedOnly && it.multipart) {
        r.uploadId = await initMultipart(key, it.type);
        r.partSize = partSizeFor(Number(it.size) || 0);
      } else if (!it.derivedOnly) {
        // Empreinte MD5 donnée par le navigateur : signée avec le lien, le stockage refuse un fichier abîmé en route
        // (et le lien ne marche pas sans elle). L'ETag stocké vaut alors ce MD5 : vérifiable plus tard (routes/integrity.js).
        const headers = acct ? { 'content-length': Number(it.size) } : {};
        if (/^[a-f0-9]{32}$/i.test(it.md5 || '')) r.md5 = headers['content-md5'] = Buffer.from(it.md5, 'hex').toString('base64');
        r.o = signer.presign('PUT', key, { headers });
      }
      r.t = signer.presign('PUT', `${px}t/${b}.jpg`);
      r.p = signer.presign('PUT', `${px}p/${b}.jpg`);
      r.m = signer.presign('PUT', `${px}m/${b}.json`);
      r.v = signer.presign('PUT', `${px}v/${b}.mp4`); // vidéo d'une photo animée Android
      return r;
    }),
  );
  send(res, 200, { items: out });
}, { need: 'admin', methods: ['POST'] });
