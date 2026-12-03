// Import des Souvenirs Snapchat depuis l'export « Mes données » (fichiers mydata~….zip).
// Les fichiers sont lus directement dans les ZIP (sans les décompresser sur le disque),
// envoyés tels quels, et datés grâce à memories_history.json.
import { localIso, dateFromName } from './media.js';

let zipLib;
function loadZip() {
  if (!zipLib) {
    zipLib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/zip.js';
      s.onload = () => {
        window.zip.configure({ useWebWorkers: false });
        resolve(window.zip);
      };
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  return zipLib;
}

const MEDIA_RE = /\.(jpe?g|png|webp|heic|mp4|mov|m4v)$/i;
const isVideo = (n) => /\.(mp4|mov|m4v)$/i.test(n);

/** « 2024-03-15 18:22:07 UTC » → millisecondes UTC. */
function parseUtc(s) {
  const m = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s || '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

function parseHistory(text) {
  const data = JSON.parse(text);
  const list = data['Saved Media'] || data.SavedMedia || (Array.isArray(data) ? data : []);
  return list
    .map((e) => {
      const ms = parseUtc(e.Date);
      const loc = /(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/.exec(e.Location || '');
      const gps = loc && !(+loc[1] === 0 && +loc[2] === 0) ? { lat: +loc[1], lon: +loc[2] } : null;
      return ms ? { ms, video: /video/i.test(e['Media Type'] || ''), gps, used: false } : null;
    })
    .filter(Boolean);
}

/**
 * Associe un fichier à une entrée de memories_history.json.
 * Le nom ne donne que le jour ; l'heure vient de la date du fichier dans le ZIP
 * (heure locale ou UTC selon les cas) : on accepte un décalage de fuseau
 * multiple de 15 min, à 3 secondes près.
 */
function match(history, { wall, video, day }) {
  if (wall == null) return null;
  let best = null;
  for (const h of history) {
    if (h.used || h.video !== video) continue;
    if (day != null && Math.abs(h.ms - day) > 2 * 86400000) continue;
    const diff = wall - h.ms;
    if (Math.abs(diff) > 14.5 * 3600000) continue;
    const q = 15 * 60000;
    const r = ((diff % q) + q) % q;
    const off = Math.min(r, q - r);
    if (off > 3000) continue;
    const score = off * 1e6 + Math.abs(diff);
    if (!best || score < best.score) best = { h, score };
  }
  if (best) best.h.used = true;
  return best && best.h;
}

const wallMs = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());

async function collect(files, { overlays }) {
  const zip = await loadZip();
  const media = [];
  let historyText = null;
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) {
      const reader = new zip.ZipReader(new zip.BlobReader(f));
      const entries = await reader.getEntries();
      for (const e of entries) {
        if (e.directory) continue;
        const base = e.filename.split('/').pop();
        if (base === 'memories_history.json') historyText = await e.getData(new zip.TextWriter());
        else if (MEDIA_RE.test(base) && /(^|\/)memories\//.test(e.filename)) {
          media.push({ name: base, size: e.uncompressedSize, wall: e.lastModDate ? wallMs(e.lastModDate) : null, entry: e });
        }
      }
    } else if (f.name === 'memories_history.json') {
      historyText = await f.text();
    } else if (MEDIA_RE.test(f.name)) {
      media.push({ name: f.name, size: f.size, wall: f.lastModified ? wallMs(new Date(f.lastModified)) : null, file: f });
    }
  }
  const history = historyText ? parseHistory(historyText) : [];
  const keep = media.filter((m) => overlays || !/-overlay\./i.test(m.name));
  let matched = 0;
  const entries = keep.map((m) => {
    const fromName = dateFromName(m.name);
    const day = fromName ? Date.parse(fromName.slice(0, 10) + 'T00:00:00Z') : null;
    const h = history.length ? match(history, { wall: m.wall, video: isVideo(m.name), day }) : null;
    let date;
    let dateSource;
    const meta = { source: 'Snapchat (Souvenirs)' };
    if (h) {
      matched++;
      date = localIso(new Date(h.ms));
      dateSource = 'snapchat';
      if (h.gps) meta.gps = h.gps;
      meta.snapchatDateUtc = new Date(h.ms).toISOString();
    } else if (fromName) {
      date = fromName;
      dateSource = 'nom';
    }
    return {
      name: m.name,
      size: m.size,
      source: 'Snapchat',
      preset: date ? { date, dateSource, meta } : { meta },
      ...(m.file
        ? { blob: m.file }
        : { getBlob: () => m.entry.getData(new zip.BlobWriter(isVideo(m.name) ? 'video/mp4' : 'image/jpeg')) }),
    };
  });
  return { entries, matched, historyCount: history.length, hasHistory: !!historyText };
}

export function openSnapImport({ dialog, enqueue, toast, files }) {
  const run = async (list, overlays) => {
    toast('Lecture de l’export Snapchat…', 60000);
    try {
      const r = await collect(list, { overlays });
      if (!r.entries.length) {
        toast('Aucun Souvenir trouvé. Choisis les fichiers mydata~….zip (tous les morceaux).', 8000);
        return;
      }
      toast(
        `${r.entries.length} Souvenirs trouvés` +
          (r.hasHistory ? ` · ${r.matched} datés à la seconde près` : ' · memories_history.json absent : dates au jour près'),
        8000,
      );
      enqueue(r.entries);
    } catch (e) {
      console.error(e);
      toast(`Import impossible : ${e.message}`, 8000);
    }
  };
  if (files) return run(files, false);
  const d = dialog(`
    <h2>Importer mes Souvenirs Snapchat</h2>
    <p>Snapchat ne permet pas de connecter un compte. Il faut passer par l’export officiel (gratuit) :</p>
    <ol>
      <li>Sur <strong>accounts.snapchat.com</strong> (ou Snapchat → Paramètres → Mes données), active <strong>Exporter vos Souvenirs</strong> et <strong>Exporter les fichiers JSON</strong>, sans filtre de dates, puis valide.</li>
      <li>Quand l’e-mail arrive (quelques heures à quelques jours), télécharge <strong>tous</strong> les fichiers <code>mydata~….zip</code> sans les renommer.</li>
      <li>Choisis-les tous ici (de préférence depuis un ordinateur). Rien n’est recompressé : les photos et vidéos sont envoyées telles quelles, datées grâce à <code>memories_history.json</code>, avec le lieu quand Snapchat l’a enregistré.</li>
    </ol>
    <label class="check"><input type="checkbox" id="snapOverlays"> Garder aussi les calques (textes, stickers) en fichiers séparés</label>
    <p class="note">Les doublons sont ignorés : tu peux relancer l’import sans risque.</p>
    <div class="row">
      <button class="btn" value="cancel">Annuler</button>
      <button class="btn primary" type="button" id="snapPick">Choisir les fichiers…</button>
    </div>
    <input type="file" id="snapFiles" multiple hidden accept=".zip,.json,image/*,video/*">`);
  const input = d.querySelector('#snapFiles');
  d.querySelector('#snapPick').onclick = () => input.click();
  input.onchange = () => {
    const list = [...input.files];
    const overlays = d.querySelector('#snapOverlays').checked;
    d.close('go');
    run(list, overlays);
  };
}
