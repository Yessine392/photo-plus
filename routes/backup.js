import crypto from 'node:crypto';
import { handler, send, readJson } from '../lib/http.js';
import { main } from '../lib/r2.js';
import { notifyOwner } from '../lib/push.js';
import { siteUrl } from '../lib/site.js';

/**
 * Santé de la copie de secours (workflow GitHub « Copie de secours », .github/workflows/backup.yml).
 *  GET  (propriétaire)                         → { report, token, configured }
 *  POST (workflow, Authorization: Bearer <jeton de rapport>) { ok, files, bytes, seconds, error, run }
 *       { kind: 'restore', ok, files, sample, bytes, error, run } : test de restauration (restore-check.yml)
 * Le jeton de rapport ne sert qu'à écrire ce compte rendu : il ne donne accès à aucune photo.
 */
const FILE = 'state/backup.json';
export const reportToken = () => crypto.createHmac('sha256', process.env.ACCOUNT_SECRET || process.env.ADMIN_KEY || '')
  .update('photoplus-backup-report').digest('base64url').slice(0, 32);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : null);

async function report(req, res) {
  try {
    const auth = String(req.headers.authorization || '');
    if (!process.env.ADMIN_KEY || !same(auth, `Bearer ${reportToken()}`)) {
      await new Promise((ok) => setTimeout(ok, 500));
      return send(res, 401, { error: 'Jeton de rapport invalide' });
    }
    const body = await readJson(req);
    const prev = JSON.parse((await main.getText(FILE).catch(() => null)) || '{}') || {};
    const now = new Date().toISOString();
    const ok = body.ok === true;
    const run = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(body.run || '') ? body.run : null;
    if (body.kind === 'restore') {
      // test de restauration (restore-check.yml) : gardé à part, la copie de la nuit n'est pas touchée
      const restore = {
        at: now, ok, files: num(body.files), sample: num(body.sample), bytes: num(body.bytes),
        error: ok ? null : String(body.error || 'échec').slice(0, 300), run, lastOk: ok ? now : (prev.restore && prev.restore.lastOk) || null,
      };
      await main.putText(FILE, JSON.stringify({ ...prev, restore }));
      if (!ok) {
        const site = siteUrl(req);
        await notifyOwner('', { title: 'Test de restauration ⚠️', body: `La copie de secours n’a pas pu être restaurée : ${restore.error}`.slice(0, 180), url: `${site}/?sauvegarde=1` }, site);
      }
      return send(res, 200, { ok: true });
    }
    const r = {
      at: now, ok,
      files: num(body.files), bytes: num(body.bytes), seconds: num(body.seconds),
      error: ok ? null : String(body.error || 'échec').slice(0, 300),
      run,
      lastOk: ok ? now : prev.lastOk || null,
      history: [{ at: now, ok }, ...(prev.history || [])].slice(0, 30),
      restore: prev.restore || null,
    };
    await main.putText(FILE, JSON.stringify(r));
    if (!ok) {
      const site = siteUrl(req);
      await notifyOwner('', { title: 'Copie de secours ⚠️', body: 'La copie de secours de cette nuit a échoué. Touche pour voir.', url: `${site}/?sauvegarde=1` }, site);
    }
    send(res, 200, { ok: true });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}

const status = handler(async (req, res, role, ctx) => {
  if (ctx.acct) return send(res, 404, { error: 'Réservé au propriétaire du site' });
  const report = JSON.parse((await main.getText(FILE).catch(() => null)) || 'null');
  send(res, 200, { report, token: reportToken() });
}, { need: 'admin' });

export default function backup(req, res) {
  return req.method === 'POST' ? report(req, res) : status(req, res);
}
