// Export de toute la photothèque en local, sans aucune perte : les originaux sont copiés octet pour octet,
// rangés par année/mois, et chaque fichier est vérifié (taille + empreinte MD5 quand elle est connue).
// - Chrome / Edge (ordinateur) : écriture directe dans un dossier choisi, reprise possible (les fichiers déjà copiés sont sautés).
// - Ailleurs (iPhone, Firefox…) : archives .zip de ~500 Mo à télécharger l'une après l'autre.
import { MD5 } from './md5.js';

const MONTHS = ['01-janvier', '02-fevrier', '03-mars', '04-avril', '05-mai', '06-juin', '07-juillet', '08-aout', '09-septembre', '10-octobre', '11-novembre', '12-decembre'];
const PART = 500 * 1024 * 1024;

function folderOf(b) {
  const y = b.slice(0, 4);
  if (y === '0000') return ['Sans date'];
  return [y, MONTHS[+b.slice(4, 6) - 1] || b.slice(4, 6)];
}
function dateOf(b) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(b);
  return m && m[1] !== '0000' ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : new Date();
}
/** Chemins uniques et stables (même résultat à chaque export, pour pouvoir reprendre). */
function assignPaths(items) {
  const used = new Set();
  for (const it of items) {
    const dir = folderOf(it.b);
    let name = it.n;
    let p = [...dir, name].join('/');
    if (used.has(p.toLowerCase())) {
      name = `${it.b.slice(0, 15)}_${it.n}`;
      p = [...dir, name].join('/');
    }
    let k = 2;
    while (used.has(p.toLowerCase())) { p = [...dir, name.replace(/(\.[^.]*)?$/, ` (${k++})$1`)].join('/'); }
    used.add(p.toLowerCase());
    it.dir = dir;
    it.path = p;
    it.file = p.split('/').pop();
  }
}

export async function openExport({ api, dialog, toast, fmtSize, esc, lib, byB }) {
  toast('Préparation de l’export…', 20000);
  let items;
  try { items = (await api('/api/export')).items; } catch (e) { toast(`Export impossible : ${e.message}`); return; }
  document.getElementById('toast').hidden = true;
  if (!items.length) { toast('Aucune photo à exporter.'); return; }
  assignPaths(items);
  const total = items.reduce((s, it) => s + it.s, 0);
  const canDir = typeof window.showDirectoryPicker === 'function';

  const d = dialog(`<h2>Exporter toute ma photothèque</h2>
    <p><b>${items.length.toLocaleString('fr-FR')} fichiers · ${fmtSize(total)}</b></p>
    <p class="muted">Copie exacte de tes originaux (HEIC, RAW, vidéos…), sans aucune recompression, rangés par année et par mois. Chaque fichier est vérifié après copie. Un fichier <code>Photo+ export.json</code> garde tes albums, favoris et dates.</p>
    ${canDir
      ? '<p class="muted">Choisis un dossier sur ton ordinateur ou un disque externe. Si l’export est interrompu, relance-le dans le même dossier : ce qui est déjà copié est sauté.</p>'
      : `<p class="muted">Ton navigateur ne permet pas d’écrire dans un dossier : l’export se fait en ${Math.max(1, Math.ceil(total / PART))} archive(s) .zip d’environ 500 Mo, à télécharger l’une après l’autre. Pour une grosse photothèque, Chrome ou Edge sur ordinateur est plus pratique.</p>`}
    <div id="exProg" hidden>
      <div class="usage"><div id="exBar" style="width:0%"></div></div>
      <p id="exTxt" class="muted"></p>
      <div id="exParts" class="tr-list"></div>
    </div>
    <div class="row"><button class="btn" value="no" id="exClose">Fermer</button><button class="btn primary" type="button" id="exGo">${canDir ? 'Choisir le dossier…' : 'Préparer les archives'}</button></div>`);
  const $ = (s) => d.querySelector(s);
  let cancelled = false;
  d.addEventListener('close', () => { cancelled = true; }, { once: true });

  const urlCache = new Map();
  async function urlFor(i) {
    const it = items[i];
    if (!urlCache.has(it.b) || urlCache.get(it.b).t < Date.now() - 90 * 60000) {
      const batch = items.slice(i, i + 200);
      const { urls } = await api('/api/export', { method: 'POST', body: { bs: batch.map((x) => x.b) } });
      for (const x of batch) if (urls[x.b]) urlCache.set(x.b, { u: urls[x.b], t: Date.now() });
    }
    const c = urlCache.get(it.b);
    if (!c) throw new Error('introuvable');
    return c.u;
  }

  const t0 = Date.now();
  let doneBytes = 0;
  function progress(label) {
    const pct = (100 * doneBytes) / total;
    $('#exBar').style.width = `${pct.toFixed(1)}%`;
    const el = (Date.now() - t0) / 1000;
    const speed = doneBytes / Math.max(1, el);
    const eta = speed > 0 ? (total - doneBytes) / speed : 0;
    const etaTxt = eta > 90 ? `${Math.round(eta / 60)} min` : `${Math.round(eta)} s`;
    $('#exTxt').textContent = `${label} · ${fmtSize(doneBytes)} sur ${fmtSize(total)}${doneBytes ? ` · ${fmtSize(speed)}/s · reste ~${etaTxt}` : ''}`;
  }

  /** Télécharge un original en flux, en calculant son MD5 au passage. */
  async function fetchVerified(i, sink) {
    const it = items[i];
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = doneBytes;
      try {
        const r = await fetch(await urlFor(i));
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const md5 = new MD5();
        let n = 0;
        const reader = r.body.getReader();
        const chunks = sink ? null : [];
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (cancelled) { reader.cancel(); throw new Error('annulé'); }
          md5.update(value);
          n += value.length;
          if (sink) await sink.write(value); else chunks.push(value);
          doneBytes += value.length;
          progress(`${i + 1} / ${items.length} · ${it.file}`);
        }
        const hex = md5.hex();
        if (n !== it.s) throw new Error(`taille ${n} ≠ ${it.s}`);
        if (it.md5 && hex !== it.md5) throw new Error('empreinte différente');
        return { hex, blob: chunks && new Blob(chunks) };
      } catch (e) {
        lastErr = e;
        doneBytes = before;
        if (cancelled) throw e;
        urlCache.delete(it.b);
        await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1)));
        if (sink) throw e; // le fichier partiel sera réécrit au prochain essai par l'appelant
      }
    }
    throw lastErr;
  }

  function manifest(results) {
    const albums = (lib.albums || []).map((a) => ({ name: a.name, files: a.items.map((b) => items.find((x) => x.b === b)?.path).filter(Boolean) }));
    return JSON.stringify({
      app: 'Photo +', exported: new Date().toISOString(), count: items.length, bytes: total,
      note: 'Originaux copiés octet pour octet. md5 = empreinte vérifiée après copie.',
      files: items.map((it) => ({
        path: it.path, originalName: it.n, size: it.s, md5: results.get(it.b) || it.md5 || null,
        takenAt: it.b.startsWith('0000') ? null : dateOf(it.b).toISOString().slice(0, 19),
        favorite: (lib.favorites || []).includes(it.b) || undefined,
        gps: byB.get(it.b)?.m?.g || undefined,
      })),
      albums,
    }, null, 1);
  }

  let wake = null;
  async function keepAwake() { try { wake = await navigator.wakeLock?.request('screen'); } catch { /* facultatif */ } }

  $('#exGo').onclick = async () => {
    $('#exGo').disabled = true;
    $('#exProg').hidden = false;
    await keepAwake();
    const results = new Map();
    const failed = [];
    try {
      if (canDir) {
        let root;
        try { root = await window.showDirectoryPicker({ id: 'photoplus-export', mode: 'readwrite', startIn: 'pictures' }); } catch (e) {
          $('#exGo').disabled = false; $('#exProg').hidden = true; return;
        }
        const top = await root.getDirectoryHandle('Photo+', { create: true });
        const dirs = new Map();
        const dirFor = async (parts) => {
          const k = parts.join('/');
          if (!dirs.has(k)) { let h = top; for (const p of parts) h = await h.getDirectoryHandle(p, { create: true }); dirs.set(k, h); }
          return dirs.get(k);
        };
        let skipped = 0;
        for (let i = 0; i < items.length && !cancelled; i++) {
          const it = items[i];
          const dir = await dirFor(it.dir);
          try {
            const existing = await dir.getFileHandle(it.file).then((h) => h.getFile()).catch(() => null);
            if (existing && existing.size === it.s) { skipped++; doneBytes += it.s; progress(`${i + 1} / ${items.length} · déjà copié`); continue; }
            let ok = false;
            for (let attempt = 0; attempt < 3 && !ok && !cancelled; attempt++) {
              const before = doneBytes;
              const fh = await dir.getFileHandle(it.file, { create: true });
              const w = await fh.createWritable();
              try {
                const { hex } = await fetchVerified(i, w);
                await w.close();
                results.set(it.b, hex);
                ok = true;
              } catch (e) {
                await w.abort().catch(() => {});
                doneBytes = before;
                if (attempt === 2 || cancelled) throw e;
              }
            }
          } catch (e) {
            if (cancelled) break;
            failed.push(`${it.path} (${e.message})`);
          }
        }
        const mf = await top.getFileHandle('Photo+ export.json', { create: true });
        const mw = await mf.createWritable();
        await mw.write(manifest(results));
        await mw.close();
        if (!cancelled) {
          $('#exBar').style.width = '100%';
          $('#exTxt').innerHTML = failed.length
            ? `<b style="color:var(--danger)">${failed.length} fichier(s) non copiés</b> : relance l’export dans le même dossier pour les reprendre.<br><small>${failed.slice(0, 5).map(esc).join('<br>')}</small>`
            : `<b style="color:var(--ok)">Export terminé et vérifié ✓</b><br>${items.length.toLocaleString('fr-FR')} fichiers dans le dossier « Photo+ »${skipped ? ` (dont ${skipped} déjà présents)` : ''}.`;
        }
      } else {
        // Archives zip successives (écriture en mémoire, donc par morceaux de ~500 Mo).
        const parts = [];
        let cur = [];
        let size = 0;
        items.forEach((it, i) => { if (cur.length && size + it.s > PART) { parts.push(cur); cur = []; size = 0; } cur.push(i); size += it.s; });
        if (cur.length) parts.push(cur);
        const zip = await loadZip();
        zip.configure({ useWebWorkers: false });
        const box = $('#exParts');
        box.innerHTML = parts.map((p, k) => `<div class="tr-item"><div><b>Partie ${k + 1} sur ${parts.length}</b><br><small class="muted">${p.length} fichiers · ${fmtSize(p.reduce((s, i) => s + items[i].s, 0))}</small></div><div class="tr-btns"><button class="btn small-txt" type="button" data-k="${k}"${k ? ' disabled' : ''}>Préparer</button></div></div>`).join('');
        let next = 0;
        await new Promise((resolve) => {
          box.addEventListener('click', async (e) => {
            const b = e.target.closest('[data-k]');
            if (!b || b.disabled) return;
            const k = +b.dataset.k;
            if (b.dataset.url) { // 2e appui : enregistrer (geste utilisateur requis sur iPhone)
              const a = document.createElement('a'); a.href = b.dataset.url; a.download = `Photo+ export ${k + 1} sur ${parts.length}.zip`; document.body.appendChild(a); a.click(); a.remove();
              b.textContent = 'Téléchargée ✓'; b.disabled = true;
              const nb = box.querySelector(`[data-k="${k + 1}"]`);
              if (nb) nb.disabled = false; else resolve();
              setTimeout(() => URL.revokeObjectURL(b.dataset.url), 120000);
              return;
            }
            b.disabled = true; b.textContent = 'Préparation…';
            const writer = new zip.ZipWriter(new zip.BlobWriter('application/zip'), { level: 0, bufferedWrite: false });
            for (const i of parts[k]) {
              if (cancelled) return;
              try {
                const { hex, blob } = await fetchVerified(i);
                results.set(items[i].b, hex);
                await writer.add(items[i].path, new zip.BlobReader(blob), { level: 0, lastModDate: dateOf(items[i].b) });
              } catch (err) { if (cancelled) return; failed.push(`${items[i].path} (${err.message})`); }
            }
            if (k === parts.length - 1) await writer.add('Photo+ export.json', new zip.TextReader(manifest(results)));
            const out = await writer.close();
            b.dataset.url = URL.createObjectURL(out);
            b.disabled = false; b.textContent = 'Enregistrer';
            next = k + 1;
          });
        });
        $('#exTxt').innerHTML = failed.length
          ? `<b style="color:var(--danger)">${failed.length} fichier(s) non exportés</b><br><small>${failed.slice(0, 5).map(esc).join('<br>')}</small>`
          : `<b style="color:var(--ok)">Export terminé et vérifié ✓</b> (${next} archive(s)).`;
      }
    } catch (e) {
      if (!cancelled) $('#exTxt').textContent = `Export interrompu : ${e.message}`;
    } finally {
      wake?.release?.().catch(() => {});
      $('#exGo').hidden = true;
      $('#exClose').textContent = 'Fermer';
    }
  };
}

let zipLib;
function loadZip() {
  if (!zipLib) {
    zipLib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/zip.js';
      s.onload = () => resolve(window.zip);
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  return zipLib;
}
