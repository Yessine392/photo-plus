// Faux stockage S3 (en mémoire) pour les tests : imite ce que Photo + utilise chez Cloudflare R2 / Backblaze B2.
//  - adresses « path-style » : /<bucket>/<clé>
//  - URL pré-signées AWS SigV4 VÉRIFIÉES (signature, date d'expiration, en-têtes signés) : un bug du signataire casse les tests
//  - GET (Range), HEAD, PUT (If-Match, If-None-Match, copie, Content-MD5), DELETE, ListObjectsV2 (pagination)
//  - envoi en morceaux (multipart) et liste des envois en cours (ListMultipartUploads)
// Aucune dépendance : node:http + node:crypto.
import http from 'node:http';
import crypto from 'node:crypto';

const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const sha256hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export async function startFakeS3({ port = 0, bucket = 'photos', accessKeyId = 'TESTKEY', secretAccessKey = 'TESTSECRET', checkSignature = true } = {}) {
  const objects = new Map(); // clé → { body, type, etag, modified }
  const uploads = new Map(); // uploadId → { key, type, parts: Map<n, {body, etag}>, started }
  const log = [];
  const fault = { next: null }; // fault.next = { method?, match? (RegExp sur l'adresse), status, times } : simule une panne

  function verify(req, url) {
    const q = url.searchParams;
    if (!q.has('X-Amz-Signature')) return 'signature absente';
    const cred = (q.get('X-Amz-Credential') || '').split('/');
    if (cred[0] !== accessKeyId) return 'clé inconnue';
    const amzDate = q.get('X-Amz-Date') || '';
    const t = Date.UTC(+amzDate.slice(0, 4), +amzDate.slice(4, 6) - 1, +amzDate.slice(6, 8), +amzDate.slice(9, 11), +amzDate.slice(11, 13), +amzDate.slice(13, 15));
    if (!(t <= Date.now() + 15 * 60e3)) return 'date dans le futur';
    if (Date.now() > t + Number(q.get('X-Amz-Expires')) * 1000) return 'lien expiré';
    const signed = (q.get('X-Amz-SignedHeaders') || '').split(';');
    // la requête réelle, telle que reçue (chemin encodé, paramètres triés)
    // derrière le relais de `npm run dev` (/s3/* → ici), le lien a été signé pour l'adresse d'origine
    const rawPath = (req.headers['x-forwarded-prefix'] || '') + req.url.split('?')[0];
    const pairs = [];
    for (const [k, v] of q) if (k !== 'X-Amz-Signature') pairs.push([rfc3986(k), rfc3986(v)]);
    pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
    const hdr = (h) => (h === 'host' ? req.headers['x-forwarded-host'] || req.headers.host : String(req.headers[h] ?? '').trim());
    for (const h of signed) if (h !== 'host' && req.headers[h] === undefined) return `en-tête signé absent : ${h}`;
    const canonical = [req.method, rawPath, pairs.map((p) => p.join('=')).join('&'), signed.map((h) => `${h}:${hdr(h)}\n`).join(''), signed.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
    const scope = cred.slice(1).join('/');
    const sts = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
    const k = hmac(hmac(hmac(hmac('AWS4' + secretAccessKey, cred[1]), cred[2]), cred[3]), cred[4]);
    const sig = crypto.createHmac('sha256', k).update(sts).digest('hex');
    return sig === q.get('X-Amz-Signature') ? null : 'signature invalide';
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    log.push({ method: req.method, path: url.pathname, query: url.search });
    const reply = (status, text = '', headers = {}) => {
      res.writeHead(status, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'ETag', ...headers });
      res.end(req.method === 'HEAD' ? undefined : text);
    };
    const err = (status, code, msg = code) => reply(status, `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${xmlEsc(msg)}</Message></Error>`, { 'Content-Type': 'application/xml' });
    if (req.method === 'OPTIONS') {
      return reply(204, '', { 'Access-Control-Allow-Methods': 'GET,PUT,HEAD,POST,DELETE', 'Access-Control-Allow-Headers': '*', 'Access-Control-Max-Age': '600' });
    }
    if (fault.next && (!fault.next.method || fault.next.method === req.method) && (!fault.next.match || fault.next.match.test(req.url))) {
      const f = fault.next;
      if (--f.times <= 0) fault.next = null;
      return err(f.status || 500, 'InternalError', 'panne simulée');
    }
    const [, b, ...rest] = url.pathname.split('/');
    if (b !== bucket) return err(404, 'NoSuchBucket');
    if (checkSignature) {
      const why = verify(req, url);
      if (why) return err(403, 'SignatureDoesNotMatch', why);
    }
    const key = rest.map(decodeURIComponent).join('/');
    const q = url.searchParams;
    const now = new Date().toISOString();

    // ---- listes (clé vide) ----
    if (!key && req.method === 'GET' && q.has('uploads')) {
      const prefix = q.get('prefix') || '';
      const items = [...uploads].filter(([, u]) => u.key.startsWith(prefix));
      return reply(200, `<ListMultipartUploadsResult><Bucket>${bucket}</Bucket><IsTruncated>false</IsTruncated>${items.map(([id, u]) => `<Upload><Key>${xmlEsc(u.key)}</Key><UploadId>${xmlEsc(id)}</UploadId><Initiated>${u.started}</Initiated></Upload>`).join('')}</ListMultipartUploadsResult>`, { 'Content-Type': 'application/xml' });
    }
    if (!key && req.method === 'GET') {
      const prefix = q.get('prefix') || '';
      const max = Math.min(1000, Number(q.get('max-keys') || 1000));
      const start = q.get('continuation-token') || '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > start).sort();
      const page = keys.slice(0, max);
      const more = keys.length > max;
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${xmlEsc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><IsTruncated>${more}</IsTruncated>${
        page.map((k) => { const o = objects.get(k); return `<Contents><Key>${xmlEsc(k)}</Key><LastModified>${o.modified}</LastModified><ETag>&quot;${o.etag}&quot;</ETag><Size>${o.body.length}</Size></Contents>`; }).join('')
      }${more ? `<NextContinuationToken>${xmlEsc(page[page.length - 1])}</NextContinuationToken>` : ''}</ListBucketResult>`;
      return reply(200, xml, { 'Content-Type': 'application/xml' });
    }

    // ---- multipart ----
    if (req.method === 'POST' && q.has('uploads')) {
      const id = crypto.randomBytes(12).toString('hex');
      uploads.set(id, { key, type: req.headers['content-type'] || 'application/octet-stream', parts: new Map(), started: now });
      return reply(200, `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEsc(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`, { 'Content-Type': 'application/xml' });
    }
    if (q.has('uploadId')) {
      const u = uploads.get(q.get('uploadId'));
      if (!u || u.key !== key) return err(404, 'NoSuchUpload');
      if (req.method === 'PUT' && q.has('partNumber')) {
        const etag = md5(body);
        u.parts.set(Number(q.get('partNumber')), { body, etag });
        return reply(200, '', { ETag: `"${etag}"` });
      }
      if (req.method === 'GET') {
        const parts = [...u.parts].sort((a, b) => a[0] - b[0]);
        return reply(200, `<ListPartsResult><IsTruncated>false</IsTruncated>${parts.map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>&quot;${p.etag}&quot;</ETag><Size>${p.body.length}</Size></Part>`).join('')}</ListPartsResult>`, { 'Content-Type': 'application/xml' });
      }
      if (req.method === 'DELETE') { uploads.delete(q.get('uploadId')); return reply(204); }
      if (req.method === 'POST') {
        const want = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>\s*<ETag>([^<]*)<\/ETag>/g)].map((m) => [Number(m[1]), m[2].replace(/&quot;|"/g, '')]);
        const bufs = [];
        for (const [n, etag] of want) {
          const p = u.parts.get(n);
          if (!p || p.etag !== etag) return err(400, 'InvalidPart', `morceau ${n}`);
          bufs.push(p.body);
        }
        const all = Buffer.concat(bufs);
        const etag = `${md5(Buffer.concat(want.map(([n]) => Buffer.from(u.parts.get(n).etag, 'hex'))))}-${want.length}`;
        objects.set(key, { body: all, type: u.type, etag, modified: now });
        uploads.delete(q.get('uploadId'));
        return reply(200, `<CompleteMultipartUploadResult><Key>${xmlEsc(key)}</Key><ETag>&quot;${etag}&quot;</ETag></CompleteMultipartUploadResult>`, { 'Content-Type': 'application/xml' });
      }
    }

    const o = objects.get(key);
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!o) return err(404, 'NoSuchKey');
      const headers = { 'Content-Type': q.get('response-content-type') || o.type, ETag: `"${o.etag}"`, 'Last-Modified': new Date(o.modified).toUTCString(), 'Accept-Ranges': 'bytes' };
      if (q.get('response-cache-control')) headers['Cache-Control'] = q.get('response-cache-control');
      if (q.get('response-content-disposition')) headers['Content-Disposition'] = q.get('response-content-disposition');
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (range && req.method === 'GET') {
        const size = o.body.length;
        let s; let e;
        if (range[1] === '') { s = Math.max(0, size - Number(range[2])); e = size - 1; } else { s = Number(range[1]); e = range[2] ? Math.min(size - 1, Number(range[2])) : size - 1; }
        return reply(206, o.body.subarray(s, e + 1), { ...headers, 'Content-Range': `bytes ${s}-${e}/${size}`, 'Content-Length': String(e - s + 1) });
      }
      return reply(200, o.body, { ...headers, 'Content-Length': String(o.body.length) });
    }
    if (req.method === 'PUT') {
      const im = req.headers['if-match'];
      const inm = req.headers['if-none-match'];
      if (im && (!o || im.replace(/"/g, '') !== o.etag)) return err(412, 'PreconditionFailed');
      if (inm === '*' && o) return err(412, 'PreconditionFailed');
      const src = req.headers['x-amz-copy-source'];
      if (src) {
        const sk = decodeURIComponent(src.replace(/^\/?[^/]+\//, ''));
        const so = objects.get(sk);
        if (!so) return err(404, 'NoSuchKey');
        objects.set(key, { ...so, modified: now });
        return reply(200, `<CopyObjectResult><ETag>&quot;${so.etag}&quot;</ETag></CopyObjectResult>`, { 'Content-Type': 'application/xml' });
      }
      const cmd5 = req.headers['content-md5'];
      if (cmd5 && Buffer.from(cmd5, 'base64').toString('hex') !== md5(body)) return err(400, 'BadDigest', 'Content-MD5 différent du contenu reçu');
      const etag = md5(body);
      objects.set(key, { body, type: req.headers['content-type'] || 'application/octet-stream', etag, modified: now });
      return reply(200, '', { ETag: `"${etag}"` });
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      return reply(204);
    }
    return err(405, 'MethodNotAllowed');
  });
  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, bucket, accessKeyId, secretAccessKey, objects, uploads, log, fault,
    /** Dépose un objet directement (sans passer par le site). */
    put(key, body, type = 'application/octet-stream', { etag } = {}) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      objects.set(key, { body: buf, type, etag: etag || md5(buf), modified: new Date().toISOString() });
    },
    get: (key) => objects.get(key)?.body ?? null,
    keys: (prefix = '') => [...objects.keys()].filter((k) => k.startsWith(prefix)).sort(),
    clear() { objects.clear(); uploads.clear(); log.length = 0; },
    close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(ok); }),
  };
}

// Lancement seul : `node test/helpers/fakes3.mjs` (port 5000), pratique avec `npm run dev` + DEV_S3_PROXY.
if (import.meta.url === `file://${process.argv[1]}`) {
  const s3 = await startFakeS3({ port: Number(process.env.PORT || 5000), checkSignature: process.env.CHECK_SIGNATURE !== '0' });
  console.log(`Faux S3 : ${s3.url} (bucket ${s3.bucket}, clés TESTKEY / TESTSECRET)`);
}
