import { handler, send, readJson, BASE_RE, safeName, stamp, stableId } from '../lib/http.js';
import { head, makeSigner } from '../lib/r2.js';

/**
 * Demande des URL d'envoi direct vers R2 (le fichier ne transite pas par Vercel,
 * donc aucune limite de taille côté Vercel et aucune recompression).
 * Corps : { items: [{ name, size?, date?, b?, derivedOnly? }] }
 */
export default handler(async (req, res) => {
  const body = await readJson(req);
  const list = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
  const signer = makeSigner({ expires: 12 * 3600 });
  const out = await Promise.all(
    list.map(async (it) => {
      const name = safeName(it.name);
      let b = it.derivedOnly ? it.b : null;
      let key;
      if (!it.derivedOnly) {
        const st = stamp(it.date);
        b = `${st}_${stableId(name, st)}`;
        key = `o/${b}/${name}`;
        const existing = await head(key);
        if (existing && (it.size == null || existing.size === Number(it.size))) return { b, key, exists: true };
        if (existing) {
          // Même nom et même date mais contenu différent : on garde les deux.
          b = `${st}_${stableId(name, it.size, st)}`;
          key = `o/${b}/${name}`;
          if (await head(key)) return { b, key, exists: true };
        }
      }
      if (!BASE_RE.test(b || '')) return { error: 'Identifiant invalide' };
      const r = { b, key };
      if (!it.derivedOnly) r.o = signer.presign('PUT', key);
      r.t = signer.presign('PUT', `t/${b}.jpg`);
      r.p = signer.presign('PUT', `p/${b}.jpg`);
      r.m = signer.presign('PUT', `m/${b}.json`);
      return r;
    }),
  );
  send(res, 200, { items: out });
}, { need: 'admin', methods: ['POST'] });
