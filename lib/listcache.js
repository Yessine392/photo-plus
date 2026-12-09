// Liste des fichiers d'un espace, gardée 2 minutes dans <px>state/list-cache.json.
// Lister un gros bucket demande plusieurs requêtes « LIST » (1 000 fichiers chacune, × 5 dossiers) : c'est
// lent, et c'est l'opération la plus chère (Cloudflare classe A ; chez Backblaze, seules 2 500 par jour
// sont gratuites). Une simple lecture du cache remplace tout ça quand rien n'a changé.
// Toute écriture passant par l'API efface le cache (lib/http.js), l'appareil qui envoie redemande ?fresh=1.
import { listAll, getText, putText, del } from './r2.js';

const TTL = 120 * 1000;
const FILE = (px) => `${px}state/list-cache.json`;
const slim = (l) => l.map((o) => [o.key, o.size, o.lastModified, o.etag]);
const fat = (l) => l.map(([key, size, lastModified, etag]) => ({ key, size, lastModified, etag }));

/** { o, t, p, v, x } : originaux, vignettes, aperçus, vidéos animées, marqueurs de corbeille. */
export async function listing(px, { fresh = false } = {}) {
  if (!fresh) {
    try {
      const c = JSON.parse((await getText(FILE(px))) || 'null');
      if (c && c.v === 1 && Date.now() - c.at < TTL) {
        return { o: fat(c.o), t: fat(c.t), p: fat(c.p), v: fat(c.vv), x: fat(c.x), cached: true };
      }
    } catch { /* cache absent ou illisible */ }
  }
  const [o, t, p, v, x] = await Promise.all(['o/', 't/', 'p/', 'v/', 'x/'].map((d) => listAll(px + d)));
  await putText(FILE(px), JSON.stringify({ v: 1, at: Date.now(), o: slim(o), t: slim(t), p: slim(p), vv: slim(v), x: slim(x) })).catch(() => {});
  return { o, t, p, v, x, cached: false };
}

export const invalidate = (px) => del(FILE(px)).catch(() => {});
