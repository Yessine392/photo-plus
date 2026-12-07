import { handler, send, readJson } from '../lib/http.js';
import { vapid, updateSubs, readSubs, validSub, sendPush } from '../lib/push.js';
import { siteUrl } from '../lib/site.js';

// Notifications sur les appareils du propriétaire.
//  GET                         → { publicKey, count }
//  POST { sub }                → enregistre cet appareil
//  POST { sub, test: true }    → envoie une notification d'essai à cet appareil
//  POST { sub, daily: bool }   → « Ce jour-là » chaque matin sur cet appareil (oui par défaut)
//  DELETE { endpoint }         → désinscrit cet appareil
export default handler(async (req, res, role, { px }) => {
  if (req.method === 'GET') {
    const [v, { subs }] = await Promise.all([vapid(), readSubs(px)]);
    const ep = new URL(req.url, 'http://x').searchParams.get('endpoint');
    const mine = ep && subs.find((s) => s.endpoint === ep);
    return send(res, 200, { publicKey: v.publicKey, count: subs.length, daily: mine ? mine.daily !== false : null });
  }
  const body = await readJson(req);
  if (req.method === 'DELETE') {
    const ep = String(body.endpoint || '');
    const subs = await updateSubs(px, (l) => l.filter((s) => s.endpoint !== ep));
    return send(res, 200, { count: subs.length });
  }
  const sub = body.sub;
  if (!validSub(sub)) return send(res, 400, { error: 'Abonnement invalide' });
  const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, at: new Date().toISOString(), ua: String(body.device || '').slice(0, 60) };
  const subs = await updateSubs(px, (l) => {
    const prev = l.find((s) => s.endpoint === clean.endpoint);
    clean.daily = typeof body.daily === 'boolean' ? body.daily : prev ? prev.daily !== false : true;
    if (!body.device && prev && prev.ua) clean.ua = prev.ua;
    return [...l.filter((s) => s.endpoint !== clean.endpoint), clean];
  });
  if (body.test) {
    const st = await sendPush(clean, { title: 'Photo +', body: 'Les notifications fonctionnent sur cet appareil ✓', url: `${siteUrl(req)}/` }, siteUrl(req));
    if (st < 200 || st >= 300) return send(res, 502, { error: `Le service de notification a répondu ${st}` });
  }
  send(res, 200, { count: subs.length });
}, { need: 'admin', methods: ['GET', 'POST', 'DELETE'] });
