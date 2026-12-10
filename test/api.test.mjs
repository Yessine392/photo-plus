// Tests d'API de bout en bout côté serveur : vrai code des routes, faux stockage S3 (signatures vérifiées).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startApp, TINY_JPEG, VIEW_KEY } from './helpers/app.mjs';

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.stop(); });
beforeEach(() => app.s3.clear());

const md5 = (b) => crypto.createHash('md5').update(b).digest();

/** Envoie une photo comme le fait le navigateur (URL signées) et renvoie sa base. */
async function upload(name, body = TINY_JPEG, { date = '2024-07-14 10:20:30', meta = {}, md5sum = true, thumb = true } = {}) {
  const item = { name, size: body.length, date };
  if (md5sum) item.md5 = md5(body).toString('hex');
  const r = await app.api('/api/upload', { method: 'POST', body: { items: [item] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const it = r.body.items[0];
  if (it.exists) return it;
  const headers = { 'Content-Type': 'image/jpeg' };
  if (it.md5) headers['Content-MD5'] = it.md5;
  const put = await fetch(it.o, { method: 'PUT', body, headers });
  assert.equal(put.status, 200, await put.text());
  if (thumb) {
    assert.equal((await fetch(it.t, { method: 'PUT', body: TINY_JPEG })).status, 200);
    assert.equal((await fetch(it.p, { method: 'PUT', body: TINY_JPEG })).status, 200);
  }
  const m = { originalName: name, date, size: body.length, ...(md5sum ? { md5: md5(body).toString('hex') } : {}), ...meta };
  assert.equal((await fetch(it.m, { method: 'PUT', body: JSON.stringify(m) })).status, 200);
  return it;
}

test('sans clé ou avec une mauvaise clé : refusé', async () => {
  assert.equal((await app.api('/api/list', { key: null })).status, 401);
  assert.equal((await app.api('/api/list', { key: 'pas-la-bonne-cle-pas-la-bonne-cle' })).status, 401);
});

test('lien consultation : lecture seulement', async () => {
  assert.equal((await app.api('/api/list', { key: VIEW_KEY })).status, 200);
  const r = await app.api('/api/upload', { method: 'POST', key: VIEW_KEY, body: { items: [{ name: 'a.jpg', size: 3 }] } });
  assert.equal(r.status, 403);
});

test('envoi, liste, vignette signée lisible, original intact', async () => {
  const body = crypto.randomBytes(5000);
  const it = await upload('IMG_0001.JPG', body);
  assert.match(it.b, /^20240714-102030_[a-z0-9]{16}$/);
  const l = await app.api('/api/list?fresh=1');
  assert.equal(l.status, 200);
  assert.equal(l.body.items.length, 1);
  const x = l.body.items[0];
  assert.equal(x.n, 'IMG_0001.JPG');
  assert.equal(x.s, 5000);
  assert.equal(x.h, md5(body).toString('hex').slice(0, 16));
  // la vignette se lit avec l'URL reconstituée comme dans le navigateur
  const url = l.body.thumb.pre + x.b + l.body.thumb.suf + x.t;
  const t = await fetch(url.startsWith('http') ? url : app.base + url);
  assert.equal(t.status, 200);
  // l'original est identique octet pour octet
  const f = await app.api(`/api/file?b=${x.b}`);
  const o = Buffer.from(await (await fetch(f.body.o)).arrayBuffer());
  assert.ok(o.equals(body));
});

test('renvoyer la même photo ne crée pas de doublon', async () => {
  await upload('IMG_0002.JPG');
  const again = await app.api('/api/upload', { method: 'POST', body: { items: [{ name: 'IMG_0002.JPG', size: TINY_JPEG.length, date: '2024-07-14 10:20:30' }] } });
  assert.equal(again.body.items[0].exists, true);
  assert.equal(app.s3.keys('o/').length, 1);
});

test('même nom, même date mais contenu différent : les deux sont gardés', async () => {
  await upload('IMG_0003.JPG', Buffer.from('aaaa'));
  const b2 = await upload('IMG_0003.JPG', Buffer.from('bbbbbbbb'));
  assert.ok(!b2.exists);
  assert.equal(app.s3.keys('o/').length, 2);
});

test('Content-MD5 : un fichier abîmé pendant l’envoi est refusé par le stockage', async () => {
  const body = crypto.randomBytes(2000);
  const r = await app.api('/api/upload', { method: 'POST', body: { items: [{ name: 'abime.jpg', size: body.length, md5: md5(body).toString('hex') }] } });
  const it = r.body.items[0];
  assert.ok(it.md5, 'le serveur signe l’empreinte MD5');
  const bad = Buffer.from(body); bad[10] ^= 0xff;
  const put = await fetch(it.o, { method: 'PUT', body: bad, headers: { 'Content-MD5': it.md5 } });
  assert.equal(put.status, 400);
  // sans l'en-tête, la signature ne correspond plus : refusé aussi
  const put2 = await fetch(it.o, { method: 'PUT', body });
  assert.equal(put2.status, 403);
  assert.equal(app.s3.keys('o/').length, 0);
});

test('corbeille : supprimer, voir dans la corbeille, récupérer, effacer', async () => {
  const { b } = await upload('IMG_0004.JPG');
  assert.equal((await app.api('/api/delete', { method: 'POST', body: { b } })).status, 200);
  let l = await app.api('/api/list?fresh=1');
  assert.ok(l.body.items[0].x, 'marqué supprimé');
  assert.equal((await app.api('/api/list?fresh=1', { key: VIEW_KEY })).body.items.length, 0, 'invisible en consultation');
  await app.api('/api/delete', { method: 'POST', body: { b, action: 'restore' } });
  l = await app.api('/api/list?fresh=1');
  assert.ok(!l.body.items[0].x);
  await app.api('/api/delete', { method: 'POST', body: { b, action: 'purge' } });
  assert.deepEqual(app.s3.keys().filter((k) => !k.startsWith('state/')), []);
});

test('état partagé : écriture conditionnelle, conflit détecté', async () => {
  const w1 = await app.api('/api/state?s=library', { method: 'PUT', body: { data: { favorites: ['x'] } } });
  assert.equal(w1.status, 200);
  const w2 = await app.api('/api/state?s=library', { method: 'PUT', body: { data: { favorites: ['y'] } } });
  assert.equal(w2.status, 409, 'sans ETag sur un état existant : conflit');
  const g = await app.api('/api/state?s=library');
  assert.deepEqual(g.body.data.favorites, ['x']);
  const w3 = await app.api('/api/state?s=library', { method: 'PUT', body: { data: { favorites: ['z'] }, etag: g.body.etag } });
  assert.equal(w3.status, 200);
  const w4 = await app.api('/api/state?s=library', { method: 'PUT', body: { data: { favorites: ['w'] }, etag: g.body.etag } });
  assert.equal(w4.status, 409, 'ETag périmé : conflit');
});

test('changer la date déplace tout : original, vignette, aperçu, méta, vidéo animée, corrections', async () => {
  const { b } = await upload('IMG_0005.JPG', TINY_JPEG, { date: '' });
  assert.ok(b.startsWith('00000000'));
  app.s3.put(`v/${b}.mp4`, 'video');
  app.s3.put('state/edits.json', JSON.stringify({ [b]: { at: '2024-01-01T00:00:00Z' } }), 'application/json');
  const r = await app.api('/api/move', { method: 'POST', body: { b, date: '2023-05-06 07:08:09' } });
  assert.equal(r.status, 200);
  const nb = r.body.b;
  assert.ok(nb.startsWith('20230506-070809_'));
  assert.deepEqual(app.s3.keys().filter((k) => k.includes(b)), [], 'plus rien sous l’ancien nom');
  for (const k of [`o/${nb}/IMG_0005.JPG`, `t/${nb}.jpg`, `p/${nb}.jpg`, `m/${nb}.json`, `v/${nb}.mp4`]) assert.ok(app.s3.get(k), k);
  assert.ok(JSON.parse(app.s3.get('state/edits.json'))[nb], 'retouche suivie');
});

async function multipartUpload(name, body, { drop = 0 } = {}) {
  const size = body.length;
  const r = await app.api('/api/upload', { method: 'POST', body: { items: [{ name, size, multipart: true, type: 'video/quicktime' }] } });
  const it = r.body.items[0];
  assert.ok(it.uploadId);
  const n = Math.ceil(size / it.partSize);
  const s = await app.api('/api/multipart', { method: 'POST', body: { action: 'sign', b: it.b, name, uploadId: it.uploadId, parts: Array.from({ length: n }, (_, i) => i + 1) } });
  const parts = [];
  for (let i = 1; i <= n; i++) {
    const p = await fetch(s.body.urls[i], { method: 'PUT', body: body.subarray((i - 1) * it.partSize, i * it.partSize) });
    parts.push({ n: i, etag: p.headers.get('etag') });
  }
  const c = await app.api('/api/multipart', { method: 'POST', body: { action: 'complete', b: it.b, name, uploadId: it.uploadId, parts: parts.slice(drop), size } });
  return { it, c };
}

test('envoi en morceaux : assemblage vérifié octet pour octet', async () => {
  const body = crypto.randomBytes(20 * 1024 * 1024 + 123);
  const { it, c } = await multipartUpload('VID.MOV', body);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.size, body.length);
  assert.ok(app.s3.get(`o/${it.b}/VID.MOV`).equals(body));
});

test('envoi en morceaux : un fichier tronqué (morceau manquant) est refusé et effacé', async () => {
  const body = crypto.randomBytes(20 * 1024 * 1024 + 123);
  const { c } = await multipartUpload('VID2.MOV', body, { drop: 1 });
  assert.equal(c.status, 409, JSON.stringify(c.body));
  assert.deepEqual(app.s3.keys('o/'), []);
});

test('toutes les routes répondent proprement (pas de 500) à une requête vide', async () => {
  const fs = await import('node:fs');
  const names = fs.readdirSync(new URL('../routes/', import.meta.url)).map((f) => f.replace(/\.js$/, ''));
  for (const n of names) {
    for (const method of ['GET', 'POST']) {
      const r = await app.api(`/api/${n}`, { method, body: method === 'POST' ? {} : undefined });
      assert.ok(r.status < 500 || n === 'stripe-webhook' || n === 'checkout', `${method} /api/${n} → ${r.status} ${JSON.stringify(r.body)}`);
    }
  }
});

test('intégrité : tout va bien après un envoi normal', async () => {
  await upload('OK.JPG', crypto.randomBytes(3000));
  const r = await app.api('/api/integrity');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.report.level, 'ok', JSON.stringify(r.body.report.counts));
  assert.equal(r.body.report.originals, 1);
  assert.equal(r.body.report.verified, 1, 'empreinte MD5 comparée');
  assert.ok(app.s3.get('state/integrity.json'), 'compte rendu gardé');
});

test('intégrité : détecte original abîmé, tronqué, vide, sans vignette, sans méta, orphelins, envois abandonnés', async () => {
  const a = await upload('ABIME.JPG', crypto.randomBytes(3000));
  const b = await upload('TRONQUE.JPG', crypto.randomBytes(3000), { date: '2024-07-15 10:00:00' });
  const c = await upload('SANSVIGNETTE.JPG', crypto.randomBytes(100), { date: '2024-07-16 10:00:00', thumb: false });
  // abîmé : même taille, contenu différent ; tronqué : plus court
  const ka = `o/${a.b}/ABIME.JPG`; const bufA = Buffer.from(app.s3.get(ka)); bufA[5] ^= 1; app.s3.put(ka, bufA);
  const kb = `o/${b.b}/TRONQUE.JPG`; app.s3.put(kb, app.s3.get(kb).subarray(0, 1000));
  app.s3.put('o/20240717-100000_aaaaaaaaaaaaaaaa/VIDE.JPG', Buffer.alloc(0));
  app.s3.put('t/20200101-000000_bbbbbbbbbbbbbbbb.jpg', 'orphelin');
  app.s3.put(`m/${c.b}.json`, '{ pas du json');
  app.s3.uploads.set('vieux', { key: 'o/20240101-000000_cccccccccccccccc/GROS.MOV', parts: new Map(), started: '2024-01-01T00:00:00.000Z' });
  const r = (await app.api('/api/integrity')).body.report;
  assert.equal(r.level, 'bad');
  assert.equal(r.counts.hash, 1, 'contenu abîmé');
  assert.equal(r.problems.hash.items[0].n, 'ABIME.JPG');
  assert.equal(r.counts.size, 1, 'tronqué');
  assert.equal(r.counts.empty, 1);
  assert.equal(r.counts.noThumb, 2, 'SANSVIGNETTE + VIDE');
  assert.equal(r.counts.noMeta, 1, 'VIDE');
  assert.equal(r.counts.badMeta, 1);
  assert.equal(r.counts.orphans, 1);
  assert.equal(r.counts.uploads, 1);
  // réparations : orphelins et envois abandonnés, jamais les originaux
  const before = app.s3.keys('o/');
  const o = await app.api('/api/integrity', { method: 'POST', body: { action: 'orphans' } });
  assert.equal(o.body.done, 1);
  const u = await app.api('/api/integrity', { method: 'POST', body: { action: 'uploads' } });
  assert.equal(u.body.done, 1);
  assert.equal(u.body.report.counts.orphans + u.body.report.counts.uploads, 0);
  assert.deepEqual(app.s3.keys('o/'), before, 'aucun original touché');
});

test('suivi des erreurs : une panne du serveur est notée, regroupée, visible du propriétaire seulement', async () => {
  app.s3.fault.next = { match: /list-type/, status: 500, times: 10 };
  const r = await app.api('/api/list?fresh=1');
  assert.equal(r.status, 500);
  app.s3.fault.next = null;
  const e = await app.api('/api/errors');
  assert.equal(e.status, 200);
  assert.equal(e.body.list.length, 1);
  assert.equal(e.body.list[0].side, 'serveur');
  assert.match(e.body.list[0].where, /\/api\/list/);
  // la même erreur une 2e fois : comptée, pas dupliquée
  app.s3.fault.next = { match: /list-type/, status: 500, times: 10 };
  await app.api('/api/list?fresh=1');
  app.s3.fault.next = null;
  const e2 = await app.api('/api/errors');
  assert.equal(e2.body.list.length, 1);
  assert.equal(e2.body.list[0].count, 2);
  assert.equal((await app.api('/api/errors', { key: VIEW_KEY })).status, 403);
  // erreur venue d'un navigateur
  assert.equal((await app.api('/api/errors', { method: 'POST', key: VIEW_KEY, body: { message: 'TypeError: x is undefined', where: 'app.js:12:3' } })).status, 200);
  assert.equal((await app.api('/api/errors')).body.list.length, 2);
  assert.equal((await app.api('/api/errors', { method: 'POST', key: null, body: { message: 'spam' } })).status, 401, 'pas sans clé');
  await app.api('/api/errors', { method: 'DELETE' });
  assert.equal((await app.api('/api/errors')).body.list.length, 0);
});

test('santé (surveillance) : sans clé, 200 si tout va bien, 503 si le stockage tombe', async () => {
  assert.equal((await app.api('/api/errors?health=1', { key: null })).status, 200);
  app.s3.fault.next = { status: 500, times: 5 };
  assert.equal((await app.api('/api/errors?health=1', { key: null })).status, 503);
  app.s3.fault.next = null;
});
