// Corbeille « Supprimés récemment » : supprimer un élément pose seulement un marqueur vide
// <px>x/<base> (sa date de dépôt = date de suppression). Rien n'est effacé pendant 30 jours ;
// ensuite l'élément est effacé pour de bon au prochain chargement de la photothèque.
import { listAll, del, putText } from './r2.js';
import { BASE_RE } from './http.js';

export const TRASH_DAYS = 30;

/** Map base → date de suppression (ms) pour l'espace `px`. */
export async function trashMap(px) {
  const out = new Map();
  for (const o of await listAll(`${px}x/`)) {
    const b = o.key.slice(px.length + 2);
    if (BASE_RE.test(b)) out.set(b, Date.parse(o.lastModified) || Date.now());
  }
  return out;
}

export const trashItem = (px, b) => putText(`${px}x/${b}`, '{}');
export const restoreItem = (px, b) => del(`${px}x/${b}`);

/** Efface définitivement un élément : original(aux), vignette, aperçu, métadonnées, vidéo animée, copies avant retouche, marqueur. */
export async function purgeItem(px, b, originals) {
  const keys = originals || (await listAll(`${px}o/${b}/`)).map((o) => o.key);
  await Promise.all([...keys.map((k) => del(k)), del(`${px}t/${b}.jpg`), del(`${px}p/${b}.jpg`), del(`${px}m/${b}.json`),
    del(`${px}v/${b}.mp4`), del(`${px}s/${b}.mp4`), del(`${px}k/${b}.jpg`), del(`${px}e/${b}/p.jpg`), del(`${px}e/${b}/t.jpg`)]);
  await del(`${px}x/${b}`);
}

/** Efface les éléments restés plus de 30 jours dans la corbeille (au plus `max` par appel). */
export async function purgeExpired(px, trash, max = 40) {
  const limit = Date.now() - TRASH_DAYS * 86400000;
  const old = [...trash].filter(([, d]) => d < limit).slice(0, max).map(([b]) => b);
  await Promise.all(old.map((b) => purgeItem(px, b).catch((e) => console.error('purge', b, e))));
  return old;
}
