// Tests de bout en bout dans un vrai navigateur (Chromium via Playwright) : le site tourne en local,
// branché sur le faux S3. On vérifie ce qu'un utilisateur fait vraiment : ouvrir son lien, envoyer une photo,
// la retrouver intacte, ne pas pouvoir l'envoyer deux fois, et qu'aucune erreur (ni règle CSP) ne casse la page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startApp, ADMIN_KEY } from './helpers/app.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { /* installé seulement pour ces tests */ }

let app; let browser; let page;
const problems = [];

before(async () => {
  if (!chromium) return;
  app = await startApp();
  browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'fr-FR', timezoneId: 'Europe/Paris' });
  page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`erreur JS : ${e.message}`));
  page.on('console', (m) => {
    // les erreurs réseau attendues (404 d'un fichier facultatif) ne comptent pas, le reste oui
    if (m.type() === 'error' && !/Failed to load resource|404/.test(m.text())) problems.push(`console : ${m.text()}`);
  });
});
after(async () => { await browser?.close(); await app?.stop(); });

/** Une vraie photo JPEG (dégradé + bruit), fabriquée par le navigateur. */
async function makeJpeg(w = 1600, h = 1200) {
  const b64 = await page.evaluate(([w, h]) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, '#e66'); grad.addColorStop(1, '#36c');
    g.fillStyle = grad; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 400; i++) { g.fillStyle = `hsl(${Math.random() * 360},70%,60%)`; g.fillRect(Math.random() * w, Math.random() * h, 20, 20); }
    return c.toDataURL('image/jpeg', 0.9).split(',')[1];
  }, [w, h]);
  return Buffer.from(b64, 'base64');
}

const skip = !chromium && 'Playwright absent (npm i playwright)';

test('ouvrir son lien secret, envoyer une photo, la retrouver intacte', { skip }, async () => {
  await page.goto(`${app.base}/#k=${ADMIN_KEY}`);
  await page.waitForSelector('#addBtn:not([hidden])', { timeout: 15000 });
  assert.equal(new URL(page.url()).hash, '', 'la clé disparaît de l’adresse');

  const jpeg = await makeJpeg();
  await page.setInputFiles('#fileInput', { name: 'IMG_4242.JPG', mimeType: 'image/jpeg', buffer: jpeg });
  await page.waitForFunction(() => /Terminé : 1 ajouté/.test(document.querySelector('#queueTitle')?.textContent || ''), null, { timeout: 30000 });
  await page.waitForSelector('.tile[data-b]', { timeout: 15000 });

  const o = app.s3.keys('o/');
  assert.equal(o.length, 1);
  const b = o[0].split('/')[1];
  assert.ok(app.s3.get(o[0]).equals(jpeg), 'original identique octet pour octet');
  assert.ok(app.s3.get(`t/${b}.jpg`)?.length > 1000, 'vignette');
  assert.ok(app.s3.get(`p/${b}.jpg`)?.length > 1000, 'aperçu');
  const meta = JSON.parse(app.s3.get(`m/${b}.json`));
  assert.equal(meta.size, jpeg.length);
  assert.equal(meta.md5, crypto.createHash('md5').update(jpeg).digest('hex'));
  // le stockage a reçu l'empreinte (Content-MD5) avec le fichier
  assert.equal(app.s3.objects.get(o[0]).etag, meta.md5);
});

test('la même photo sous un autre nom n’est pas envoyée une deuxième fois', { skip }, async () => {
  const before = app.s3.keys('o/');
  const jpeg = app.s3.get(before[0]);
  await page.click('#queueClose').catch(() => {});
  await page.setInputFiles('#fileInput', { name: 'copie WhatsApp.jpg', mimeType: 'image/jpeg', buffer: jpeg });
  await page.waitForFunction(() => /déjà présent/.test(document.querySelector('#queueTitle')?.textContent || ''), null, { timeout: 30000 });
  assert.deepEqual(app.s3.keys('o/'), before);
});

test('ouvrir la photo en grand puis la refermer', { skip }, async () => {
  await page.click('.tile[data-b]');
  await page.waitForSelector('#viewer:not([hidden]) img.v-media', { timeout: 10000 });
  // l'aperçu affiché vient bien du stockage
  await page.waitForFunction(() => [...document.querySelectorAll('#viewer img.v-media')].some((i) => i.complete && i.naturalWidth > 100), null, { timeout: 10000 });
  await page.keyboard.press('Escape');
  await page.waitForSelector('#viewer[hidden]', { state: 'attached', timeout: 5000 });
});

test('contrôle d’intégrité depuis l’application : tout est en ordre', { skip }, async () => {
  await page.goto(`${app.base}/?integrite=1`);
  await page.waitForFunction(() => /tout est en ordre/.test(document.querySelector('#igBody')?.textContent || ''), null, { timeout: 20000 });
});

test('aucune erreur JavaScript ni blocage CSP pendant tout le parcours', { skip }, async () => {
  assert.deepEqual(problems, []);
  // et rien n'a été signalé au suivi des erreurs
  const e = await app.api('/api/errors');
  assert.deepEqual(e.body.list, []);
});
