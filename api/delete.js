import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { listAll, del } from '../lib/r2.js';

export default handler(async (req, res) => {
  const { b } = await readJson(req);
  if (!BASE_RE.test(b || '')) return send(res, 400, { error: 'Identifiant invalide' });
  const originals = await listAll(`o/${b}/`);
  await Promise.all([...originals.map((o) => del(o.key)), del(`t/${b}.jpg`), del(`p/${b}.jpg`), del(`m/${b}.json`)]);
  send(res, 200, { ok: true });
}, { need: 'admin', methods: ['POST'] });
