import { handler, send, BASE_RE } from '../lib/http.js';
import { listAll, makeSigner } from '../lib/r2.js';
import { publicAccount } from '../lib/accounts.js';

// Les vignettes sont signées avec une date arrondie au jour : l'URL reste identique
// toute la journée, donc le navigateur peut les garder en cache.
const WEEK = 7 * 24 * 3600;

export default handler(async (req, res, role, ctx) => {
  const { px } = ctx;
  const [originals, thumbs, previews] = await Promise.all([listAll(`${px}o/`), listAll(`${px}t/`), listAll(`${px}p/`)]);
  const hasThumb = new Set(thumbs.map((o) => o.key.slice(px.length + 2, -4)));
  const hasPreview = new Set(previews.map((o) => o.key.slice(px.length + 2, -4)));

  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const signer = makeSigner({ date: day, expires: WEEK });
  const cacheQuery = { 'response-cache-control': `private, max-age=${WEEK}, immutable` };

  let thumb = null;
  const items = [];
  for (const o of originals) {
    const m = /^o\/([^/]+)\/(.+)$/.exec(o.key.slice(px.length));
    if (!m || !BASE_RE.test(m[1])) continue;
    const b = m[1];
    const item = { b, n: m[2], s: o.size, u: o.lastModified };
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
    items.push(item);
  }
  items.sort((x, y) => (x.b < y.b ? 1 : -1));
  const out = { role, thumb, items };
  if (ctx.acct) {
    const used = [...originals, ...thumbs, ...previews].reduce((s, o) => s + o.size, 0);
    out.account = { ...publicAccount(ctx.acct), used, locked: !!ctx.locked };
  }
  send(res, 200, out);
});
