import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { head, copy, del, makeSigner, getWithEtag, putText } from '../lib/r2.js';

// Retouches (rotation, recadrage, lumière) SANS toucher à l'original :
//  - au premier passage, l'aperçu et la vignette d'origine sont mis de côté dans e/<b>/p.jpg et e/<b>/t.jpg ;
//  - le navigateur recalcule l'aperçu et la vignette retouchés à partir de cette copie et les envoie ;
//  - les réglages sont notés dans state/edits.json ; « Revenir à l'original » remet les copies en place.
//  POST { b, action: 'start' }          → { src, p, t, edits }
//  POST { b, action: 'save', edits }    → enregistre les réglages
//  POST { b, action: 'revert' }         → annule toutes les retouches
const FILE = 'state/edits.json';
const num = (v, lo, hi, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };

function cleanEdits(e) {
  const o = {
    rot: [0, 90, 180, 270].includes(Number(e.rot)) ? Number(e.rot) : 0,
    br: num(e.br, 0.3, 2, 1), ct: num(e.ct, 0.3, 2, 1), sa: num(e.sa, 0, 2, 1),
    at: new Date().toISOString(),
  };
  if (Array.isArray(e.crop) && e.crop.length === 4) {
    const [x, y, w, h] = e.crop.map((v) => num(v, 0, 1, 0));
    if (w > 0.02 && h > 0.02 && (x > 0.001 || y > 0.001 || w < 0.999 || h < 0.999)) o.crop = [x, y, Math.min(w, 1 - x), Math.min(h, 1 - y)].map((v) => +v.toFixed(5));
  }
  return o;
}

async function mutate(px, fn) {
  for (let i = 0; i < 6; i++) {
    const r = await getWithEtag(px + FILE);
    let data = {};
    try { data = r ? JSON.parse(r.text) || {} : {}; } catch { data = {}; }
    fn(data);
    try {
      await putText(px + FILE, JSON.stringify(data), r ? { ifMatch: r.etag } : { ifNoneMatch: '*' });
      return data;
    } catch (e) {
      if (e.status !== 412) throw e;
      await new Promise((ok) => setTimeout(ok, 50 + Math.random() * 150));
    }
  }
  throw new Error('Conflit répété, réessaie');
}

export default handler(async (req, res, role, { px }) => {
  const body = await readJson(req);
  const b = String(body.b || '');
  if (!BASE_RE.test(b)) return send(res, 400, { error: 'Photo inconnue' });
  const P = `${px}p/${b}.jpg`;
  const T = `${px}t/${b}.jpg`;
  const EP = `${px}e/${b}/p.jpg`;
  const ET = `${px}e/${b}/t.jpg`;

  if (body.action === 'start') {
    if (!(await head(EP))) {
      if (!(await head(P))) return send(res, 409, { error: 'Pas d’aperçu pour cette photo : impossible de la retoucher ici.' });
      await copy(P, EP);
      if (await head(T)) await copy(T, ET);
    }
    const signer = makeSigner({ expires: 3600 });
    const cur = await getWithEtag(px + FILE).catch(() => null);
    let edits = null;
    try { edits = cur ? (JSON.parse(cur.text) || {})[b] || null : null; } catch { edits = null; }
    return send(res, 200, { src: signer.presign('GET', EP), p: signer.presign('PUT', P), t: signer.presign('PUT', T), edits });
  }
  if (body.action === 'save') {
    if (!(await head(EP))) return send(res, 409, { error: 'Retouche non commencée' });
    const e = cleanEdits(body.edits || {});
    await mutate(px, (d) => { d[b] = e; });
    return send(res, 200, { edits: e });
  }
  if (body.action === 'revert') {
    if (await head(EP)) {
      await copy(EP, P);
      if (await head(ET)) await copy(ET, T);
      await Promise.all([del(EP), del(ET).catch(() => {})]);
    }
    await mutate(px, (d) => { delete d[b]; });
    return send(res, 200, { ok: true });
  }
  send(res, 400, { error: 'Action inconnue' });
}, { need: 'admin', methods: ['POST'] });
