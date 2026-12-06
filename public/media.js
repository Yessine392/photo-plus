// Analyse des fichiers (date de prise de vue, EXIF, lieu) et création des vignettes,
// entièrement dans le navigateur. L'original n'est jamais modifié.

const VIDEO_EXT = ['mov', 'mp4', 'm4v', '3gp', '3g2', 'webm', 'mkv', 'avi', 'mts', 'm2ts'];
const RAW_EXT = ['dng', 'cr2', 'cr3', 'nef', 'arw', 'raf', 'orf', 'rw2'];

export const ext = (name) => (/\.([a-z0-9]+)$/i.exec(name || '') || [])[1]?.toLowerCase() || '';
export const isVideoName = (name) => VIDEO_EXT.includes(ext(name));
export const kindOf = (file, name = file.name) =>
  (file.type || '').startsWith('video/') || isVideoName(name) ? 'video' : 'image';

const pad = (n) => String(n).padStart(2, '0');
/** Date JS → « AAAA-MM-JJTHH:MM:SS » à l'heure locale de l'appareil. */
export const localIso = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

function exifDate(s) {
  const m = /^(\d{4}):?(\d{2}):?(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s || '').trim());
  if (!m || m[1] === '0000') return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
}

/** Date lisible dans un nom de fichier : IMG_20240316_182207.jpg, 2024-03-16_xxx-main.jpg, Screenshot 2024-03-16 at 18.22.07… */
export function dateFromName(name) {
  const m = /(?:^|[^\d])(20\d{2}|19\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?:[-_ T.at]{1,4}(\d{2})[-_.:h]?(\d{2})[-_.:m]?(\d{2}))?/.exec(name || '');
  if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
  const hasTime = m[4] && +m[4] < 24 && +m[5] < 60 && +m[6] < 60;
  return `${m[1]}-${m[2]}-${m[3]}T${hasTime ? `${m[4]}:${m[5]}:${m[6]}` : '12:00:00'}`;
}

function gpsFromExif(t) {
  const conv = (v, ref) => {
    if (typeof v === 'number') return v * (ref === 'S' || ref === 'W' ? -1 : 1);
    if (!Array.isArray(v)) return null;
    const [d, m = 0, s = 0] = v.map(Number);
    return (d + m / 60 + s / 3600) * (ref === 'S' || ref === 'W' ? -1 : 1);
  };
  const lat = conv(t.GPSLatitude, t.GPSLatitudeRef);
  const lon = conv(t.GPSLongitude, t.GPSLongitudeRef);
  return lat != null && lon != null && isFinite(lat) && isFinite(lon) && !(lat === 0 && lon === 0)
    ? { lat: +lat.toFixed(6), lon: +lon.toFixed(6) }
    : null;
}

// --- Vidéos MP4 / MOV : lecture de la boîte « moov » pour trouver la date ---------------
async function readBoxes(blob, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end && boxes.length < 500) {
    const h = new DataView(await blob.slice(pos, pos + 16).arrayBuffer());
    let size = h.getUint32(0);
    const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
    let header = 8;
    if (size === 1 && h.byteLength >= 16) {
      size = Number(h.getBigUint64(8));
      header = 16;
    } else if (size === 0) size = end - pos;
    if (size < header) break;
    boxes.push({ type, start: pos, size, header });
    pos += size;
  }
  return boxes;
}

async function videoInfo(blob) {
  const out = {};
  try {
    const top = await readBoxes(blob, 0, blob.size);
    const moov = top.find((b) => b.type === 'moov');
    if (!moov || moov.size > 64 * 1024 * 1024) return out;
    const buf = new Uint8Array(await blob.slice(moov.start, moov.start + moov.size).arrayBuffer());
    // 1) Date Apple avec fuseau (com.apple.quicktime.creationdate) : heure locale exacte.
    const text = new TextDecoder('latin1').decode(buf);
    const apple = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})([+-]\d{2}:?\d{2}|Z)/.exec(text);
    if (text.includes('com.apple.quicktime.creationdate') && apple) {
      out.date = apple[1];
      out.dateSource = 'video-apple';
    }
    const iso6709 = /([+-]\d{1,2}\.\d+)([+-]\d{1,3}\.\d+)(?:[+-]\d+(?:\.\d+)?)?\//.exec(text);
    if (iso6709) out.gps = { lat: +(+iso6709[1]).toFixed(6), lon: +(+iso6709[2]).toFixed(6) };
    const model = /com\.apple\.quicktime\.model/.test(text);
    if (model) out.camera = 'Apple';
    // 2) mvhd (UTC, secondes depuis 1904).
    if (!out.date) {
      const i = text.indexOf('mvhd');
      if (i > 0) {
        const dv = new DataView(buf.buffer, buf.byteOffset + i + 4);
        const version = dv.getUint8(0);
        const secs = version === 1 ? Number(dv.getBigUint64(4)) : dv.getUint32(4);
        const ms = (secs - 2082844800) * 1000;
        if (secs > 0 && ms > Date.UTC(1995, 0, 1) && ms < Date.now() + 86400000) {
          out.date = localIso(new Date(ms));
          out.dateSource = 'video-mvhd';
        }
      }
    }
  } catch (e) {
    console.warn('Lecture vidéo', e);
  }
  return out;
}

/**
 * Lit la date de prise de vue et les métadonnées utiles.
 * Retourne { kind, date, dateSource, meta }
 */
export async function analyze(file, name = file.name) {
  const kind = kindOf(file, name);
  const meta = { originalName: name, size: file.size, type: file.type || '', kind };
  let date = null;
  let dateSource = null;
  if (kind === 'image') {
    try {
      const t = await window.exifr.parse(file, {
        tiff: true, exif: true, gps: true, ifd1: false, xmp: false, icc: false, iptc: false,
        reviveValues: false, translateValues: false, mergeOutput: true,
      });
      if (t) {
        date = exifDate(t.DateTimeOriginal) || exifDate(t.CreateDate) || exifDate(t.DateTimeDigitized) || exifDate(t.ModifyDate);
        if (date) dateSource = 'exif';
        meta.exif = {
          make: t.Make, model: t.Model, lens: t.LensModel,
          width: t.ExifImageWidth || t.ImageWidth, height: t.ExifImageHeight || t.ImageHeight,
          iso: t.ISO, fNumber: t.FNumber, exposure: t.ExposureTime, focal: t.FocalLength,
          offset: t.OffsetTimeOriginal || t.OffsetTime, software: t.Software,
        };
        Object.keys(meta.exif).forEach((k) => meta.exif[k] == null && delete meta.exif[k]);
        const gps = gpsFromExif(t);
        if (gps) meta.gps = gps;
      }
    } catch (e) {
      console.warn('EXIF illisible pour', name, e);
    }
  } else {
    const v = await videoInfo(file);
    if (v.date) { date = v.date; dateSource = v.dateSource; }
    if (v.gps) meta.gps = v.gps;
  }
  if (!date) {
    date = dateFromName(name);
    if (date) dateSource = 'nom';
  }
  if (!date && file.lastModified) {
    date = localIso(new Date(file.lastModified));
    dateSource = 'fichier';
  }
  meta.date = date;
  meta.dateSource = dateSource;
  return { kind, date, dateSource, meta };
}

// --- Vignettes -------------------------------------------------------------------------
// Le décodeur HEIC (heic2any) a besoin d'« eval » : il tourne isolé dans un cadre caché (/heic.html)
// qui a sa propre politique de sécurité, pour que le reste du site garde une CSP stricte.
let heicLib;
function loadHeic() {
  if (!heicLib) {
    heicLib = new Promise((resolve, reject) => {
      const f = document.createElement('iframe');
      f.src = '/heic.html';
      f.hidden = true;
      f.setAttribute('aria-hidden', 'true');
      f.tabIndex = -1;
      const pending = new Map();
      let n = 0;
      const timer = setTimeout(() => reject(new Error('Décodeur HEIC indisponible')), 30000);
      window.addEventListener('message', (e) => {
        if (e.origin !== location.origin || e.source !== f.contentWindow) return;
        if (e.data === 'ready') {
          clearTimeout(timer);
          resolve(({ blob, toType = 'image/jpeg', quality = 0.9 }) => new Promise((ok, ko) => {
            const id = ++n;
            pending.set(id, { ok, ko });
            f.contentWindow.postMessage({ id, blob, toType, quality }, location.origin);
          }));
          return;
        }
        const p = e.data && pending.get(e.data.id);
        if (!p) return;
        pending.delete(e.data.id);
        if (e.data.error) p.ko(new Error(e.data.error)); else p.ok(e.data.blob);
      });
      document.body.appendChild(f);
    });
    heicLib.catch(() => { heicLib = null; });
  }
  return heicLib;
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image illisible par ce navigateur'));
    img.src = src;
  });
}

function toJpeg(source, w, h, max, quality) {
  const scale = Math.min(1, max / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, cw, ch);
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('Conversion JPEG impossible'))), 'image/jpeg', quality),
  );
}

async function fromDrawable(src, w, h) {
  return {
    thumb: await toJpeg(src, w, h, 480, 0.8),
    preview: await toJpeg(src, w, h, 2048, 0.86),
    width: w,
    height: h,
  };
}

async function imageDerivatives(blob, name) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    return await fromDrawable(img, img.naturalWidth, img.naturalHeight);
  } catch (e) {
    const e2 = ext(name);
    if (['heic', 'heif', 'hif'].includes(e2) || /hei[cf]/.test(blob.type)) {
      const heic2any = await loadHeic();
      let jpeg = await heic2any({ blob, toType: 'image/jpeg', quality: 0.9 });
      if (Array.isArray(jpeg)) jpeg = jpeg[0];
      const u2 = URL.createObjectURL(jpeg);
      try {
        const img = await loadImage(u2);
        return await fromDrawable(img, img.naturalWidth, img.naturalHeight);
      } finally {
        URL.revokeObjectURL(u2);
      }
    }
    if (RAW_EXT.includes(e2)) {
      // RAW : on utilise l'aperçu JPEG intégré au fichier.
      const t = await window.exifr.thumbnail(blob);
      if (t) {
        const u3 = URL.createObjectURL(new Blob([t], { type: 'image/jpeg' }));
        try {
          const img = await loadImage(u3);
          return await fromDrawable(img, img.naturalWidth, img.naturalHeight);
        } finally {
          URL.revokeObjectURL(u3);
        }
      }
    }
    throw e;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Image fixe d'une vidéo (fichier local ou URL distante). */
export function videoFrame(src, { remote = false } = {}) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    if (remote) v.crossOrigin = 'anonymous';
    const timer = setTimeout(() => done(new Error('Vidéo trop longue à lire')), 45000);
    const done = (err, val) => {
      clearTimeout(timer);
      v.removeAttribute('src');
      v.load();
      err ? reject(err) : resolve(val);
    };
    v.onerror = () => done(new Error('Format vidéo non lisible par ce navigateur'));
    v.onloadedmetadata = () => {
      v.currentTime = Math.min(1, (v.duration || 2) / 4);
    };
    v.onseeked = async () => {
      try {
        if (!v.videoWidth) throw new Error('Vidéo sans image');
        const thumb = await toJpeg(v, v.videoWidth, v.videoHeight, 480, 0.8);
        const preview = await toJpeg(v, v.videoWidth, v.videoHeight, 1280, 0.85);
        done(null, { thumb, preview, width: v.videoWidth, height: v.videoHeight, duration: v.duration });
      } catch (e) {
        done(e);
      }
    };
    v.src = src;
    v.load();
  });
}

/** Crée vignette + aperçu JPEG. Retourne null si le navigateur ne sait pas décoder ce format. */
export async function derivatives(blob, name, kind = kindOf(blob, name)) {
  try {
    if (kind === 'video') {
      const url = URL.createObjectURL(blob);
      try {
        return await videoFrame(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    return await imageDerivatives(blob, name);
  } catch (e) {
    console.warn('Vignette impossible pour', name, e);
    return null;
  }
}

/**
 * Photo animée Android (Google « Motion Photo », Samsung) : la courte vidéo MP4 est collée à la fin du JPEG.
 * On la recopie à part (v/<base>.mp4) pour pouvoir la lire ; le fichier original n'est pas modifié.
 * Renvoie un Blob vidéo, ou null.
 */
export async function motionVideo(blob, name) {
  if (!/^(jpe?g|heic|heif)$/.test(ext(name)) || blob.size > 80e6 || blob.size < 20000) return null;
  const head = new TextDecoder('latin1').decode(await blob.slice(0, 256 * 1024).arrayBuffer());
  if (!/MotionPhoto|MicroVideo|MotionPhoto_Data/i.test(head)) {
    // Samsung peut ne rien annoncer au début : on regarde la fin du fichier
    const tail = new TextDecoder('latin1').decode(await blob.slice(Math.max(0, blob.size - 64)).arrayBuffer());
    if (!/SEFT/.test(tail)) return null;
  }
  const buf = new Uint8Array(await blob.arrayBuffer());
  const isFtyp = (i) => i >= 0 && i + 8 <= buf.length && buf[i + 4] === 0x66 && buf[i + 5] === 0x74 && buf[i + 6] === 0x79 && buf[i + 7] === 0x70;
  let start = -1;
  const off = /MicroVideoOffset="(\d+)"/.exec(head) || /Semantic="MotionPhoto"[^>]*?Length="(\d+)"/.exec(head) || /Length="(\d+)"[^>]*?Semantic="MotionPhoto"/.exec(head);
  if (off) {
    const s = buf.length - Number(off[1]);
    if (isFtyp(s)) start = s;
  }
  if (start < 0) {
    // repli : premier « ftyp » plausible après la partie JPEG
    for (let i = Math.floor(buf.length * 0.1); i < buf.length - 8; i++) {
      if (buf[i + 4] === 0x66 && isFtyp(i)) {
        const size = (buf[i] << 24) | (buf[i + 1] << 16) | (buf[i + 2] << 8) | buf[i + 3];
        if (size >= 8 && size <= 64) { start = i; break; }
      }
    }
  }
  if (start < 0 || buf.length - start < 10000) return null;
  return new Blob([buf.subarray(start)], { type: 'video/mp4' });
}
