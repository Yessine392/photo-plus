import crypto from 'node:crypto';
import { send } from '../lib/http.js';
import { main } from '../lib/r2.js';
import { notifyOwner } from '../lib/push.js';
import { siteUrl } from '../lib/site.js';
import { BASE_RE } from '../lib/http.js';
import { runRetention } from '../lib/retention.js';
import { recordError } from '../lib/monitor.js';
import { checkIntegrity, saveReport, lastReport, KINDS } from '../lib/integrity.js';

/**
 * Tâche quotidienne (Vercel Cron, chaque matin, voir vercel.json) pour l'espace du propriétaire :
 *  - « Ce jour-là » : une notification s'il y a des photos prises le même jour les années passées ;
 *  - alerte si la copie de secours de la nuit n'a pas marché (voir routes/backup.js) ;
 *  - fin d'abonnement : rappels puis effacement 30 jours après (lib/retention.js).
 * Sans danger si quelqu'un l'appelle : au plus une fois par jour. Avec CRON_SECRET (variable Vercel),
 * seul Vercel peut l'appeler.
 */
const FILE = 'state/daily.json';
const parisDay = (d = new Date()) => new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

export async function onThisDay(today = parisDay()) {
  const [y, m, d] = today.split('-');
  const [origs, trash, libTxt] = await Promise.all([main.listAll('o/'), main.listAll('x/'), main.getText('state/library.json').catch(() => null)]);
  let lib = {};
  try { lib = JSON.parse(libTxt || '{}') || {}; } catch { lib = {}; }
  const gone = new Set([...trash.map((o) => o.key.slice(2)), ...(lib.hidden || [])]);
  const fix = lib.fix || {};
  const years = new Map();
  const seen = new Set();
  // Live Photos : la vidéo (IMG_1.MOV) va avec sa photo (IMG_1.HEIC) prise à la même seconde, on ne compte que la photo
  const stem = (k) => k.slice(k.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '').toLowerCase();
  const photos = new Set(origs.filter((o) => !/\.(mov|mp4)$/i.test(o.key)).map((o) => o.key.split('/')[1].slice(0, 15) + stem(o.key)));
  for (const o of origs) {
    const b = o.key.split('/')[1];
    if (!BASE_RE.test(b) || seen.has(b) || gone.has(b)) continue;
    seen.add(b);
    if (/\.(mov|mp4)$/i.test(o.key) && photos.has(b.slice(0, 15) + stem(o.key))) continue;
    const f = fix[b] && fix[b].d;
    const stamp = f ? f.replace(/\D/g, '').slice(0, 8) : b.slice(0, 8);
    if (stamp.slice(4, 8) !== `${m}${d}` || stamp.slice(0, 4) >= y || stamp.startsWith('0000')) continue;
    years.set(stamp.slice(0, 4), (years.get(stamp.slice(0, 4)) || 0) + 1);
  }
  const count = [...years.values()].reduce((s, n) => s + n, 0);
  return { count, years: [...years.keys()].sort().reverse(), label: `${+d} ${MONTHS[+m - 1]}` };
}

export default async function daily(req, res) {
  try {
    const secret = process.env.CRON_SECRET;
    const auth = String(req.headers.authorization || '');
    if (secret && !same(auth, `Bearer ${secret}`)) return send(res, 401, { error: 'Réservé à la tâche planifiée' });
    const today = parisDay();
    let st = {};
    try { st = JSON.parse((await main.getText(FILE).catch(() => null)) || '{}') || {}; } catch { st = {}; }
    if (st.last === today) return send(res, 200, { done: 'déjà fait aujourd’hui' });
    st.last = today;
    await main.putText(FILE, JSON.stringify(st));
    const site = siteUrl(req);
    const out = { day: today };

    const otd = await onThisDay(today);
    out.onThisDay = otd.count;
    if (otd.count) {
      const yrs = otd.years.slice(0, 3).join(', ') + (otd.years.length > 3 ? '…' : '');
      out.sent = await notifyOwner('', {
        title: 'Ce jour-là 📅',
        body: `${otd.count} souvenir${otd.count > 1 ? 's' : ''} du ${otd.label} (${yrs})`,
        url: `${site}/?souvenir=ce-jour-la`,
      }, site, (s) => s.daily !== false);
    }

    // copie de secours : rien depuis 2 jours, ou échec la nuit dernière
    const bk = JSON.parse((await main.getText('state/backup.json').catch(() => null)) || 'null');
    if (bk && bk.at) {
      const lastOk = Date.parse(bk.lastOk || 0) || 0;
      const stale = Date.now() - lastOk > 50 * 3600 * 1000;
      if (stale && st.backupAlert !== today) {
        st.backupAlert = today;
        await main.putText(FILE, JSON.stringify(st));
        const since = lastOk ? `depuis le ${new Date(lastOk).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long' })}` : 'encore jamais';
        out.backupAlert = await notifyOwner('', { title: 'Copie de secours ⚠️', body: `La copie de secours n’a pas réussi ${since}. Touche pour voir.`, url: `${site}/?sauvegarde=1` }, site);
      }
    }
    try {
      out.retention = await runRetention(site);
    } catch (e) { console.error('retention', e); out.retention = { error: e.message }; }
    // contrôle d'intégrité de l'espace du propriétaire, une fois par semaine (lundi) : alerte si un original est en danger
    if (new Date(`${today}T12:00:00Z`).getUTCDay() === 1 || process.env.INTEGRITY_DAILY === '1') {
      try {
        const prev = await lastReport('');
        const r = await checkIntegrity('', { budget: 20000 });
        await saveReport('', r);
        const bad = (x) => Object.entries((x && x.counts) || {}).reduce((n, [k, v]) => n + (KINDS[k] && KINDS[k].level === 'bad' ? v : 0), 0);
        out.integrity = { level: r.level, originals: r.originals, bad: bad(r) };
        if (bad(r) > bad(prev)) {
          out.integrityAlert = await notifyOwner('', { title: 'Photo + : fichier en danger ⚠️', body: `${bad(r)} original(aux) ne correspondent plus à ce qui a été envoyé. Touche pour voir.`, url: `${site}/?integrite=1` }, site);
        }
      } catch (e) { console.error('intégrité', e); out.integrity = { error: e.message }; }
    }
    st.ran = { at: new Date().toISOString(), retention: out.retention, integrity: out.integrity };
    await main.putText(FILE, JSON.stringify(st)).catch(() => {});
    send(res, 200, out);
  } catch (e) {
    console.error(e);
    await recordError({ side: 'serveur', message: e.message || String(e), stack: e.stack, where: 'tâche du matin (/api/daily)' }, { site: siteUrl(req) });
    send(res, 500, { error: String(e.message || e) });
  }
}
