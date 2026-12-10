// Envoi en plusieurs morceaux (API « multipart » de S3, gérée par Cloudflare R2 et Backblaze B2).
// Chaque morceau part directement du téléphone vers le stockage avec une URL signée ; si le réseau coupe,
// seuls les morceaux manquants sont renvoyés, même après avoir fermé la page.
import { makeSigner } from './r2.js';

const MB = 1024 * 1024;
export const MULTIPART_MIN = 48 * MB; // en dessous, un envoi simple suffit

/** Taille des morceaux : 16 Mo, plus si le fichier dépasse 16 Go (maximum 10 000 morceaux, on vise 1 000). */
export function partSizeFor(size) {
  return Math.max(16 * MB, Math.ceil(size / 1000 / MB) * MB);
}

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); // les guillemets de l'ETag restent tels quels
const xmlUnesc = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function call(method, key, query, { headers = {}, body } = {}) {
  const url = makeSigner({ expires: 300 }).presign(method, key, { query, headers });
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  if (!res.ok) {
    const e = new Error(`Stockage (morceaux) : HTTP ${res.status} ${text.slice(0, 200)}`);
    e.status = res.status;
    throw e;
  }
  return text;
}

export async function initMultipart(key, type) {
  const headers = { 'content-type': /^[\w.+-]+\/[\w.+-]+$/.test(type || '') ? type : 'application/octet-stream' };
  const xml = await call('POST', key, { uploads: '' }, { headers });
  const m = /<UploadId>([^<]+)<\/UploadId>/.exec(xml);
  if (!m) throw new Error('Stockage : identifiant d’envoi manquant');
  return xmlUnesc(m[1]);
}

/** URL signées (12 h) pour envoyer les morceaux demandés. */
export function signParts(key, uploadId, numbers) {
  const signer = makeSigner({ expires: 12 * 3600 });
  const out = {};
  for (const n of numbers) out[n] = signer.presign('PUT', key, { query: { partNumber: String(n), uploadId } });
  return out;
}

/** Morceaux déjà reçus par le stockage : [{ n, etag, size }]. */
export async function listParts(key, uploadId) {
  const out = [];
  let marker = '0';
  for (let page = 0; page < 20; page++) {
    const xml = await call('GET', key, { uploadId, 'max-parts': '1000', 'part-number-marker': marker });
    for (const m of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
      const n = Number((/<PartNumber>(\d+)<\/PartNumber>/.exec(m[1]) || [])[1]);
      const etag = xmlUnesc((/<ETag>([^<]*)<\/ETag>/.exec(m[1]) || [])[1] || '');
      const size = Number((/<Size>(\d+)<\/Size>/.exec(m[1]) || [])[1] || 0);
      if (n) out.push({ n, etag, size });
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) break;
    marker = (/<NextPartNumberMarker>(\d+)<\/NextPartNumberMarker>/.exec(xml) || [])[1];
    if (!marker) break;
  }
  return out;
}

export async function completeMultipart(key, uploadId, parts) {
  const body = `<CompleteMultipartUpload>${parts
    .sort((a, b) => a.n - b.n)
    .map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${xmlEsc(p.etag.startsWith('"') ? p.etag : `"${p.etag}"`)}</ETag></Part>`)
    .join('')}</CompleteMultipartUpload>`;
  const xml = await call('POST', key, { uploadId }, { headers: { 'content-type': 'application/xml' }, body });
  // S3 peut répondre 200 avec une erreur dans le corps
  if (/<Error>/.test(xml)) throw new Error(`Stockage : assemblage refusé ${(/<Message>([^<]*)/.exec(xml) || [])[1] || ''}`);
}

export async function abortMultipart(key, uploadId) {
  await call('DELETE', key, { uploadId }).catch((e) => { if (e.status !== 404) throw e; });
}

/** Envois en morceaux commencés mais jamais terminés (ils occupent de la place chez le stockage) : [{ key, uploadId, started }]. */
export async function listUploads(prefix) {
  const out = [];
  let km = ''; let um = '';
  for (let page = 0; page < 20; page++) {
    const query = { uploads: '', prefix, 'max-uploads': '1000' };
    if (km) { query['key-marker'] = km; query['upload-id-marker'] = um; }
    const xml = await call('GET', null, query);
    for (const m of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
      const key = xmlUnesc((/<Key>([^<]*)<\/Key>/.exec(m[1]) || [])[1] || '');
      const uploadId = xmlUnesc((/<UploadId>([^<]*)<\/UploadId>/.exec(m[1]) || [])[1] || '');
      const started = (/<Initiated>([^<]*)<\/Initiated>/.exec(m[1]) || [])[1] || null;
      if (key && uploadId) out.push({ key, uploadId, started });
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) break;
    km = xmlUnesc((/<NextKeyMarker>([^<]*)<\/NextKeyMarker>/.exec(xml) || [])[1] || '');
    um = xmlUnesc((/<NextUploadIdMarker>([^<]*)<\/NextUploadIdMarker>/.exec(xml) || [])[1] || '');
    if (!km) break;
  }
  return out;
}
