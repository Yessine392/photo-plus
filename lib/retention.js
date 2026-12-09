// Fin d'abonnement : l'espace reste en lecture seule 30 jours (CGV art. 4) pour que l'abonné télécharge
// ses originaux, puis il est effacé du bucket du site. Lancé chaque matin par la tâche planifiée (/api/daily).
//  - J-7 et J-1 : notification sur les appareils de l'abonné (s'il les a activées) + bandeau dans son espace ;
//  - J0 : effacement de tout ce qui est rangé sous u/<uid>/ (sauf s'il a rebranché un abonnement entre-temps).
// Un ami qui a son propre stockage Backblaze n'est jamais concerné : ses photos sont chez lui.
import { main } from './r2.js';
import { listAccounts, updateAccount, isActive } from './accounts.js';
import { notifyOwner } from './push.js';

export const GRACE_DAYS = 30;
const DAY = 86400000;

/** Date d'effacement prévue (ISO) pour ce compte, ou null s'il n'est pas concerné. */
export function purgeDate(a) {
  if (!a || !a.endedAt || a.storage || a.purgedAt) return null;
  if (isActive(a) && a.plan !== 'free') return null; // abonnement repris
  return new Date(Date.parse(a.endedAt) + GRACE_DAYS * DAY).toISOString();
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k]); }
  }));
}

/** Efface jusqu'à `max` objets de l'espace ; retourne true quand il est vide. */
async function wipe(px, deadline, max = 4000) {
  const objs = (await main.listAll(px)).slice(0, max);
  await pool(objs, 16, async (o) => { if (Date.now() < deadline) await main.del(o.key).catch(() => {}); });
  return (await main.listAll(px)).length === 0;
}

export async function runRetention(site, { now = Date.now(), deadline = now + 40000 } = {}) {
  const out = { reminded: 0, purged: 0, pending: 0 };
  const accounts = await listAccounts();
  for (const a of accounts) {
    const when = purgeDate(a);
    if (!when) continue;
    const px = `u/${a.uid}/`;
    // espace gratuit revenu à son quota : on n'efface que s'il dépasse ce qui lui est offert
    if (a.plan === 'free' && isActive(a)) {
      const used = await main.listAll(px).then((l) => l.reduce((s, o) => s + o.size, 0)).catch(() => 0);
      if (used <= (a.quota || 0)) continue;
    }
    const left = Math.ceil((Date.parse(when) - now) / DAY);
    if (left > 0) {
      const step = left <= 1 ? 'j1' : left <= 7 ? 'j7' : null;
      if (step && a.reminded !== step) {
        const d = new Date(when).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long' });
        await notifyOwner(px, {
          title: 'Photo + : pense à récupérer tes photos',
          body: `Ton abonnement est terminé. Ton espace sera effacé le ${d}. Télécharge tes originaux (menu ⋯ → Exporter) ou reprends l’abonnement.`,
          url: `${site}/`,
        }, site);
        await updateAccount(a.uid, { reminded: step });
        out.reminded++;
      }
      continue;
    }
    if (Date.now() > deadline) { out.pending++; continue; }
    const done = await wipe(px, deadline);
    if (done) {
      await updateAccount(a.uid, { purgedAt: new Date(now).toISOString() });
      out.purged++;
    } else out.pending++;
  }
  return out;
}

