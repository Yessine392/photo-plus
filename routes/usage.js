import { handler, send } from '../lib/http.js';
import { listAll } from '../lib/r2.js';

// Espace utilisé, par catégorie, par année de prise de vue et par mois d'ajout, plus une estimation du coût.
// Tarifs publics (vérifiés le 6 décembre 2026) :
//  Cloudflare R2 : 0,015 $ par Go et par mois, 10 Go gratuits ; sortie de données gratuite.
//  Backblaze B2 (copie de secours) : 6,95 $ par To et par mois, 10 Go gratuits.
const PRICES = { r2PerGB: 0.015, r2Free: 10, b2PerGB: 0.00695, b2Free: 10, usdToEur: 0.86, checked: '2026-12-06' };
const VIDEO = /\.(mov|mp4|m4v|3gp|webm|avi|mkv)$/i;

export default handler(async (req, res, role, { px, owner }) => {
  const all = await listAll(px);
  const cat = { photos: 0, videos: 0, nPhotos: 0, nVideos: 0, derived: 0, trash: 0, other: 0, subscribers: 0, nSubscribers: 0 };
  const byYear = {};
  const byMonth = {};
  const trashed = new Set();
  for (const o of all) { const k = o.key.slice(px.length); if (k.startsWith('x/')) trashed.add(k.slice(2)); }
  const subs = new Set();
  for (const o of all) {
    const k = o.key.slice(px.length);
    const top = k.slice(0, k.indexOf('/') + 1);
    if (top === 'o/') {
      const m = /^o\/([^/]+)\/(.+)$/.exec(k);
      if (!m) { cat.other += o.size; continue; }
      if (trashed.has(m[1])) { cat.trash += o.size; continue; }
      if (VIDEO.test(m[2])) { cat.videos += o.size; cat.nVideos++; } else { cat.photos += o.size; cat.nPhotos++; }
      const y = m[1].slice(0, 4) === '0000' ? 'Sans date' : m[1].slice(0, 4);
      byYear[y] = (byYear[y] || 0) + o.size;
      if (o.lastModified) { const mo = o.lastModified.slice(0, 7); byMonth[mo] = (byMonth[mo] || 0) + o.size; }
    } else if (['t/', 'p/', 'v/', 'e/', 'm/'].includes(top)) cat.derived += o.size;
    else if (owner && top === 'u/') { cat.subscribers += o.size; subs.add(k.split('/')[1]); }
    else cat.other += o.size;
  }
  cat.nSubscribers = subs.size;
  const total = all.reduce((s, o) => s + o.size, 0);
  // 12 derniers mois, y compris les mois sans ajout
  const months = [];
  const d = new Date();
  d.setUTCDate(1);
  for (let i = 11; i >= 0; i--) {
    const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    const k = x.toISOString().slice(0, 7);
    months.push({ month: k, bytes: byMonth[k] || 0 });
  }
  const out = { total, cat, byYear, months, objects: all.length };
  if (owner) {
    const gb = total / 1e9;
    const r2 = Math.max(0, gb - PRICES.r2Free) * PRICES.r2PerGB;
    const b2 = Math.max(0, gb - PRICES.b2Free) * PRICES.b2PerGB;
    const avgMonthly = months.slice(-6).reduce((s, m) => s + m.bytes, 0) / 6;
    out.cost = { r2, b2, totalUsd: r2 + b2, totalEur: (r2 + b2) * PRICES.usdToEur, avgMonthlyAdd: avgMonthly, prices: PRICES };
  }
  send(res, 200, out);
}, { need: 'admin' });
