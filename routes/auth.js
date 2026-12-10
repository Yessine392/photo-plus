import { send, readJson, handler, authOf } from '../lib/http.js';
import { siteUrl } from '../lib/site.js';
import { accountForUid } from '../lib/accounts.js';
import {
  authSecret, createSession, listSessions, revokeSession, revokeAll, publicSession, settings, updateSettings, codesLeft,
  newRecoveryCodes, parseRecoveryCode, useRecoveryCode, newPairing, usePairing, savePasskey, getPasskey, listPasskeys,
  deletePasskey, publicPasskey, SUBJECT_RE,
} from '../lib/auth.js';
import { newChallenge, checkChallenge, verifyRegistration, verifyAssertion, fromB64u } from '../lib/webauthn.js';
import { blocked, hit, memLimited, ipTag, tooMany } from '../lib/ratelimit.js';

// Connexion et appareils.
// Sans être connecté :
//  POST { action: 'exchange', key, device? }      → { token, role }  lien secret (ou lien d'appairage pa_…) échangé contre une session
//  POST { action: 'login-options' }               → { challenge, rpId }
//  POST { action: 'login', credential, device? }  → { token, role }  passkey (Face ID, Touch ID, empreinte…)
//  POST { action: 'recover', code, device? }      → { token, role }  code de secours (usage unique)
// Connecté :
//  GET                                            → { sessions, passkeys, link, codesLeft, … }
//  POST { action: 'register-options' } / { action: 'register', credential, name }   → ajoute une passkey
//  POST { action: 'passkey-rename', id, name } / { action: 'passkey-delete', id }
//  POST { action: 'revoke', id, subject? } / { action: 'revoke-others' } / { action: 'logout' }
//  POST { action: 'codes' }                       → { codes } (10 codes, montrés une seule fois)
//  POST { action: 'link', on }                    → autorise / coupe la connexion par lien secret
//  POST { action: 'pair' }                        → { link } valable 10 minutes, une fois : connecter un autre appareil
//  POST { action: 'token', name }                 → { token } jeton sans expiration pour le Raccourci iPhone (révocable)
const PUBLIC = new Set(['exchange', 'login-options', 'login', 'recover']);

function rp(req) {
  const site = siteUrl(req);
  const u = new URL(site);
  const origins = [u.origin];
  if (process.env.SITE_URL) origins.push(new URL(process.env.SITE_URL).origin);
  return { rpId: u.hostname, origins: [...new Set(origins)] };
}
const cleanName = (s) => String(s || '').normalize('NFC').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);

async function sessionReply(req, res, { subject, role, via, device }) {
  const { token, session } = await createSession(req, { subject, role, via, device });
  send(res, 200, { token, role, subject, session: publicSession(session, session.id) });
}

export default async function auth(req, res) {
  try {
    let body = {};
    if (req.method === 'POST') { body = await readJson(req); req.body = body; }
    if (req.method === 'POST' && PUBLIC.has(body.action)) return await publicAction(req, res, body);
    return await privateRoute(req, res);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}

async function publicAction(req, res, body) {
  if (!process.env.ADMIN_KEY) return send(res, 500, { error: 'ADMIN_KEY non configurée sur le serveur' });
  if (body.action === 'login-options') {
    if (memLimited('lo:' + ipTag(req), 60, 60000)) return tooMany(res, send);
    return send(res, 200, { challenge: newChallenge(authSecret(), 'login'), rpId: rp(req).rpId });
  }
  if (body.action === 'exchange') {
    if (await blocked('authfail', req)) return tooMany(res, send);
    const key = String(body.key || '').trim();
    if (key.startsWith('pa_')) {
      const p = await usePairing(key);
      if (!p) { await hit('authfail', req); return send(res, 401, { error: 'Ce lien de connexion a expiré ou a déjà servi. Crée-en un nouveau depuis un appareil connecté.' }); }
      return sessionReply(req, res, { subject: p.subject, role: p.role, via: 'pair', device: body.device });
    }
    const ctx = await authOf({ headers: { ...req.headers, authorization: `Bearer ${key}` } });
    if (!ctx || ctx.denied || ctx.session) {
      await hit('authfail', req);
      await new Promise((ok) => setTimeout(ok, 500));
      return send(res, 401, { error: ctx && ctx.denied ? ctx.denied : 'Ce lien n’est pas (ou plus) valide.', linkOff: !!(ctx && ctx.denied) });
    }
    const role = ctx.acct ? 'admin' : ctx.role; // un abonné inactif garde la main sur son compte ; l'accès suit son abonnement
    return sessionReply(req, res, { subject: ctx.subject, role, via: 'link', device: body.device });
  }
  if (body.action === 'recover') {
    if (await blocked('recover', req)) return tooMany(res, send);
    const p = parseRecoveryCode(body.code);
    const ok = p && SUBJECT_RE.test(p.subject) && p.subject !== 'view' && (await useRecoveryCode(p.subject, p.body));
    if (!ok) {
      await hit('recover', req);
      await new Promise((r) => setTimeout(r, 600));
      return send(res, 401, { error: 'Code de secours invalide ou déjà utilisé.' });
    }
    if (p.subject !== 'owner' && !(await accountForUid(p.subject))) return send(res, 410, { error: 'Cet espace n’existe plus.' });
    return sessionReply(req, res, { subject: p.subject, role: 'admin', via: 'code', device: body.device });
  }
  // login par passkey : une signature ne se devine pas, on freine seulement les rafales
  if (memLimited('lg:' + ipTag(req), 60, 60000)) return tooMany(res, send);
  const cred = body.credential || {};
  const r = cred.response || {};
  const fail = (msg) => send(res, 401, { error: msg });
  let subject = '';
  try { subject = fromB64u(r.userHandle).toString('utf8'); } catch { subject = ''; }
  if (!SUBJECT_RE.test(subject) || subject === 'view') return fail('Passkey inconnue sur ce site. Connecte-toi avec ton lien secret ou un code de secours.');
  const found = await getPasskey(subject, String(cred.id || ''));
  if (!found) return fail('Cette passkey a été supprimée. Connecte-toi avec ton lien secret ou un code de secours.');
  const { rpId, origins } = rp(req);
  let out;
  try {
    out = verifyAssertion({ response: r, rpId, origins, pk: found.pk, challengeOk: (c) => checkChallenge(authSecret(), c, 'login') });
  } catch (e) { return fail(e.message); }
  if (subject !== 'owner' && !(await accountForUid(subject))) return send(res, 410, { error: 'Cet espace n’existe plus.' });
  const pk = { ...found.pk, counter: out.counter, used: new Date().toISOString(), backedUp: out.backedUp };
  await savePasskey(subject, pk);
  return sessionReply(req, res, { subject, role: found.pk.role || 'admin', via: 'passkey', device: body.device });
}

const privateRoute = handler(async (req, res, role, ctx) => {
  const subject = ctx.subject;
  const sid = ctx.session ? ctx.session.id : null;
  const subjects = subject === 'owner' ? ['owner', 'view'] : [subject];
  if (req.method === 'GET') {
    if (!ctx.manage) {
      return send(res, 200, { manage: false, subject, sessions: ctx.session ? [publicSession(ctx.session, sid)] : [], passkeys: [] });
    }
    const [sessions, passkeys, st] = await Promise.all([
      Promise.all(subjects.map(listSessions)).then((l) => l.flat()), listPasskeys(subject), settings(subject, { fresh: true }),
    ]);
    return send(res, 200, {
      manage: true, subject, current: sid, viaSession: !!sid,
      sessions: sessions.map((s) => publicSession(s, sid)),
      passkeys: passkeys.map(publicPasskey),
      link: subject === 'owner' && process.env.LINK_LOGIN_FORCE === '1' ? true : st.link !== false,
      linkForced: subject === 'owner' && process.env.LINK_LOGIN_FORCE === '1',
      codesLeft: codesLeft(st), codesAt: st.codesAt || null,
    });
  }
  const body = req.body || {};
  const a = body.action;
  if (a === 'logout') {
    if (sid) await revokeSession(subject, sid);
    return send(res, 200, { ok: true });
  }
  if (!ctx.manage) return send(res, 403, { error: 'Seul le titulaire de l’espace peut gérer les appareils.' });

  if (a === 'register-options') {
    const pks = await listPasskeys(subject);
    const name = subject === 'owner' ? 'Propriétaire' : (ctx.acct && (ctx.acct.name || ctx.acct.email)) || 'Mon espace';
    return send(res, 200, {
      challenge: newChallenge(authSecret(), 'register', subject), rpId: rp(req).rpId,
      user: { id: Buffer.from(subject).toString('base64url'), name: `Photo + · ${name}`.slice(0, 60), displayName: `Photo + · ${name}`.slice(0, 60) },
      exclude: pks.map((p) => p.credId),
    });
  }
  if (a === 'register') {
    const cred = body.credential || {};
    const { rpId, origins } = rp(req);
    let reg;
    try {
      reg = verifyRegistration({ response: cred.response || {}, rpId, origins, challengeOk: (c) => checkChallenge(authSecret(), c, 'register', subject) });
    } catch (e) { return send(res, 400, { error: e.message }); }
    if (reg.credId !== cred.id) return send(res, 400, { error: 'Identifiant de passkey incohérent' });
    const pks = await listPasskeys(subject);
    if (pks.length >= 20) return send(res, 400, { error: 'Vingt passkeys au plus : supprimes-en une d’abord.' });
    const pk = { ...reg, subject, role: 'admin', name: cleanName(body.name) || 'Passkey', created: new Date().toISOString() };
    await savePasskey(subject, pk);
    return send(res, 200, { passkey: publicPasskey(pk) });
  }
  if (a === 'passkey-rename' || a === 'passkey-delete') {
    const found = await getPasskey(subject, String(body.id || ''));
    if (!found) return send(res, 404, { error: 'Passkey introuvable' });
    if (a === 'passkey-rename') {
      await savePasskey(subject, { ...found.pk, name: cleanName(body.name) || found.pk.name });
      return send(res, 200, { ok: true });
    }
    // ne jamais se fermer la porte : sans lien secret ni code de secours, on garde la dernière passkey
    const [pks, st] = await Promise.all([listPasskeys(subject), settings(subject, { fresh: true })]);
    if (pks.length <= 1 && st.link === false && !codesLeft(st) && !(subject === 'owner' && process.env.LINK_LOGIN_FORCE === '1')) {
      return send(res, 409, { error: 'C’est ta dernière façon de te connecter : réactive d’abord le lien secret ou crée des codes de secours.' });
    }
    await deletePasskey(subject, found.pk.credId);
    return send(res, 200, { ok: true });
  }
  if (a === 'revoke') {
    const target = String(body.subject || subject);
    if (!subjects.includes(target)) return send(res, 403, { error: 'Appareil d’un autre espace' });
    await revokeSession(target, String(body.id || ''));
    return send(res, 200, { ok: true, self: target === subject && body.id === sid });
  }
  if (a === 'revoke-others') {
    let n = 0;
    for (const s of subjects) n += await revokeAll(s, sid, { apiToo: !!body.apiToo });
    return send(res, 200, { revoked: n });
  }
  if (a === 'codes') {
    const codes = await newRecoveryCodes(subject);
    return send(res, 200, { codes });
  }
  if (a === 'link') {
    const on = body.on !== false;
    if (!on) {
      const [pks, st] = await Promise.all([listPasskeys(subject), settings(subject, { fresh: true })]);
      if (!pks.length) return send(res, 409, { error: 'Ajoute d’abord une passkey (Face ID, Touch ID…) pour pouvoir te connecter sans lien.' });
      if (!codesLeft(st)) return send(res, 409, { error: 'Crée d’abord tes codes de secours et range-les en lieu sûr : ils te sauveront si tu perds tes appareils.' });
    }
    await updateSettings(subject, (s) => ({ ...s, link: on }));
    return send(res, 200, { link: on });
  }
  if (a === 'pair') {
    if (memLimited('pair:' + subject, 20, 3600e3)) return tooMany(res, send);
    const p = await newPairing({ subject, role: 'admin' });
    return send(res, 200, { link: `${siteUrl(req)}/#k=${p.token}`, exp: p.exp });
  }
  if (a === 'token') {
    const { token, session } = await createSession(req, { subject, role: 'admin', via: 'token', device: cleanName(body.name) || 'Raccourci iPhone', api: true });
    return send(res, 200, { token, session: publicSession(session, sid) });
  }
  send(res, 400, { error: 'Action inconnue' });
}, { methods: ['GET', 'POST'] });
