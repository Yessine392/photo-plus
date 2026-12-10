// Suivi des erreurs, gratuit et sans service extérieur : les erreurs du serveur (lib/http.js) et des navigateurs
// (public/errors.js → /api/errors) sont regroupées dans state/errors.json du bucket du site.
// Une erreur jamais vue (ou revenue après 7 jours) envoie une notification au propriétaire, au plus une par heure.
import crypto from 'node:crypto';
import { main } from './r2.js';
import { notifyOwner } from './push.js';

export const FILE = 'state/errors.json';
const MAX = 60; // sortes d'erreurs gardées (les plus récentes)
const QUIET = 3600e3; // au plus une alerte par heure
const AGAIN = 7 * 86400e3; // une erreur oubliée depuis 7 jours qui revient réveille l'alerte

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').slice(0, n);
// empreinte : même message au même endroit = même erreur (les nombres et identifiants changeants sont gommés)
const norm = (s) => String(s || '').replace(/\d{8}-\d{6}_[a-z0-9]{16}/g, '<b>').replace(/[0-9a-f]{12,}/gi, '<h>').replace(/\d+/g, 'N');
export const fingerprint = (e) => crypto.createHash('sha1').update(`${e.side}|${norm(e.message)}|${norm(e.where)}`).digest('hex').slice(0, 12);

export async function readErrors() {
  const r = await main.getWithEtag(FILE).catch(() => null);
  let data = null;
  try { data = r && JSON.parse(r.text); } catch { data = null; }
  return { data: data && Array.isArray(data.list) ? data : { list: [], lastAlert: 0 }, etag: r ? r.etag : null };
}

/**
 * Note une erreur. `e` = { side: 'serveur' | 'navigateur', message, where, stack?, url?, ua?, px? }.
 * Ne lance jamais d'exception (le suivi ne doit pas aggraver une panne). Renvoie true si une alerte est partie.
 */
export async function recordError(e, { site, notify = notifyOwner } = {}) {
  try {
    const entry = {
      side: e.side === 'navigateur' ? 'navigateur' : 'serveur',
      message: clip(e.message || 'Erreur', 300), where: clip(e.where, 200), stack: clip(e.stack, 1500),
      url: clip(e.url, 200), ua: clip(e.ua, 160), space: e.px ? 'ami' : 'propriétaire',
    };
    const id = fingerprint(entry);
    const now = Date.now();
    for (let i = 0; i < 4; i++) {
      const { data, etag } = await readErrors();
      const old = data.list.find((x) => x.id === id);
      const fresh = !old || now - Date.parse(old.last) > AGAIN;
      if (old) Object.assign(old, entry, { count: old.count + 1, last: new Date(now).toISOString() });
      else data.list.unshift({ id, ...entry, count: 1, first: new Date(now).toISOString(), last: new Date(now).toISOString() });
      data.list.sort((a, b) => (a.last < b.last ? 1 : -1));
      data.list = data.list.slice(0, MAX);
      const alert = fresh && now - (data.lastAlert || 0) > QUIET;
      if (alert) data.lastAlert = now;
      try {
        await main.putText(FILE, JSON.stringify(data), etag ? { ifMatch: etag } : { ifNoneMatch: '*' });
      } catch (err) {
        if (err.status === 412) continue; // écrit ailleurs entre-temps : on recommence
        throw err;
      }
      if (alert && site) {
        await notify('', {
          title: 'Photo + : erreur ⚠️',
          body: `${entry.side === 'serveur' ? 'Serveur' : 'Navigateur'} : ${entry.message.slice(0, 120)}`,
          url: `${site}/?erreurs=1`,
        }, site).catch(() => {});
      }
      return alert;
    }
  } catch (err) {
    console.warn('suivi des erreurs indisponible :', err.message);
  }
  return false;
}
