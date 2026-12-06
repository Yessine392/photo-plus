// Client minimal pour Cloudflare R2 (API compatible S3), sans dépendance.
// Toutes les requêtes passent par des URL pré-signées (AWS Signature V4).
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

// Stockage « apporté » par un ami (son propre compte Backblaze B2) : pendant une requête de cet ami,
// toutes les opérations ci-dessous visent SON bucket. `onMain` force le bucket du site (comptes, liens…).
export const storage = new AsyncLocalStorage();
export const onMain = (fn) => storage.run(null, fn);

const env = (name, fallback) => {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Variable d'environnement manquante : ${name}`);
  }
  return v;
};

export function config() {
  const own = storage.getStore();
  if (own) return own;
  const accountId = process.env.R2_ACCOUNT_ID;
  const endpoint = env('R2_ENDPOINT', accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined);
  return {
    endpoint: endpoint.replace(/\/+$/, ''),
    bucket: env('R2_BUCKET'),
    accessKeyId: env('R2_ACCESS_KEY_ID'),
    secretAccessKey: env('R2_SECRET_ACCESS_KEY'),
    region: env('R2_REGION', 'auto'),
  };
}

// Encodage RFC 3986 exigé par SigV4.
export const rfc3986 = (s) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

const encodePath = (p) => p.split('/').map(rfc3986).join('/');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

function amzDates(date) {
  const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // 20240101T000000Z
  return { amzDate: iso, day: iso.slice(0, 8) };
}

/**
 * Prépare un signataire réutilisable (la clé de signature est calculée une seule fois),
 * ce qui permet de signer des milliers d'URL de vignettes très rapidement.
 */
export function makeSigner({ date = new Date(), expires = 3600, cfg = config() } = {}) {
  const { amzDate, day } = amzDates(date);
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const kDate = hmac('AWS4' + cfg.secretAccessKey, day);
  const kSigning = hmac(hmac(hmac(kDate, cfg.region), 's3'), 'aws4_request');
  const url = new URL(cfg.endpoint);
  const host = url.host;
  const basePath = url.pathname.replace(/\/+$/, '');

  /**
   * Retourne l'URL pré-signée. `query` = paramètres supplémentaires (ex. response-content-disposition),
   * `headers` = en-têtes supplémentaires à signer (ex. x-amz-copy-source).
   */
  function presign(method, key, { query = {}, headers = {} } = {}) {
    const path = `${basePath}/${rfc3986(cfg.bucket)}${key === null ? '' : '/' + encodePath(key)}`;
    const hdrs = { host, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) };
    const signedHeaders = Object.keys(hdrs).sort().join(';');
    const q = {
      ...query,
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${cfg.accessKeyId}/${scope}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(expires),
      'X-Amz-SignedHeaders': signedHeaders,
    };
    const canonicalQuery = Object.keys(q)
      .sort()
      .map((k) => `${rfc3986(k)}=${rfc3986(String(q[k]))}`)
      .join('&');
    const canonicalHeaders = Object.keys(hdrs).sort().map((k) => `${k}:${hdrs[k]}\n`).join('');
    const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
    return `${url.protocol}//${host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }

  return { presign, amzDate, expires };
}

const xmlUnescape = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, '&');

async function check(res, what) {
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`R2 ${what} : HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  return res;
}

/** Liste tous les objets d'un préfixe (pagination incluse). */
export async function listAll(prefix) {
  const signer = makeSigner({ expires: 300 });
  const out = [];
  let token;
  do {
    const query = { 'list-type': '2', prefix, 'max-keys': '1000' };
    if (token) query['continuation-token'] = token;
    const res = await check(await fetch(signer.presign('GET', null, { query })), 'liste');
    const xml = await res.text();
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const block = m[1];
      const key = xmlUnescape(/<Key>([\s\S]*?)<\/Key>/.exec(block)[1]);
      const size = Number((/<Size>(\d+)<\/Size>/.exec(block) || [])[1] || 0);
      const lastModified = (/<LastModified>([^<]+)<\/LastModified>/.exec(block) || [])[1] || null;
      const etag = xmlUnescape((/<ETag>([^<]+)<\/ETag>/.exec(block) || [])[1] || '').replace(/"/g, '');
      out.push({ key, size, lastModified, etag });
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    token = truncated ? xmlUnescape((/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml) || [])[1] || '') : null;
  } while (token);
  return out;
}

export async function head(key) {
  const res = await fetch(makeSigner({ expires: 300 }).presign('HEAD', key), { method: 'HEAD' });
  if (res.status === 404) return null;
  await check(res, 'head');
  return { size: Number(res.headers.get('content-length') || 0), type: res.headers.get('content-type') };
}

export async function del(key) {
  const res = await fetch(makeSigner({ expires: 300 }).presign('DELETE', key), { method: 'DELETE' });
  if (res.status !== 404) await check(res, 'suppression');
}

export async function copy(fromKey, toKey) {
  const cfg = config();
  const source = `/${cfg.bucket}/${encodePath(fromKey)}`;
  const url = makeSigner({ expires: 300, cfg }).presign('PUT', toKey, { headers: { 'x-amz-copy-source': source } });
  await check(await fetch(url, { method: 'PUT', headers: { 'x-amz-copy-source': source } }), 'copie');
}

export async function getText(key) {
  const res = await fetch(makeSigner({ expires: 300 }).presign('GET', key));
  if (res.status === 404) return null;
  await check(res, 'lecture');
  return res.text();
}

/** Lit un objet texte avec son ETag (null si absent). */
export async function getWithEtag(key) {
  const res = await fetch(makeSigner({ expires: 300 }).presign('GET', key));
  if (res.status === 404) return null;
  await check(res, 'lecture');
  return { text: await res.text(), etag: res.headers.get('etag') };
}

/**
 * Écrit un petit objet. `ifMatch` (ETag) / `ifNoneMatch: '*'` évitent d'écraser
 * une modification faite entre-temps depuis un autre appareil (HTTP 412 → conflit).
 */
export async function putText(key, body, { contentType = 'application/json', ifMatch, ifNoneMatch } = {}) {
  const headers = { 'content-type': contentType };
  // Backblaze B2 refuse les écritures conditionnelles (501) : sur son bucket, la dernière écriture gagne.
  const cond = !config().noCond;
  if (ifMatch && cond) headers['if-match'] = ifMatch;
  if (ifNoneMatch && cond) headers['if-none-match'] = ifNoneMatch;
  const url = makeSigner({ expires: 300 }).presign('PUT', key, { headers });
  const res = await fetch(url, { method: 'PUT', headers, body });
  if (res.status === 412) {
    const e = new Error('Conflit : modifié ailleurs entre-temps');
    e.status = 412;
    throw e;
  }
  await check(res, 'écriture');
  return res.headers.get('etag');
}

/** Les mêmes opérations, toujours sur le bucket du site (comptes, index des liens, clés de notification). */
export const main = {
  getText: (...a) => onMain(() => getText(...a)),
  getWithEtag: (...a) => onMain(() => getWithEtag(...a)),
  putText: (...a) => onMain(() => putText(...a)),
  listAll: (...a) => onMain(() => listAll(...a)),
  del: (...a) => onMain(() => del(...a)),
  head: (...a) => onMain(() => head(...a)),
};
