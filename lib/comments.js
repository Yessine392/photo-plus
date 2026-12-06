// Commentaires et réactions sur les photos, rangés dans un seul petit fichier <px>state/comments.json :
//   { "<base>": [ entrée, … ], … }
//   commentaire : { id, t (texte), at (date ISO), by? (prénom), guest? (1 = écrit par un invité) }
//   réaction    : { id, r (émoji), at, by?, guest? }
// Le serveur fait lui-même la lecture-modification-écriture (If-Match + nouvel essai), ce qui permet aux
// invités (lien consultation, album famille) d'ajouter un commentaire sans pouvoir toucher au reste.
import crypto from 'node:crypto';
import { getWithEtag, putText } from './r2.js';

export const FILE = 'state/comments.json';
export const EMOJIS = ['❤️', '😂', '😮', '👍', '😢', '🔥'];
const MAX_TEXT = 2000;
const MAX_PER_PHOTO = 300;
const MAX_FILE = 3 * 1024 * 1024;

export const clean = (s, n) => String(s || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, n);
const who = (e) => (e.guest ? `g:${String(e.by || '').toLowerCase()}` : 'owner');

export async function readComments(px) {
  const r = await getWithEtag(px + FILE);
  let data = {};
  try { data = r ? JSON.parse(r.text) || {} : {}; } catch { data = {}; }
  if (typeof data !== 'object' || Array.isArray(data)) data = {};
  return { data, etag: r ? r.etag : null };
}

async function mutate(px, fn) {
  for (let i = 0; i < 8; i++) {
    if (i) await new Promise((ok) => setTimeout(ok, 40 + Math.random() * 120 * i)); // petite attente aléatoire
    const { data, etag } = await readComments(px);
    const out = fn(data);
    if (out && out.error) return out;
    const body = JSON.stringify(data);
    if (body.length > MAX_FILE) return { error: 'Trop de commentaires enregistrés', status: 413 };
    try {
      await putText(px + FILE, body, etag ? { ifMatch: etag } : { ifNoneMatch: '*' });
      return { data, ...out };
    } catch (e) {
      if (e.status !== 412) throw e; // modifié ailleurs entre-temps : on relit et on recommence
    }
  }
  return { error: 'Conflit répété, réessaie dans un instant', status: 409 };
}

const newEntry = (fields, { by, guest }) => {
  const e = { id: crypto.randomBytes(6).toString('base64url'), ...fields, at: new Date().toISOString() };
  const name = clean(by, 40);
  if (name) e.by = name;
  if (guest) e.guest = 1;
  return e;
};

/** Ajoute un commentaire. → { comment, list } ou { error, status } */
export async function addComment(px, b, text, author) {
  const t = clean(text, MAX_TEXT);
  if (!t) return { error: 'Commentaire vide', status: 400 };
  if (author.guest && !clean(author.by, 40)) return { error: 'Prénom manquant', status: 400 };
  const c = newEntry({ t }, author);
  const r = await mutate(px, (d) => {
    const list = Array.isArray(d[b]) ? d[b] : [];
    if (list.length >= MAX_PER_PHOTO) return { error: 'Trop de commentaires sur cette photo', status: 413 };
    d[b] = [...list, c];
    return {};
  });
  return r.error ? r : { comment: c, list: r.data[b] };
}

/** Ajoute ou retire (si déjà mise) la réaction de cette personne. → { on, list } */
export async function toggleReaction(px, b, emoji, author) {
  if (!EMOJIS.includes(emoji)) return { error: 'Réaction inconnue', status: 400 };
  if (author.guest && !clean(author.by, 40)) return { error: 'Prénom manquant', status: 400 };
  const e = newEntry({ r: emoji }, author);
  let on = true;
  const r = await mutate(px, (d) => {
    const list = Array.isArray(d[b]) ? d[b] : [];
    const mine = list.find((x) => x.r === emoji && who(x) === who(e));
    if (mine) { on = false; d[b] = list.filter((x) => x !== mine); } else {
      if (list.length >= MAX_PER_PHOTO) return { error: 'Trop de réactions sur cette photo', status: 413 };
      d[b] = [...list, e];
    }
    if (!d[b].length) delete d[b];
    return {};
  });
  return r.error ? r : { on, entry: e, list: r.data[b] || [] };
}

export async function deleteEntry(px, b, id) {
  const r = await mutate(px, (d) => {
    const list = Array.isArray(d[b]) ? d[b] : [];
    const next = list.filter((c) => c.id !== id);
    if (next.length) d[b] = next; else delete d[b];
    return {};
  });
  return r.error ? r : { list: r.data[b] || [] };
}
