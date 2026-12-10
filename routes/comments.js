import { handler, send, readJson, BASE_RE } from '../lib/http.js';
import { readComments, addComment, toggleReaction, deleteEntry, clean } from '../lib/comments.js';
import { notifyOwner } from '../lib/push.js';
import { siteUrl } from '../lib/site.js';
import { forbiddenFor } from '../lib/trash.js';

// Commentaires et réactions (voir lib/comments.js).
//  GET                              → { data }
//  POST { b, text, by? }            → ajoute un commentaire
//  POST { b, emoji, by? }           → ajoute / retire ma réaction
//  DELETE { b, id }                 → supprime (propriétaire uniquement)
// Avec le lien « consultation », on commente en invité (prénom obligatoire) et le propriétaire est prévenu.
export function guestMessage(entry, b, site) {
  const name = entry.by || 'Quelqu’un';
  return entry.r
    ? { title: 'Photo +', body: `${name} a réagi ${entry.r} à une photo`, url: `${site}/?photo=${b}` }
    : { title: `${name} a commenté une photo`, body: entry.t.slice(0, 180), url: `${site}/?photo=${b}` };
}

export default handler(async (req, res, role, { px }) => {
  if (req.method === 'GET') {
    const { data } = await readComments(px);
    const no = await forbiddenFor(role, px);
    if (no) for (const b of Object.keys(data)) if (no.has(b)) delete data[b];
    return send(res, 200, { data });
  }
  const body = await readJson(req);
  const b = String(body.b || '');
  if (!BASE_RE.test(b)) return send(res, 400, { error: 'Photo inconnue' });
  const no = await forbiddenFor(role, px, { withTrash: true });
  if (no && no.has(b)) return send(res, 404, { error: 'Photo inconnue' });
  const guest = role !== 'admin';
  const author = { by: clean(body.by, 40), guest };

  if (req.method === 'POST') {
    const r = body.emoji !== undefined
      ? await toggleReaction(px, b, String(body.emoji), author)
      : await addComment(px, b, body.text, author);
    if (r.error) return send(res, r.status, { error: r.error });
    const entry = r.comment || (r.on && r.entry);
    if (guest && entry) await notifyOwner(px, guestMessage(entry, b, siteUrl(req)), siteUrl(req));
    return send(res, 200, r);
  }

  if (guest) return send(res, 403, { error: 'Seul le propriétaire peut supprimer un commentaire' });
  const r = await deleteEntry(px, b, String(body.id || ''));
  if (r.error) return send(res, r.status, { error: r.error });
  send(res, 200, r);
}, { methods: ['GET', 'POST', 'DELETE'] });
