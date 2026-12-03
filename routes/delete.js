import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { listAll, del } from '../lib/r2.js';

export default handler(async (req, res, role, { px }) => {
  const { b } = await readJson(req);
  if (!BASE_RE.test(b || '')) return send(res, 400, { error: 'Identifiant invalide' });
  const originals = await listAll(`${px}o/${b}/`);
  await Promise.all([...originals.map((o) => del(o.key)), del(`${px}t/${b}.jpg`), del(`${px}p/${b}.jpg`), del(`${px}m/${b}.json`)]);
  send(res, 200, { ok: true });
}, { need: 'admin', methods: ['POST'] });
