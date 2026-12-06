// « Mon propre stockage gratuit » : un ami branche SON compte Backblaze B2 (10 Go gratuits, sans carte).
// Ses photos vont dans son bucket à lui ; le site ne garde que son compte (et sa clé, chiffrée).
//  - la clé Backblaze est chiffrée (AES-256-GCM) avec une clé dérivée de ACCOUNT_SECRET (ou ADMIN_KEY) ;
//  - à la connexion, on crée (ou réutilise) un bucket privé, on y met les règles CORS du site
//    et une règle qui efface les anciennes versions après 1 jour (sinon B2 garde tout et la place file).
import crypto from 'node:crypto';
import { storage, makeSigner, putText, getText, del } from './r2.js';

const B2_AUTH = process.env.B2_AUTH_URL || 'https://api.backblazeb2.com/b2api/v4/b2_authorize_account';

function encKey() {
  const s = process.env.ACCOUNT_SECRET || process.env.ADMIN_KEY;
  if (!s) throw new Error('ACCOUNT_SECRET non configurée');
  return crypto.createHash('sha256').update('byo-storage:' + s).digest();
}
export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const out = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), out].map((b) => b.toString('base64url')).join('.');
}
function unseal(box) {
  const [iv, tag, data] = String(box).split('.').map((x) => Buffer.from(x, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

/** Configuration S3 (pour lib/r2.js) à partir de ce qui est enregistré sur le compte. */
export function storageConfig(st) {
  return { endpoint: st.endpoint, bucket: st.bucket, region: st.region, accessKeyId: st.keyId, secretAccessKey: unseal(st.secret), noCond: true };
}

/** Ce que l'ami peut voir de son stockage (jamais la clé). */
export const publicStorage = (st) => st && { provider: 'Backblaze B2', bucket: st.bucket, region: st.region, connected: st.connected };

class UserError extends Error { constructor(m) { super(m); this.status = 400; } }

async function b2(url, token, body) {
  const r = await fetch(url, { method: 'POST', headers: { Authorization: token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.message || `Backblaze : HTTP ${r.status}`); e.code = d.code; e.status = r.status; throw e; }
  return d;
}

/**
 * Vérifie la clé, prépare le bucket et renvoie ce qu'il faut enregistrer sur le compte.
 * `origin` = adresse du site (autorisée en CORS), `prev` = stockage déjà connu (pour réutiliser son bucket).
 */
export async function connectB2({ keyId, key, origin, uid, prev }) {
  keyId = String(keyId || '').trim();
  key = String(key || '').trim();
  if (!/^[A-Za-z0-9]{12,40}$/.test(keyId) || !/^[A-Za-z0-9/+=_-]{20,80}$/.test(key)) {
    throw new UserError('Ces identifiants ne ressemblent pas à une clé Backblaze (keyID et applicationKey).');
  }
  const ar = await fetch(B2_AUTH, { headers: { Authorization: 'Basic ' + Buffer.from(`${keyId}:${key}`).toString('base64') } });
  const auth = await ar.json().catch(() => ({}));
  if (ar.status === 401) throw new UserError('Backblaze refuse cette clé : vérifie le keyID et l’applicationKey (copie-les sans espace).');
  if (!ar.ok) throw new Error(auth.message || `Backblaze : HTTP ${ar.status}`);
  const api = auth.apiInfo && auth.apiInfo.storageApi;
  if (!api || !api.s3ApiUrl) throw new Error('Réponse Backblaze inattendue');
  const allowed = api.allowed || {};
  const caps = new Set(allowed.capabilities || []);
  const missing = ['listFiles', 'readFiles', 'writeFiles', 'deleteFiles'].filter((c) => !caps.has(c));
  if (missing.length) throw new UserError('Cette clé n’a pas les droits « Read and Write ». Crée-en une avec « Type of Access : Read and Write ».');
  if (!caps.has('writeBuckets')) throw new UserError('Cette clé ne peut pas régler le bucket. Crée la clé avec « Allow access to Bucket(s) : All ».');
  const apiUrl = String(api.apiUrl).replace(/\/+$/, '');
  const s3 = String(api.s3ApiUrl).replace(/\/+$/, '');
  const endpoint = /^https?:\/\//.test(s3) ? s3 : `https://${s3}`;
  const region = (/s3\.([a-z0-9-]+)\.backblazeb2\.com/.exec(endpoint) || [])[1] || 'us-west-004';
  const token = auth.authorizationToken;

  const settings = {
    corsRules: [{
      corsRuleName: 'photoplus',
      allowedOrigins: [origin],
      allowedOperations: ['s3_get', 's3_head', 's3_put', 's3_delete'],
      allowedHeaders: ['*'],
      exposeHeaders: ['etag', 'content-length', 'content-type'],
      maxAgeSeconds: 86400,
    }],
    lifecycleRules: [{ fileNamePrefix: '', daysFromHidingToDeleting: 1, daysFromUploadingToHiding: null }],
  };
  // bucket imposé par la clé, sinon celui déjà utilisé, sinon un nouveau
  const restricted = (allowed.buckets || []).find((b) => b && b.name);
  let bucket = restricted ? restricted.name : prev && prev.bucket;
  let bucketId = restricted ? restricted.id : null;
  if (bucket && !bucketId) {
    const l = await b2(`${apiUrl}/b2api/v4/b2_list_buckets`, token, { accountId: auth.accountId, bucketName: bucket }).catch(() => ({ buckets: [] }));
    bucketId = (l.buckets || [])[0] ? l.buckets[0].bucketId : null;
    if (!bucketId) bucket = null;
  }
  if (bucketId) {
    await b2(`${apiUrl}/b2api/v4/b2_update_bucket`, token, { accountId: auth.accountId, bucketId, ...settings });
  } else {
    for (let i = 0; i < 3 && !bucketId; i++) {
      bucket = `photoplus-${uid.slice(0, 8)}-${crypto.randomBytes(4).toString('hex')}`;
      try {
        const c = await b2(`${apiUrl}/b2api/v4/b2_create_bucket`, token, { accountId: auth.accountId, bucketName: bucket, bucketType: 'allPrivate', ...settings });
        bucketId = c.bucketId;
      } catch (e) {
        if (e.code === 'duplicate_bucket_name') continue;
        if (e.code === 'too_many_buckets') throw new UserError('Ton compte Backblaze a déjà trop de buckets : supprimes-en un ou crée une clé limitée à un bucket.');
        throw e;
      }
    }
    if (!bucketId) throw new Error('Impossible de créer le bucket');
  }

  const st = { provider: 'b2', endpoint, region, bucket, keyId, secret: seal(key), connected: new Date().toISOString() };
  // essai réel : écrire, relire, effacer un petit fichier avec l'API S3 (celle qu'utilise le site)
  await storage.run(storageConfig(st), async () => {
    const k = `state/.essai-${crypto.randomBytes(4).toString('hex')}`;
    await putText(k, 'ok', { contentType: 'text/plain' });
    if ((await getText(k)) !== 'ok') throw new Error('Le fichier d’essai n’a pas pu être relu');
    await del(k);
    makeSigner(); // la signature fonctionne avec cette clé
  });
  return st;
}
