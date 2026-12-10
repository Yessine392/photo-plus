// Serveur local pour essayer le site sans Vercel : `npm run dev`
// Lit les variables dans .env (même format que sur Vercel).
// Option DEV_S3_PROXY=http://127.0.0.1:5000 : relaie /s3/* vers un faux S3 local (tests).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};
const port = Number(process.env.PORT || 3000);
const proxy = process.env.DEV_S3_PROXY;

// Mêmes en-têtes de sécurité qu'en production (vercel.json), sauf la mise à niveau HTTPS impossible en local.
const HEADER_RULES = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')).headers
  .map((r) => ({ re: new RegExp(`^${r.source}$`), headers: r.headers
    .filter((h) => h.key !== 'Strict-Transport-Security')
    .map((h) => [h.key, h.key === 'Content-Security-Policy' ? h.value.replace(/; upgrade-insecure-requests/, '') : h.value]) }));

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/s3/')) for (const r of HEADER_RULES) if (r.re.test(url.pathname)) for (const [k, v] of r.headers) res.setHeader(k, v);
  try {
    if (proxy && url.pathname.startsWith('/s3/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = { ...req.headers };
      for (const h of ['host', 'expect', 'connection', 'content-length', 'transfer-encoding']) delete headers[h];
      if (/form-urlencoded/.test(headers['content-type'] || '')) headers['content-type'] = 'application/octet-stream'; // le faux S3 bloque sinon
      // adresse d'origine du lien signé (le faux S3 des tests vérifie la signature)
      headers['x-forwarded-host'] = req.headers.host;
      headers['x-forwarded-prefix'] = '/s3';
      const r = await fetch(proxy + url.pathname.slice(3) + url.search, {
        method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
      });
      res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => !['content-encoding', 'transfer-encoding'].includes(k))));
      res.end(req.method === 'HEAD' ? undefined : Buffer.from(await r.arrayBuffer()));
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      const name = url.pathname.slice(5).replace(/[^a-z-]/g, '');
      const file = path.join(root, 'routes', `${name}.js`);
      if (!fs.existsSync(file)) { res.statusCode = 404; return res.end('Not found'); }
      const mod = await import(pathToFileURL(file).href);
      return mod.default(req, res);
    }
    let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(root, 'public', p);
    if (!file.startsWith(path.join(root, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.statusCode = 404;
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    res.statusCode = 500;
    res.end(String(e));
  }
}).listen(port, () => console.log(`Photo + : http://localhost:${port}`));
