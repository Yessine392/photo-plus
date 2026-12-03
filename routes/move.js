import { handler, send, readJson, BASE_RE, stamp } from '../lib/http.js';
import { listAll, copy, del, head, getWithEtag, putText } from '../lib/r2.js';

// Corrige la date d'un élément (ex. envoyé sans date, retrouvée ensuite dans l'EXIF).
export default handler(async (req, res, role, { px }) => {
  const { b, date } = await readJson(req);
  if (!BASE_RE.test(b || '')) return send(res, 400, { error: 'Identifiant invalide' });
  const nb = `${stamp(date)}_${b.split('_')[1]}`;
  if (nb === b) return send(res, 200, { b });
  const originals = await listAll(`${px}o/${b}/`);
  const keys = originals.map((o) => [o.key, o.key.replace(`${px}o/${b}/`, `${px}o/${nb}/`)]);
  for (const [p, ext] of [['t', 'jpg'], ['p', 'jpg'], ['m', 'json']]) {
    if (await head(`${px}${p}/${b}.${ext}`)) keys.push([`${px}${p}/${b}.${ext}`, `${px}${p}/${nb}.${ext}`]);
  }
  for (const [from, to] of keys) await copy(from, to);
  for (const [from] of keys) await del(from);
  // Met à jour les favoris / albums qui pointaient vers l'ancien identifiant.
  try {
    const lib = await getWithEtag(`${px}state/library.json`);
    if (lib && lib.text.includes(b)) await putText(`${px}state/library.json`, lib.text.split(b).join(nb), { ifMatch: lib.etag });
  } catch (e) { console.warn('bibliothèque', e.message); }
  send(res, 200, { b: nb });
}, { need: 'admin', methods: ['POST'] });
