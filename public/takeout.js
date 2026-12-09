// Import Google Photos depuis Google Takeout (takeout.google.com) : fichiers takeout-….zip ou dossier décompressé.
// Les photos et vidéos sont envoyées telles quelles (originaux). Google range la date de prise de vue et le lieu
// dans un petit fichier .json à côté de chaque photo (« IMG_1234.JPG.supplemental-metadata.json », ou
// « IMG_1234.JPG.json » dans les anciens exports) : on s'en sert quand la photo n'a pas sa date EXIF
// (captures, photos reçues sur WhatsApp, vidéos…). Les albums Google deviennent des albums Photo +,
// et les favoris Google des favoris.
import { localIso } from './media.js';

let zipLib;
function loadZip() {
  if (!zipLib) {
    zipLib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/zip.js';
      s.onload = () => { window.zip.configure({ useWebWorkers: false }); resolve(window.zip); };
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  return zipLib;
}

const MEDIA_RE = /\.(jpe?g|png|webp|heic|heif|gif|avif|tiff?|dng|cr2|cr3|nef|arw|raf|orf|rw2|mp4|mov|m4v|3gp|webm|avi|mkv|mts)$/i;
const VIDEO_RE = /\.(mp4|mov|m4v|3gp|webm|avi|mkv|mts)$/i;
const MEDIA_EXT = MEDIA_RE.source.slice(3, -2); // « jpe?g|png|… »
// Dossiers « année » et dossiers spéciaux : pas des albums
const NOT_ALBUM = /^(photos (from|de|del|von|da|van) \d{4}|archive|archiv|archivio|trash|bin|corbeille|papierkorb|papelera|cestino|failed videos|vidéos ayant échoué)$/i;

/** Un fichier de l'export : { path, name, dir, size, getBlob | blob, text? } */
export const looksLikeTakeout = (files) => files.some((f) => /^takeout-.*\.zip$/i.test(f.name) || /\.supplemental-metad[a-z-]*\.json$/i.test(f.name)
  || /(^|\/)(Google Photos|Google Foto|Google Fotos)\//i.test(f.webkitRelativePath || f.path || ''));

async function listFiles(files) {
  const zip = await loadZip();
  const out = [];
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) {
      const reader = new zip.ZipReader(new zip.BlobReader(f));
      for (const e of await reader.getEntries()) {
        if (e.directory) continue;
        const path = e.filename;
        out.push({ path, size: e.uncompressedSize, read: (type) => e.getData(type === 'text' ? new zip.TextWriter() : new zip.BlobWriter(VIDEO_RE.test(path) ? 'video/mp4' : '')) });
      }
    } else {
      const path = f.webkitRelativePath || f.path || f.name;
      out.push({ path, size: f.size, file: f, read: (type) => (type === 'text' ? f.text() : Promise.resolve(f)) });
    }
  }
  for (const x of out) {
    const i = x.path.lastIndexOf('/');
    x.dir = i >= 0 ? x.path.slice(0, i) : '';
    x.name = x.path.slice(i + 1);
  }
  return out;
}

/** Nom de la photo décrite par un fichier .json (sans le dossier), ou null. */
export function mediaNameOfJson(jsonName) {
  let k = jsonName.replace(/\.json$/i, '');
  const dup = /\((\d+)\)$/.exec(k);
  if (dup) k = k.slice(0, -dup[0].length);
  // « .supplemental-metadata », éventuellement coupé (Google limite les noms à 51 caractères)
  const m = new RegExp(`^(.*\\.(?:${MEDIA_EXT}))(\\.[a-z-]*)?$`, 'i').exec(k);
  if (!m) return null;
  k = m[1];
  if (dup) k = k.replace(/(\.[^.]+)$/, `(${dup[1]})$1`);
  return k;
}

function metaOf(j) {
  const ts = Number(j?.photoTakenTime?.timestamp || 0);
  const g = [j.geoDataExif, j.geoData].find((x) => x && (Math.abs(x.latitude) > 1e-6 || Math.abs(x.longitude) > 1e-6));
  return {
    ms: ts > 0 ? ts * 1000 : null,
    gps: g ? { lat: g.latitude, lon: g.longitude, ...(g.altitude ? { alt: g.altitude } : {}) } : null,
    title: j.title || null,
    desc: j.description || '',
    fav: !!j.favorited,
    people: (j.people || []).map((p) => p && p.name).filter(Boolean),
  };
}

const stem = (n) => n.replace(/\.[^.]+$/, '').toLowerCase();

async function collect(files, { edited }) {
  const all = await listFiles(files);
  const jsons = all.filter((x) => /\.json$/i.test(x.name));
  const media = all.filter((x) => MEDIA_RE.test(x.name) && !/^\./.test(x.name));
  // descriptions des photos, rangées par dossier
  const byName = new Map(); // dir/nom → meta
  const byTitle = new Map(); // dir/titre → meta (null si ambigu)
  const byStem = new Map(); // dir/nom sans extension → meta (vidéo d'une Live Photo / photo animée)
  const albumTitle = new Map(); // dir → titre de l'album (metadata.json)
  for (const j of jsons) {
    if (j.size > 2e6) continue;
    let data;
    try { data = JSON.parse(await j.read('text')); } catch { continue; }
    if (/^(metadata|métadonnées|metadaten)\.json$/i.test(j.name) || (data && data.title && !data.photoTakenTime && data.date)) {
      if (data && data.title) albumTitle.set(j.dir, data.title);
      continue;
    }
    if (!data || !data.photoTakenTime) continue;
    const m = metaOf(data);
    const n = mediaNameOfJson(j.name);
    if (n) byName.set(`${j.dir}/${n}`.toLowerCase(), m);
    if (m.title) {
      const k = `${j.dir}/${m.title}`.toLowerCase();
      byTitle.set(k, byTitle.has(k) ? null : m);
      byStem.set(`${j.dir}/${stem(m.title)}`, m);
    }
  }
  const find = (x) => {
    const dir = x.dir.toLowerCase();
    const n = x.name.toLowerCase();
    return byName.get(`${dir}/${n}`) || byTitle.get(`${dir}/${n}`)
      || byName.get(`${dir}/${n.replace(/-(edited|modifié|bearbeitet|editado|modificato)(\.[^.]+)$/, '$2')}`)
      || byStem.get(`${dir}/${stem(n).replace(/\(\d+\)$/, '')}`) || null;
  };
  const albums = new Map(); // titre → [index des entrées]
  const favs = [];
  let dated = 0;
  let skippedEdited = 0;
  const entries = [];
  for (const x of media) {
    if (!edited && /-(edited|modifié|bearbeitet|editado|modificato)\.[^.]+$/i.test(x.name)) { skippedEdited++; continue; }
    const m = find(x);
    const folder = x.dir.split('/').pop() || '';
    const album = albumTitle.get(x.dir) || (folder && !NOT_ALBUM.test(folder) && !/^(google photos|google foto|google fotos|takeout)$/i.test(folder) ? folder : null);
    const meta = { source: 'Google Photos (Takeout)' };
    let preset = { meta };
    if (m) {
      if (m.gps) meta.gps = m.gps;
      if (m.desc) meta.description = String(m.desc).slice(0, 2000);
      if (m.people.length) meta.people = m.people.slice(0, 20);
      if (m.ms) {
        dated++;
        meta.googleTakenUtc = new Date(m.ms).toISOString();
        // la date EXIF de la photo reste prioritaire (elle est à l'heure locale du lieu de prise de vue)
        preset = { date: localIso(new Date(m.ms)), dateSource: 'google', soft: true, meta };
      }
    }
    const i = entries.length;
    if (album) { if (!albums.has(album)) albums.set(album, []); albums.get(album).push(i); }
    if (m && m.fav) favs.push(i);
    entries.push({
      name: x.name,
      size: x.size,
      source: 'Google Photos',
      preset,
      ...(x.file ? { blob: x.file } : { getBlob: () => x.read('blob') }),
    });
  }
  return { entries, albums, favs, dated, skippedEdited };
}

/**
 * `enqueue` envoie les fichiers ; `onAllDone(bs)` reçoit, une fois tout envoyé, l'identifiant de chaque élément
 * (null s'il a échoué) pour créer les albums et les favoris.
 */
export function openTakeoutImport({ dialog, enqueue, toast, files, addAlbumsAndFavs }) {
  const run = async (list, edited) => {
    toast('Lecture de l’export Google Photos…', 120000);
    try {
      const r = await collect(list, { edited });
      if (!r.entries.length) { toast('Aucune photo trouvée. Choisis les fichiers takeout-….zip (tous les morceaux) ou le dossier décompressé.', 9000); return; }
      toast(`${r.entries.length} photos et vidéos trouvées · ${r.dated} datées par Google${r.albums.size ? ` · ${r.albums.size} album${r.albums.size > 1 ? 's' : ''}` : ''}${r.skippedEdited ? ` · ${r.skippedEdited} copies retouchées ignorées` : ''}`, 9000);
      const bs = new Array(r.entries.length).fill(null);
      let left = r.entries.length;
      const finish = () => {
        if (--left > 0) return;
        const albums = [...r.albums].map(([name, idx]) => ({ name, items: [...new Set(idx.map((i) => bs[i]).filter(Boolean))] })).filter((a) => a.items.length);
        const favs = [...new Set(r.favs.map((i) => bs[i]).filter(Boolean))];
        if (albums.length || favs.length) addAlbumsAndFavs(albums, favs).catch((e) => toast(`Albums non créés : ${e.message}`, 8000));
      };
      enqueue(r.entries.map((en, i) => ({ ...en, onDone: (b) => { bs[i] = b || null; finish(); } })));
    } catch (e) {
      console.error(e);
      toast(`Import impossible : ${e.message}`, 9000);
    }
  };
  if (files) return run(files, false);
  const d = dialog(`
    <h2>Importer depuis Google Photos</h2>
    <p>Google ne permet pas de brancher un compte directement : on passe par l’export officiel, gratuit.</p>
    <ol>
      <li>Va sur <a href="https://takeout.google.com" target="_blank" rel="noopener"><strong>takeout.google.com</strong></a> → <strong>Tout désélectionner</strong> → coche seulement <strong>Google Photos</strong>.</li>
      <li><strong>Étape suivante</strong> → envoi par lien, export unique, fichiers <code>.zip</code> de <strong>50 Go</strong> (moins de morceaux) → <strong>Créer une exportation</strong>.</li>
      <li>Quand l’e-mail arrive (quelques heures à quelques jours), télécharge <strong>tous</strong> les fichiers <code>takeout-….zip</code>.</li>
      <li>Choisis-les tous ici, de préférence depuis un ordinateur (ou le dossier déjà décompressé).</li>
    </ol>
    <p class="note">Les originaux sont envoyés tels quels. Les dates et lieux viennent des fichiers .json de Google quand la photo ne les a pas. Tes albums Google deviennent des albums ici, tes favoris restent favoris. Les doublons sont ignorés : tu peux relancer sans risque.</p>
    <label class="check"><input type="checkbox" id="toEdited"> Garder aussi les copies retouchées dans Google Photos (« -modifié »)</label>
    <div class="row">
      <button class="btn" value="cancel">Annuler</button>
      <button class="btn" type="button" id="toDir">Un dossier…</button>
      <button class="btn primary" type="button" id="toPick">Les fichiers .zip…</button>
    </div>
    <input type="file" id="toFiles" multiple hidden accept=".zip,.json,image/*,video/*">
    <input type="file" id="toFolder" webkitdirectory multiple hidden>`);
  const pick = (input) => () => {
    const list = [...input.files];
    const edited = d.querySelector('#toEdited').checked;
    d.close('go');
    run(list, edited);
  };
  const a = d.querySelector('#toFiles');
  const b = d.querySelector('#toFolder');
  d.querySelector('#toPick').onclick = () => a.click();
  d.querySelector('#toDir').onclick = () => b.click();
  a.onchange = pick(a);
  b.onchange = pick(b);
}
