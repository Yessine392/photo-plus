import { handler, send } from '../lib/http.js';
import { putText, getText, del, makeSigner, main } from '../lib/r2.js';
import { readSubs, vapid } from '../lib/push.js';
import { stripeReady } from '../lib/stripe.js';

// « Vérifier mon installation » : ce que le serveur peut tester lui-même.
// La page fait ensuite ses propres essais (envoi direct vers le stockage, notifications, Raccourci…).
export default handler(async (req, res, role, ctx) => {
  const { px, acct } = ctx;
  const out = { owner: !acct, checks: {} };
  const c = out.checks;

  // 1. Stockage : écrire, relire, effacer un petit fichier
  const t0 = Date.now();
  try {
    const key = `${px}state/check-${Date.now()}.txt`;
    await putText(key, 'ok', { contentType: 'text/plain' });
    const back = await getText(key);
    await del(key);
    c.storage = { ok: back === 'ok', ms: Date.now() - t0, where: acct && acct.storage ? 'Backblaze' : 'Cloudflare R2' };
  } catch (e) { c.storage = { ok: false, error: e.message }; }
  // lien d'envoi direct : la page vérifie que le stockage accepte les envois depuis ce site (CORS)
  c.corsUrl = makeSigner({ expires: 600 }).presign('PUT', `${px}state/cors-check.txt`);

  // 2. Notifications
  try {
    const [{ subs }] = await Promise.all([readSubs(px), vapid()]);
    c.push = { ok: true, devices: subs.length };
  } catch (e) { c.push = { ok: false, error: e.message }; }

  if (!acct) {
    // 3. Réglages Vercel du propriétaire
    c.env = {
      viewKey: !!process.env.VIEW_KEY,
      accountSecret: !!process.env.ACCOUNT_SECRET,
      cronSecret: !!process.env.CRON_SECRET,
      stripe: stripeReady(),
      signupOpen: process.env.SIGNUP_OPEN !== '0',
    };
    // 4. Tâche du matin (Ce jour-là, alertes, fin d'abonnement)
    try {
      const st = JSON.parse((await main.getText('state/daily.json').catch(() => null)) || '{}') || {};
      c.daily = { last: st.last || null, ran: st.ran || null };
    } catch { c.daily = { last: null }; }
    // 5. Copie de secours chiffrée (GitHub Actions)
    try {
      const bk = JSON.parse((await main.getText('state/backup.json').catch(() => null)) || 'null');
      c.backup = bk ? { at: bk.at || null, lastOk: bk.lastOk || null, ok: bk.ok !== false } : null;
    } catch { c.backup = null; }
  } else {
    c.account = { storage: !!acct.storage, b2used: acct.b2used ?? null, capFree: acct.capFree !== false, locked: !!ctx.locked };
  }
  send(res, 200, out);
}, { need: 'admin' });
