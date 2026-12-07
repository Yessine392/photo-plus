import { handler, send, BASE_RE } from '../lib/http.js';
import { listAll, makeSigner, getText } from '../lib/r2.js';
import { publicAccount } from '../lib/accounts.js';
import { trashMap, purgeExpired } from '../lib/trash.js';

// Les vignettes sont signées avec une date arrondie au jour : l'URL reste identique
// toute la journée, donc le navigateur peut les garder en cache.
// Lien signé à minuit (UTC) et valable 48 h : au plus 2 jours de validité si une adresse fuitait.
const TTL = 2 * 24 * 3600;

export default handler(async (req, res, role, ctx) => {
  const { px } = ctx;
  const [originals, thumbs, previews, trash, lives, editsTxt, libTxt] = await Promise.all([
    listAll(`${px}o/`), listAll(`${px}t/`), listAll(`${px}p/`), trashMap(px), listAll(`${px}v/`), getText(`${px}state/edits.json`).catch(() => null),
    role === 'admin' ? null : getText(`${px}state/library.json`).catch(() => null),
  ]);
  // album « Masqués » : invisible avec le lien consultation (seul le propriétaire le voit, après Face ID)
  let hidden = new Set();
  try { hidden = new Set((JSON.parse(libTxt || '{}') || {}).hidden || []); } catch { /* ignoré */ }
  let edits = {};
  try { edits = JSON.parse(editsTxt || '{}') || {}; } catch { edits = {}; }
  // photos animées Android (vidéo extraite à l'envoi) : v/<base>.mp4
  const hasLive = new Set(lives.map((o) => o.key.slice(px.length + 2, -4)));
  // éléments restés 30 jours dans « Supprimés récemment » : effacés pour de bon
  const purged = new Set(trash.size ? await purgeExpired(px, trash) : []);
  const hasThumb = new Set(thumbs.map((o) => o.key.slice(px.length + 2, -4)));
  const hasPreview = new Set(previews.map((o) => o.key.slice(px.length + 2, -4)));

  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const signer = makeSigner({ date: day, expires: TTL });
  const cacheQuery = { 'response-cache-control': `private, max-age=${24 * 3600}, immutable` };

  let thumb = null;
  const items = [];
  for (const o of originals) {
    const m = /^o\/([^/]+)\/(.+)$/.exec(o.key.slice(px.length));
    if (!m || !BASE_RE.test(m[1])) continue;
    const b = m[1];
    if (purged.has(b)) continue;
    const x = trash.get(b);
    if (x && role !== 'admin') continue; // la corbeille n'est visible que du propriétaire
    if (hidden.has(b)) continue;
    const item = { b, n: m[2], s: o.size, u: o.lastModified };
    if (x) item.x = x;
    // empreinte MD5 (ETag d'un envoi en une fois) : sert à repérer les doublons
    if (/^[a-f0-9]{32}$/.test(o.etag || '')) item.h = o.etag.slice(0, 16);
    if (hasThumb.has(b)) {
      const url = signer.presign('GET', `${px}t/${b}.jpg`, { query: cacheQuery });
      const i = url.indexOf('X-Amz-Signature=') + 16;
      item.t = url.slice(i);
      if (!thumb) {
        const [pre, suf] = url.slice(0, i).split(`${px}t/${b}.jpg`);
        thumb = { pre: pre + `${px}t/`, suf: '.jpg' + suf };
      }
    }
    if (hasPreview.has(b)) item.p = 1;
    if (hasLive.has(b)) item.lv = 1;
    if (edits[b] && hasThumb.has(b)) {
      // photo retouchée : lien de vignette différent à chaque retouche (sinon l'ancienne resterait en cache)
      item.e = edits[b].at;
      item.tu = signer.presign('GET', `${px}t/${b}.jpg`, { query: { ...cacheQuery, 'response-content-disposition': `inline; filename="r${Date.parse(edits[b].at) || 0}.jpg"` } });
    }
    items.push(item);
  }
  items.sort((x, y) => (x.b < y.b ? 1 : -1));
  const out = { role, thumb, items };
  if (ctx.acct) {
    const used = [...originals, ...thumbs, ...previews, ...lives].reduce((s, o) => s + o.size, 0);
    out.account = { ...publicAccount(ctx.acct), used, locked: !!ctx.locked };
  }
  send(res, 200, out);
});
