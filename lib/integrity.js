// Contrôle d'intégrité d'un espace : chaque original a-t-il sa vignette et ses métadonnées, sa taille et son
// empreinte MD5 sont-elles celles notées au moment de l'envoi, reste-t-il des fichiers orphelins ou des envois
// abandonnés qui prennent de la place ? Rien n'est modifié ici (voir routes/integrity.js pour les réparations).
import { listAll, getText, putText } from './r2.js';
import { BASE_RE } from './http.js';
import { listing } from './listcache.js';
import { listUploads } from './multipart.js';
import { metaIndex } from '../routes/meta.js';

const VIDEO = /\.(mov|mp4|m4v|3gp|webm|avi|mkv|mts)$/i;
const CAP = 200; // éléments détaillés par sorte de problème (le compte, lui, est complet)
export const STALE_UPLOAD_DAYS = 3;

/** Sortes de problèmes : niveau 'bad' (fichier en danger), 'warn' (à réparer), 'info' (place perdue). */
export const KINDS = {
  empty: { level: 'bad', label: 'Original vide (0 octet)' },
  size: { level: 'bad', label: 'Taille différente de celle envoyée' },
  hash: { level: 'bad', label: 'Contenu différent de celui envoyé (empreinte MD5)' },
  badMeta: { level: 'warn', label: 'Métadonnées illisibles' },
  noMeta: { level: 'warn', label: 'Sans métadonnées' },
  noThumb: { level: 'warn', label: 'Sans vignette' },
  orphans: { level: 'info', label: 'Fichiers orphelins (vignette, aperçu… sans original)' },
  uploads: { level: 'info', label: 'Envois en morceaux abandonnés' },
};

export async function checkIntegrity(px, { now = Date.now(), budget = 30000 } = {}) {
  const [L, meta, others, uploads] = await Promise.all([
    listing(px, { fresh: true }), metaIndex(px, { budget }), listAll(`${px}e/`),
    listUploads(`${px}o/`).catch((e) => ({ error: e.message })),
  ]);
  const problems = Object.fromEntries(Object.keys(KINDS).map((k) => [k, { count: 0, items: [] }]));
  const add = (kind, item) => { const p = problems[kind]; p.count++; if (p.items.length < CAP) p.items.push(item); };
  const baseOf = (dir, key, end) => key.slice(px.length + dir.length + 1, end ? -end : undefined);

  const originals = new Map(); // base → [{ key, size, etag }]
  let bytes = 0;
  for (const o of L.o) {
    const m = /^o\/([^/]+)\/(.+)$/.exec(o.key.slice(px.length));
    if (!m || !BASE_RE.test(m[1])) continue;
    if (!originals.has(m[1])) originals.set(m[1], []);
    originals.get(m[1]).push({ ...o, name: m[2] });
    bytes += o.size;
  }
  const thumbs = new Set(L.t.map((o) => baseOf('t', o.key, 4)));
  const metas = meta.metas;
  let verified = 0;
  for (const [b, list] of originals) {
    const o = list[0];
    const it = { b, n: o.name, s: o.size };
    if (o.size === 0) add('empty', it);
    const d = meta.index[b];
    if (!metas.has(b)) add('noMeta', it);
    else if (meta.bad.has(b)) add('badMeta', it);
    // vignette : les formats que les navigateurs ne savent pas lire (RAW…) peuvent légitimement ne pas en avoir
    if (!thumbs.has(b)) add('noThumb', { ...it, video: VIDEO.test(o.name) });
    if (d && d.z && o.size !== d.z) add('size', { ...it, expected: d.z });
    // l'ETag d'un envoi en une fois est le MD5 du fichier : comparé à celui calculé par le téléphone avant l'envoi
    else if (d && d.k && /^[a-f0-9]{32}$/.test(o.etag || '')) {
      if (o.etag !== d.k) add('hash', { ...it, expected: d.k, got: o.etag });
      else verified++;
    }
  }
  // orphelins : dérivés dont l'original n'existe plus
  const dirs = [['t', L.t, 4], ['p', L.p, 4], ['v', L.v, 4], ['x', L.x, 0]];
  for (const [dir, list, end] of dirs) {
    for (const o of list) {
      const b = baseOf(dir, o.key, end);
      if (BASE_RE.test(b) && !originals.has(b)) add('orphans', { key: o.key.slice(px.length), s: o.size });
    }
  }
  for (const b of metas.keys()) if (!originals.has(b)) add('orphans', { key: `m/${b}.json`, s: 0 });
  for (const o of others) {
    const b = o.key.slice(px.length + 2).split('/')[0];
    if (BASE_RE.test(b) && !originals.has(b)) add('orphans', { key: o.key.slice(px.length), s: o.size });
  }
  // envois en morceaux jamais terminés (au-delà de quelques jours, ils ne reprendront plus)
  if (Array.isArray(uploads)) {
    for (const u of uploads) {
      if (now - Date.parse(u.started || 0) > STALE_UPLOAD_DAYS * 86400e3) add('uploads', { key: u.key.slice(px.length), uploadId: u.uploadId, started: u.started });
    }
  }
  const counts = Object.fromEntries(Object.entries(problems).map(([k, v]) => [k, v.count]));
  const level = Object.entries(counts).some(([k, n]) => n && KINDS[k].level === 'bad') ? 'bad'
    : Object.entries(counts).some(([k, n]) => n && KINDS[k].level === 'warn') ? 'warn' : 'ok';
  return {
    at: new Date(now).toISOString(), level, originals: originals.size, bytes, verified,
    pending: meta.pending, counts, problems, uploadsError: uploads.error || null,
  };
}

/** Dernier compte rendu, gardé pour la page « Vérifier mon installation » et l'alerte du matin. */
export const REPORT = (px) => `${px}state/integrity.json`;
export async function saveReport(px, r) {
  const slim = { ...r, problems: Object.fromEntries(Object.entries(r.problems).map(([k, v]) => [k, { count: v.count, items: v.items.slice(0, 20) }])) };
  await putText(REPORT(px), JSON.stringify(slim)).catch((e) => console.warn('intégrité', e.message));
}
export async function lastReport(px) {
  try { return JSON.parse((await getText(REPORT(px))) || 'null'); } catch { return null; }
}
