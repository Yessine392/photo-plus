import { handler, send, readJson, BASE_RE, stamp } from '../lib/http.js';
import { listAll, copy, del, getWithEtag, putText } from '../lib/r2.js';

// Tout ce qui porte l'identifiant d'un élément, en plus de l'original o/<base>/<nom>.
const DERIVED = (b) => [`t/${b}.jpg`, `p/${b}.jpg`, `m/${b}.json`, `v/${b}.mp4`, `x/${b}`];
// Petits fichiers d'état qui citent les identifiants (favoris, albums, retouches, commentaires, analyse, personnes).
const STATES = ['library', 'edits', 'comments', 'ai', 'people'].map((n) => `state/${n}.json`);

// Corrige la date d'un élément (ex. envoyé sans date, retrouvée ensuite dans l'EXIF) : l'identifiant commence
// par la date, donc tous ses fichiers sont renommés (copie puis effacement) et les états mis à jour.
export default handler(async (req, res, role, { px }) => {
  const { b, date } = await readJson(req);
  if (!BASE_RE.test(b || '')) return send(res, 400, { error: 'Identifiant invalide' });
  const nb = `${stamp(date)}_${b.split('_')[1]}`;
  if (nb === b) return send(res, 200, { b });
  const [originals, others] = await Promise.all([listAll(`${px}o/${b}/`), listAll(`${px}e/${b}/`)]);
  if (!originals.length) return send(res, 404, { error: 'Introuvable' });
  const keys = [...originals, ...others].map((o) => [o.key, o.key.replace(`/${b}/`, `/${nb}/`)]);
  // les originaux d'abord : si la suite échoue, rien n'est perdu (au pire en double)
  for (const [from, to] of keys) await copy(from, to);
  // essayer la copie directement coûte moins cher que lister chaque dossier
  const tries = await Promise.all(DERIVED(b).map(async (k, i) => {
    try { await copy(px + k, px + DERIVED(nb)[i]); return [px + k]; } catch (e) { if (/HTTP 404/.test(e.message)) return []; throw e; }
  }));
  for (const [from] of [...keys, ...tries.flat().map((k) => [k])]) await del(from);
  // met à jour les états qui pointaient vers l'ancien identifiant
  for (const f of STATES) {
    for (let i = 0; i < 4; i++) {
      try {
        const st = await getWithEtag(px + f);
        if (st && st.text.includes(b)) await putText(px + f, st.text.split(b).join(nb), { ifMatch: st.etag });
        break;
      } catch (e) {
        if (e.status !== 412 || i === 3) { console.warn('état', f, e.message); break; }
      }
    }
  }
  send(res, 200, { b: nb });
}, { need: 'admin', methods: ['POST'] });
