// Lance le site en local (scripts/dev-server.js) branché sur le faux S3, pour les tests d'API et de bout en bout.
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeS3 } from './fakes3.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const ADMIN_KEY = 'cle-admin-de-test-0123456789abcdef';
export const VIEW_KEY = 'cle-lecture-de-test-0123456789abcdef';

const freePort = () => new Promise((ok, ko) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
  s.on('error', ko);
});

export async function startApp({ env = {} } = {}) {
  const s3 = await startFakeS3();
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/dev-server.js')], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_OPTIONS: '',
      PORT: String(port),
      R2_ENDPOINT: `${base}/s3`, DEV_S3_PROXY: s3.url,
      R2_BUCKET: s3.bucket, R2_ACCESS_KEY_ID: s3.accessKeyId, R2_SECRET_ACCESS_KEY: s3.secretAccessKey,
      ADMIN_KEY, VIEW_KEY, ACCOUNT_SECRET: 'secret-des-comptes-de-test', SITE_URL: base,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  child.stdout.on('data', (d) => output.push(String(d)));
  child.stderr.on('data', (d) => output.push(String(d)));
  await new Promise((ok, ko) => {
    const t = setTimeout(() => ko(new Error(`Le serveur ne démarre pas :\n${output.join('')}`)), 15000);
    child.stdout.on('data', (d) => { if (/http:\/\/localhost/.test(String(d))) { clearTimeout(t); ok(); } });
    child.on('exit', (c) => { clearTimeout(t); ko(new Error(`Serveur arrêté (${c}) :\n${output.join('')}`)); });
  });

  /** Appel d'API avec la clé administrateur (ou `key`), renvoie { status, body, headers }. */
  async function api(p, { method = 'GET', body, key = ADMIN_KEY, headers = {} } = {}) {
    const res = await fetch(base + p, {
      method,
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* pas du JSON */ }
    return { status: res.status, body: json ?? text, headers: res.headers };
  }

  return {
    base, s3, api, output,
    async stop() {
      child.kill();
      await s3.close();
    },
  };
}

/** Petit JPEG valide (1×1 gris) : suffit pour les envois et vignettes de l'API. */
export const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=',
  'base64',
);
