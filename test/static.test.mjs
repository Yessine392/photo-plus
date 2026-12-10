// Contrôles rapides, sans serveur : règles du projet faciles à casser sans s'en rendre compte.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT } from './helpers/app.mjs';
import { stamp, safeName, stableId, BASE_RE, NO_DATE } from '../lib/http.js';
import { partSizeFor } from '../lib/multipart.js';
import { fingerprint } from '../lib/monitor.js';

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const ls = (d) => fs.readdirSync(path.join(ROOT, d));

test('chaque route existe dans api/[name].js (Vercel) et inversement', () => {
  const routes = ls('routes').filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)).sort();
  const map = [...read('api/[name].js').matchAll(/'([a-z-]+)': \(\) => import\('\.\.\/routes\/([a-z-]+)\.js'\)/g)];
  for (const [, k, f] of map) assert.equal(k, f, `${k} → ${f}`);
  assert.deepEqual(map.map((m) => m[1]).sort(), routes);
});

test('au plus 12 fonctions Vercel (plan gratuit)', () => {
  assert.ok(ls('api').length <= 12, ls('api').join(', '));
});

test('pas de script en ligne ni d’attribut onclick= dans les pages (politique CSP stricte)', () => {
  for (const f of ls('public').filter((x) => x.endsWith('.html'))) {
    const html = read(`public/${f}`);
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      assert.match(m[1], /\bsrc=/, `${f} : script en ligne`);
      assert.equal(m[2].trim(), '', `${f} : script en ligne`);
    }
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${f} : gestionnaire d’événement en ligne`);
  }
});

test('les scripts et imports du site pointent vers des fichiers qui existent', () => {
  const pub = path.join(ROOT, 'public');
  const files = fs.readdirSync(pub, { recursive: true }).filter((f) => /\.(js|html|mjs)$/.test(f) && !/^vendor[\\/]/.test(f));
  for (const f of files) {
    const src = fs.readFileSync(path.join(pub, f), 'utf8');
    const refs = [
      ...[...src.matchAll(/<script[^>]*\bsrc="(\/[^"]+)"/g)].map((m) => m[1]),
      ...[...src.matchAll(/(?:^|\n)\s*import\s[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => path.posix.join('/', path.posix.dirname(f.replace(/\\/g, '/')), m[1])),
      ...[...src.matchAll(/import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)].map((m) => path.posix.join('/', path.posix.dirname(f.replace(/\\/g, '/')), m[1])),
    ];
    for (const r of refs) assert.ok(fs.existsSync(path.join(pub, r)), `${f} → ${r} introuvable`);
  }
});

test('les fichiers gardés hors ligne par le service worker existent', () => {
  const core = JSON.parse(/const CORE = (\[[^\]]+\])/.exec(read('public/sw.js'))[1].replace(/'/g, '"'));
  for (const f of core) if (f !== '/') assert.ok(fs.existsSync(path.join(ROOT, 'public', f)), f);
});

test('public/i18n.js est à jour avec scripts/i18n (relancer python3 scripts/i18n/build.py)', (t) => {
  try { execFileSync('python3', ['--version']); } catch { return t.skip('python3 absent'); }
  const before = read('public/i18n.js');
  try {
    execFileSync('python3', [path.join(ROOT, 'scripts/i18n/build.py')], { stdio: 'pipe' });
    assert.ok(read('public/i18n.js') === before, 'public/i18n.js différent de ce que produit build.py');
  } finally {
    fs.writeFileSync(path.join(ROOT, 'public/i18n.js'), before);
  }
});

test('vercel.json : JSON valide, CSP stricte, tâche du matin', () => {
  const v = JSON.parse(read('vercel.json'));
  const csp = v.headers.flatMap((h) => h.headers).find((h) => h.key === 'Content-Security-Policy').value;
  assert.match(csp, /script-src 'self'(?! 'unsafe-inline')/);
  assert.ok(v.crons.some((c) => c.path === '/api/daily'));
});

test('dates de prise de vue → identifiant', () => {
  assert.equal(stamp('2024-03-16 18:22:07'), '20240316-182207');
  assert.equal(stamp('2024:03:16 18:22:07'), '20240316-182207');
  assert.equal(stamp('2024-03-16T18:22:07.123+02:00'), '20240316-182207');
  assert.equal(stamp('20240316-182207'), '20240316-182207');
  assert.equal(stamp('2024-03-16'), '20240316-000000');
  assert.equal(stamp(''), NO_DATE);
  assert.equal(stamp('1850-01-01'), NO_DATE);
  assert.equal(stamp(undefined), NO_DATE);
  const b = `${stamp('2024-03-16 18:22:07')}_${stableId('IMG_1.HEIC', '20240316-182207')}`;
  assert.match(b, BASE_RE);
  assert.equal(stableId('a', 'b'), stableId('a', 'b'), 'stable');
  assert.notEqual(stableId('a', 'b'), stableId('a', 'c'));
});

test('noms de fichiers : sûrs, sans chemin, sans caractère de contrôle', () => {
  assert.equal(safeName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeName('IMG 1234 (2).HEIC'), 'IMG 1234 (2).HEIC');
  assert.equal(safeName('été à Paris.jpg'), 'été à Paris.jpg');
  assert.equal(safeName('a\u0000b\nc.jpg'), 'a_b_c.jpg');
  assert.equal(safeName(''), 'fichier');
  assert.equal(safeName('..'), 'fichier');
  assert.equal(safeName('x'.repeat(300) + '.jpg').length, 120);
  assert.ok(safeName('x'.repeat(300) + '.jpg').endsWith('.jpg'), 'l’extension est gardée');
});

test('envoi en morceaux : jamais plus de 10 000 morceaux, jamais moins de 5 Mo', () => {
  for (const size of [0, 1, 48e6, 5e9, 16e9, 50e9, 200e9]) {
    const p = partSizeFor(size);
    assert.ok(p >= 5 * 1024 * 1024);
    assert.ok(Math.ceil(size / p) <= 10000, `${size} → ${Math.ceil(size / p)} morceaux`);
  }
});

test('suivi des erreurs : la même erreur avec des nombres différents est regroupée', () => {
  const a = fingerprint({ side: 'serveur', message: 'R2 liste : HTTP 500 at 20240101-000000_abcdefabcdefabcd', where: 'GET /api/list' });
  const b = fingerprint({ side: 'serveur', message: 'R2 liste : HTTP 503 at 20250202-111111_0123456789abcdef', where: 'GET /api/list' });
  const c = fingerprint({ side: 'serveur', message: 'autre chose', where: 'GET /api/list' });
  assert.equal(a, b);
  assert.notEqual(a, c);
});
