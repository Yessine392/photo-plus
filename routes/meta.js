import { handler, send, BASE_RE } from '../lib/http.js';
import { listAll, getWithEtag, putText, makeSigner } from '../lib/r2.js';
import { forbiddenFor } from '../lib/trash.js';

// Index compact des métadonnées (lieu, dimensions, appareil…) de toutes les photos.
// Reconstruit de façon incrémentale : seuls les m/<base>.json nouveaux ou modifiés sont relus.
const VERSION = 2;

function compact(m) {
  const x = m.exif || {};
  const o = {};
  if (m.gps && isFinite(m.gps.lat) && isFinite(m.gps.lon)) o.g = [+(+m.gps.lat).toFixed(5), +(+m.gps.lon).toFixed(5)];
  if (x.width) { o.w = x.width; o.h = x.height; }
  if (m.duration) o.dur = Math.round(m.duration);
  const cam = [x.make && !String(x.model || '').startsWith(x.make) ? x.make : '', x.model].filter(Boolean).join(' ').trim();
  if (cam) o.cam = cam.slice(0, 60);
  if (x.lens && /front|avant/i.test(x.lens)) o.selfie = 1;
  if (m.source) o.src = String(m.source).slice(0, 40);
  if (m.originalName) o.on = String(m.originalName).slice(0, 120);
  return o;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k]); }
  }));
}

export default handler(async (req, res, role, { px }) => {
  const CACHE = `${px}state/meta-index.json`;
  const [metas, cached] = await Promise.all([listAll(`${px}m/`), getWithEtag(CACHE).catch(() => null)]);
  let cache = { v: VERSION, e: {} };
  try {
    const c = cached && JSON.parse(cached.text);
    if (c && c.v === VERSION) cache = c;
  } catch { /* cache illisible : on reconstruit */ }

  const live = new Map();
  for (const o of metas) {
    const b = o.key.slice(px.length + 2, -5);
    if (BASE_RE.test(b)) live.set(b, o.lastModified + ':' + o.size);
  }
  const todo = [...live].filter(([b, stamp]) => !cache.e[b] || cache.e[b].s !== stamp);
  let changed = todo.length > 0;
  for (const b of Object.keys(cache.e)) if (!live.has(b)) { delete cache.e[b]; changed = true; }

  const deadline = Date.now() + 40000;
  const signer = makeSigner({ expires: 600 });
  await pool(todo, 24, async ([b, stamp]) => {
    if (Date.now() > deadline) return; // le reste sera fait au prochain appel
    try {
      const r = await fetch(signer.presign('GET', `${px}m/${b}.json`));
      if (!r.ok) return;
      cache.e[b] = { s: stamp, d: compact(await r.json()) };
    } catch { /* ignoré, réessayé plus tard */ }
  });
  if (changed) {
    await putText(CACHE, JSON.stringify(cache)).catch((e) => console.warn('cache index', e.message));
  }
  const out = {};
  const no = await forbiddenFor(role, px);
  for (const [b, v] of Object.entries(cache.e)) if (!no || !no.has(b)) out[b] = v.d;
  send(res, 200, { index: out, pending: todo.filter(([b]) => !cache.e[b]).length });
});
