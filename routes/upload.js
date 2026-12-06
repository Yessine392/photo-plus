import { handler, send, readJson, BASE_RE, safeName, stamp, stableId } from '../lib/http.js';
import { head, makeSigner } from '../lib/r2.js';
import { QUOTA, usedBytes } from '../lib/accounts.js';
const GB = (n) => `${(n / 1e9).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Go`;

/**
 * Demande des URL d'envoi direct vers R2 (le fichier ne transite pas par Vercel,
 * donc aucune limite de taille côté Vercel et aucune recompression).
 * Corps : { items: [{ name, size?, date?, b?, derivedOnly? }] }
 */
export default handler(async (req, res, role, ctx) => {
  const { px, acct } = ctx;
  const body = await readJson(req);
  const list = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
  if (acct) {
    // Abonné : la taille de chaque original est imposée (signée) et le quota vérifié.
    if (list.some((it) => !it.derivedOnly && !(Number(it.size) >= 0))) return send(res, 400, { error: 'Taille du fichier manquante' });
    const quota = acct.quota || QUOTA;
    const used = await usedBytes(px);
    const adding = list.reduce((s, it) => s + (it.derivedOnly ? 0 : Number(it.size)), 0);
    if (used + adding > quota) {
      return send(res, 413, { error: `Espace plein : ${GB(used)} utilisés sur ${GB(quota)}.`, used, quota });
    }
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
      if (!it.derivedOnly) r.o = signer.presign('PUT', key, acct ? { headers: { 'content-length': Number(it.size) } } : {});
      r.t = signer.presign('PUT', `${px}t/${b}.jpg`);
      r.p = signer.presign('PUT', `${px}p/${b}.jpg`);
      r.m = signer.presign('PUT', `${px}m/${b}.json`);
      r.v = signer.presign('PUT', `${px}v/${b}.mp4`); // vidéo d'une photo animée Android
      return r;
    }),
  );
  send(res, 200, { items: out });
}, { need: 'admin', methods: ['POST'] });
