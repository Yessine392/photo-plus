// Vidéos fluides partout, sans toucher aux originaux.
//  • Version de lecture légère : H.264 ≈ 720p dans un MP4 « démarrage rapide » (s/<base>.mp4), fabriquée PAR LE NAVIGATEUR
//    (WebCodecs, bibliothèque Mediabunny dans /vendor/video/) : rien à payer côté serveur. Lue par tous les appareils
//    (les HEVC/4K de l'iPhone ne passent pas partout) et démarre tout de suite en 4G grâce aux requêtes partielles.
//  • Planche d'images (k/<base>.jpg) : aperçu au survol d'une vignette et pendant qu'on glisse dans la vidéo.
//  • Découpe : début/fin enregistrés dans state/video.json (l'original n'est pas modifié) ; on peut aussi
//    télécharger l'extrait ou l'ajouter comme nouvelle vidéo (copie sans réencodage, à l'image clé près).
// État partagé : state/video.json = { items: { <base>: { w, h, d, s, sb: { n, c, tw, th }, at } }, trim: { <base>: [début, fin] } }
//   s = taille de la version de lecture (0 = l'original est déjà léger et lisible partout : il est lu tel quel).

const LIB = '/vendor/video/mediabunny.js';
let libP = null;
export const lib = () => (libP ||= import(LIB));

const LONG = 1280;          // grand côté de la version de lecture
const BITRATE = 2.5e6;      // ≈ 19 Mo par minute : fluide en 4G
const TILE = 160;           // grand côté d'une image de la planche
const even = (x) => Math.max(2, Math.round(x / 2) * 2);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const fmtTime = (s) => {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

/** Ce navigateur sait-il fabriquer des versions de lecture (encodeur H.264 WebCodecs) ? */
export async function canPrepare() {
  if (!('VideoEncoder' in window) || !('VideoDecoder' in window)) return false;
  try {
    const M = await lib();
    return await M.canEncodeVideo('avc', { width: 1280, height: 720, bitrate: BITRATE });
  } catch { return false; }
}

/**
 * Source de lecture : un fichier local (Blob), ou l'original distant lu par morceaux (requêtes « Range »).
 * Le CORS du stockage n'expose pas Content-Range : on le recrée à partir de la taille connue.
 */
function sourceFor(M, src, size) {
  if (src instanceof Blob) return new M.BlobSource(src);
  const fetchFn = async (input, init) => {
    const r = await fetch(input, init);
    if (r.status !== 206 || !size || r.headers.get('Content-Range')) return r;
    const range = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined)).get('Range') || '';
    const m = /bytes=(\d+)-/.exec(range);
    const len = Number(r.headers.get('Content-Length'));
    if (!m || !len) return r;
    const h = new Headers(r.headers);
    h.set('Content-Range', `bytes ${m[1]}-${Number(m[1]) + len - 1}/${size}`);
    return new Response(r.body, { status: 206, statusText: r.statusText, headers: h });
  };
  return new M.UrlSource(src, { fetchFn, requestInit: { mode: 'cors', credentials: 'omit', cache: 'no-store' }, parallelism: 3 });
}

const canvas = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};
const toJpeg = (c, q) => new Promise((ok, ko) => c.toBlob((b) => (b ? ok(b) : ko(new Error('Image impossible'))), 'image/jpeg', q));
const fitLong = (w, h, long) => {
  const s = Math.min(1, long / Math.max(w, h));
  return [even(w * s), even(h * s)];
};

/** Planche d'images (au plus 60) répartie sur toute la durée, et si besoin la vignette + l'aperçu. */
async function stills(M, input, d, { poster }) {
  const vt = await input.getPrimaryVideoTrack();
  const t0 = await vt.getFirstTimestamp().catch(() => 0);
  const out = {};
  const n = clamp(Math.ceil(d), 8, 60);
  const [tw, th] = fitLong(vt.displayWidth, vt.displayHeight, TILE);
  const c = Math.min(n, 10);
  const sheet = canvas(c * tw, Math.ceil(n / c) * th);
  const g = sheet.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, sheet.width, sheet.height);
  const sink = new M.CanvasSink(vt, { width: tw, height: th, fit: 'fill', poolSize: 2 });
  const ts = Array.from({ length: n }, (_, i) => t0 + ((i + 0.5) * d) / n);
  let i = 0;
  for await (const wc of sink.canvasesAtTimestamps(ts)) {
    if (wc) g.drawImage(wc.canvas, (i % c) * tw, Math.floor(i / c) * th);
    i++;
  }
  out.sb = { n, c, tw, th };
  out.sheet = await toJpeg(sheet, 0.7);
  if (poster) {
    const [pw, ph] = fitLong(vt.displayWidth, vt.displayHeight, 1280);
    const big = await new M.CanvasSink(vt, { width: pw, height: ph, fit: 'fill' }).getCanvas(t0 + Math.min(1, d / 4));
    if (big) {
      out.p = await toJpeg(big.canvas, 0.85);
      const [w, h] = fitLong(pw, ph, 480);
      const small = canvas(w, h);
      small.getContext('2d').drawImage(big.canvas, 0, 0, w, h);
      out.t = await toJpeg(small, 0.8);
    }
  }
  return out;
}

/**
 * Prépare une vidéo pour la lecture. `src` : Blob local ou URL de l'original. Renvoie
 * { info: { w, h, d, s, sb }, mp4?: Blob, sheet: Blob, t?: Blob, p?: Blob }.
 */
export async function prepare(src, { size = 0, poster = false, onProgress = () => {}, onCancel } = {}) {
  const M = await lib();
  const input = new M.Input({ source: sourceFor(M, src, size || (src instanceof Blob ? src.size : 0)), formats: M.ALL_FORMATS });
  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error('Aucune image dans ce fichier');
    if (!(await vt.canDecode())) {
      const e = new Error(`Ce navigateur ne sait pas lire ce format (${vt.codec || 'inconnu'}). Essaie depuis Safari (iPhone, Mac) ou Chrome sur un ordinateur récent.`);
      e.code = 'decode';
      throw e;
    }
    const at = await input.getPrimaryAudioTrack();
    const d = await input.computeDuration();
    const fmt = await input.getFormat();
    const W0 = vt.displayWidth; const H0 = vt.displayHeight;
    const bytes = size || (src instanceof Blob ? src.size : 0);
    const rate = bytes && d ? (bytes * 8) / d : Infinity;
    const info = { w: W0, h: H0, d: Math.round(d * 100) / 100, at: new Date().toISOString() };
    // déjà léger et lisible partout (MP4 H.264 ≤ 1080p, débit raisonnable) : on garde l'original pour la lecture
    if (fmt.name === 'MP4' && vt.codec === 'avc' && Math.max(W0, H0) <= 1920 && rate < 6e6 && (!at || at.codec === 'aac')) {
      onProgress(0.6);
      const st = await stills(M, input, d, { poster });
      info.s = 0; info.sb = st.sb;
      onProgress(1);
      return { info, ...st };
    }
    const [w, h] = fitLong(W0, H0, LONG);
    const stats = await vt.computePacketStats(120).catch(() => null);
    const fps = stats && stats.averagePacketRate;
    if (at && at.codec !== 'aac') await M.ensureAac();
    const output = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new M.BufferTarget() });
    const conv = await M.Conversion.init({
      input, output, tracks: 'primary', showWarnings: false,
      video: { width: w, height: h, fit: 'fill', codec: 'avc', bitrate: BITRATE, keyFrameInterval: 2, forceTranscode: true, ...(fps > 32 ? { frameRate: 30 } : {}) },
      // son AAC (iPhone, Android) : recopié tel quel ; sinon réencodé en AAC
      audio: at && at.codec === 'aac' ? { codec: 'aac' } : { codec: 'aac', bitrate: 128e3 },
    });
    if (!conv.isValid || conv.discardedTracks.some((x) => x.track.type === 'video')) throw new Error('Conversion impossible dans ce navigateur');
    if (onCancel) onCancel(() => conv.cancel());
    conv.onProgress = (p) => onProgress(p * 0.92);
    await conv.execute();
    const mp4 = new Blob([output.target.buffer], { type: 'video/mp4' });
    const small = new M.Input({ source: new M.BlobSource(mp4), formats: M.ALL_FORMATS });
    const st = await stills(M, small, d, { poster });
    info.s = mp4.size; info.sb = st.sb;
    onProgress(1);
    return { info, mp4, ...st };
  } finally {
    input.dispose && input.dispose();
  }
}

/**
 * Copie d'un extrait SANS réencodage (les images sont recopiées telles quelles, qualité d'origine).
 * La coupure se fait à l'image clé la plus proche, juste avant le début demandé.
 */
export async function cutCopy(src, { size, start, end, onProgress = () => {} }) {
  const M = await lib();
  const input = new M.Input({ source: sourceFor(M, src, size), formats: M.ALL_FORMATS });
  try {
    const fmt = await input.getFormat();
    const mov = fmt.name === 'QuickTime File Format';
    const output = new M.Output({ format: mov ? new M.MovOutputFormat({ fastStart: 'in-memory' }) : new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new M.BufferTarget() });
    const conv = await M.Conversion.init({ input, output, trim: { start, end }, copy: { mode: 'preferred', boundaryPolicy: 'expand', shiftTolerance: Infinity }, showWarnings: false });
    if (!conv.isValid) throw new Error('Découpe impossible pour ce fichier');
    conv.onProgress = onProgress;
    await conv.execute();
    return { blob: new Blob([output.target.buffer], { type: mov ? 'video/quicktime' : 'video/mp4' }), ext: mov ? 'mov' : 'mp4' };
  } finally {
    input.dispose && input.dispose();
  }
}

// ---------------------------------------------------------------------------------------
// État partagé (state/video.json)
// ---------------------------------------------------------------------------------------
export function createStore(api) {
  const S = { data: { items: {}, trim: {} }, etag: null, loaded: null };
  const set = (data, etag) => { S.data = { items: {}, trim: {}, ...(data || {}) }; S.etag = etag; };
  async function load() {
    const r = await api('/api/state?s=video');
    set(r.data, r.etag);
    return S.data;
  }
  async function mutate(fn) {
    if (!S.loaded) S.loaded = load();
    await S.loaded;
    for (let i = 0; i < 5; i++) {
      const draft = JSON.parse(JSON.stringify(S.data));
      fn(draft);
      try {
        const r = await api('/api/state?s=video', { method: 'PUT', body: { data: draft, etag: S.etag } });
        set(draft, r.etag);
        return;
      } catch (e) {
        if (e.status !== 409) throw e;
        await load();
      }
    }
    throw new Error('Impossible d’enregistrer (conflit répété)');
  }
  return {
    ensure() { if (!S.loaded) S.loaded = load().catch(() => S.data); return S.loaded; },
    reload() { S.loaded = load().catch(() => S.data); return S.loaded; },
    info(b) {
      const it = S.data.items[b];
      const tr = S.data.trim[b];
      return it || tr ? { ...(it || {}), tr: tr || null } : null;
    },
    has: (b) => !!S.data.items[b],
    setInfo: (b, info) => mutate((d) => { d.items[b] = info; }),
    setTrim: (b, tr) => mutate((d) => { if (tr) d.trim[b] = tr; else delete d.trim[b]; }),
  };
}

// ---------------------------------------------------------------------------------------
// Styles (injectés ici pour ne pas toucher aux feuilles communes)
// ---------------------------------------------------------------------------------------
let styled = false;
function style() {
  if (styled) return;
  styled = true;
  const s = document.createElement('style');
  s.textContent = `
.vq { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(96px + env(safe-area-inset-bottom)); z-index: 60; display: flex; align-items: center; gap: 10px;
  background: rgba(28,28,32,.86); color: #fff; backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); border-radius: 999px; padding: 8px 10px 8px 14px; font: 500 13px/1.2 system-ui, sans-serif; box-shadow: 0 6px 24px rgba(0,0,0,.25); max-width: calc(100vw - 24px); }
.vq i { display: block; width: 64px; height: 4px; border-radius: 2px; background: rgba(255,255,255,.2); overflow: hidden; flex: none; }
.vq i b { display: block; height: 100%; width: 0; background: #34c759; transition: width .3s; }
.vq span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.vq button { border: 0; background: rgba(255,255,255,.14); color: #fff; width: 26px; height: 26px; border-radius: 50%; cursor: pointer; flex: none; }
.v-scrub { position: absolute; left: 50%; transform: translateX(-50%); bottom: calc(var(--safe-bottom, 0px) + 78px); width: min(640px, calc(100% - 28px)); height: 46px; z-index: 3;
  border-radius: 10px; overflow: hidden; touch-action: none; cursor: pointer; background: #111; box-shadow: 0 2px 12px rgba(0,0,0,.35); }
.v-scrub .strip { position: absolute; inset: 0; display: flex; }
.v-scrub .strip div { flex: 1; background-repeat: no-repeat; }
.v-scrub .head { position: absolute; top: -3px; bottom: -3px; width: 4px; margin-left: -2px; background: #fff; border-radius: 2px; box-shadow: 0 0 4px rgba(0,0,0,.6); pointer-events: none; }
.v-scrub .out { position: absolute; top: 0; bottom: 0; background: rgba(0,0,0,.62); pointer-events: none; }
.v-scrub .hd { position: absolute; top: 0; bottom: 0; width: 16px; background: #ffcc00; border-radius: 4px; display: none; touch-action: none; }
.v-scrub .hd::after { content: ''; position: absolute; left: 6px; top: 14px; bottom: 14px; width: 4px; border-radius: 2px; background: rgba(0,0,0,.45); }
.v-scrub.trim { outline: 3px solid #ffcc00; outline-offset: -1px; }
.v-scrub.trim .hd { display: block; }
.v-scrub .hd.z { margin-left: -16px; }
.v-pop { position: absolute; z-index: 4; bottom: calc(var(--safe-bottom, 0px) + 134px); transform: translateX(-50%); pointer-events: none; border-radius: 10px; overflow: hidden;
  border: 2px solid #fff; box-shadow: 0 4px 18px rgba(0,0,0,.5); background: #000 no-repeat; }
.v-pop span { position: absolute; left: 0; right: 0; bottom: 0; text-align: center; color: #fff; font: 600 12px/1.6 system-ui, sans-serif; background: linear-gradient(transparent, rgba(0,0,0,.7)); }
.v-trimbar { position: absolute; left: 0; right: 0; margin: 0 auto; width: fit-content; bottom: calc(var(--safe-bottom, 0px) + 132px); z-index: 4; display: flex; gap: 8px; flex-wrap: wrap; justify-content: center;
  background: rgba(20,20,24,.82); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); color: #fff; padding: 8px; border-radius: 16px; font: 500 13px system-ui, sans-serif; max-width: calc(100% - 20px); }
.v-trimbar b { flex-basis: 100%; text-align: center; padding: 2px 6px 0; font-variant-numeric: tabular-nums; }
.v-trimbar button { border: 0; border-radius: 10px; padding: 7px 10px; white-space: nowrap; background: rgba(255,255,255,.14); color: #fff; font: inherit; cursor: pointer; }
.v-trimbar button.primary { background: #ffcc00; color: #000; font-weight: 700; }
.v-prep { position: absolute; left: 50%; top: calc(var(--safe-top, 0px) + 78px); transform: translateX(-50%); z-index: 3; border: 0; border-radius: 999px; padding: 7px 13px;
  background: rgba(20,20,24,.72); color: #fff; font: 500 12.5px system-ui, sans-serif; cursor: pointer; backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); }
.viewer.bare .v-scrub, .viewer.bare .v-prep { opacity: 0; pointer-events: none; }
.tile .vsb { position: absolute; inset: 0; background-repeat: no-repeat; pointer-events: none; border-radius: inherit; }
.tile .vsb + .dur, .tile .vsb ~ .dur { z-index: 1; }
`;
  document.head.appendChild(s);
}

/** Position d'une image de la planche (en CSS) pour une fraction 0–1 de la durée, affichée en w×h. */
function tileCss(sb, url, frac, w, h) {
  const i = clamp(Math.floor(frac * sb.n), 0, sb.n - 1);
  const sx = w / sb.tw; const sy = h / sb.th;
  const rows = Math.ceil(sb.n / sb.c);
  return `background-image:url("${url}");background-size:${sb.c * sb.tw * sx}px ${rows * sb.th * sy}px;background-position:${-(i % sb.c) * sb.tw * sx}px ${-Math.floor(i / sb.c) * sb.th * sy}px`;
}

// ---------------------------------------------------------------------------------------
// File d'attente : préparation des versions de lecture (après un envoi, ou pour les vidéos déjà en ligne)
// ---------------------------------------------------------------------------------------
export function createVideo(ctx) {
  const { api, toast, putRetry } = ctx;
  const store = createStore(api);
  const Q = { jobs: [], running: false, done: 0, failed: 0, total: 0, cancel: null, stop: false, el: null };
  style();

  function pill() {
    if (!Q.el) {
      Q.el = document.createElement('div');
      Q.el.className = 'vq';
      Q.el.innerHTML = '<span></span><i><b></b></i><button type="button" aria-label="Arrêter">✕</button>';
      Q.el.querySelector('button').onclick = () => {
        Q.stop = true; Q.jobs = [];
        if (Q.cancel) Q.cancel();
        toast('Préparation des vidéos arrêtée. Les vidéos restent lisibles (originaux).');
      };
      document.body.appendChild(Q.el);
    }
    return Q.el;
  }
  function show(text, p) {
    const el = pill();
    el.querySelector('span').textContent = text;
    el.querySelector('b').style.width = `${Math.round((p || 0) * 100)}%`;
  }
  function hide() { if (Q.el) { Q.el.remove(); Q.el = null; } }

  async function run1(job) {
    const vi = await prepare(job.src || (await ctx.fileInfo(job.b)).o, {
      size: job.size, poster: job.poster,
      onProgress: (p) => show(`🎞️ Vidéo prête à lire ${Q.done + Q.failed + 1}/${Q.total}…`, p),
      onCancel: (fn) => { Q.cancel = fn; },
    });
    if (Q.stop) return;
    const want = ['k', ...(vi.mp4 ? ['s'] : []), ...(vi.t ? ['t', 'p'] : [])];
    const urls = await api('/api/video', { method: 'POST', body: { b: job.b, want } });
    await Promise.all([
      vi.mp4 && putRetry(urls.s, vi.mp4, 'video/mp4'),
      putRetry(urls.k, vi.sheet, 'image/jpeg'),
      vi.t && putRetry(urls.t, vi.t, 'image/jpeg'),
      vi.p && putRetry(urls.p, vi.p, 'image/jpeg'),
    ]);
    await store.setInfo(job.b, vi.info);
    if (vi.t && ctx.onPoster) ctx.onPoster(job.b);
  }
  async function pump() {
    if (Q.running) return;
    Q.running = true; Q.stop = false;
    let lastErr = null;
    try {
      while (Q.jobs.length && !Q.stop) {
        const job = Q.jobs.shift();
        try { await run1(job); Q.done++; } catch (e) {
          if (Q.stop) break;
          Q.failed++; lastErr = e;
          console.warn('Version de lecture impossible', job.b, e);
          // format illisible ici : inutile d'essayer les suivantes du même genre sur cet appareil si tout échoue
          if (e.code === 'decode' && Q.failed >= 3 && !Q.done) { Q.jobs = []; break; }
        }
      }
    } finally {
      Q.running = false; Q.cancel = null;
      hide();
      const n = Q.done;
      if (!Q.stop && (n || Q.failed)) {
        toast(n ? `🎞️ ${n} vidéo${n > 1 ? 's' : ''} prête${n > 1 ? 's' : ''} à lire partout${Q.failed ? ` (${Q.failed} impossible${Q.failed > 1 ? 's' : ''} ici)` : ''}.`
          : `Préparation impossible sur cet appareil : ${lastErr ? lastErr.message : ''}`, 6000);
      }
      Q.done = Q.failed = Q.total = 0;
      if (n && ctx.onChanged) ctx.onChanged();
    }
  }
  function add(jobs) {
    jobs = jobs.filter((j) => !Q.jobs.some((x) => x.b === j.b));
    if (!jobs.length) return;
    Q.jobs.push(...jobs);
    Q.total += jobs.length;
    show(`🎞️ Préparation de ${Q.total} vidéo${Q.total > 1 ? 's' : ''}…`, 0);
    pump();
  }

  /** Après l'envoi d'une vidéo depuis ce navigateur : on la prépare depuis le fichier local (pas de retéléchargement). */
  async function afterUpload({ b, blob, poster }) {
    if (!(await canPrepare())) return;
    await store.ensure();
    if (store.has(b)) return;
    add([{ b, src: blob, size: blob.size, poster }]);
  }

  /** ⋯ → Préparer les vidéos pour la lecture : toutes celles qui n'ont pas encore de version de lecture. */
  async function backfill(items, { dialog, fmtSize }) {
    await store.reload();
    const todo = items.filter((it) => it.video && !it.liveOf && !it.x && !store.has(it.b));
    const ok = await canPrepare();
    const total = todo.reduce((s, it) => s + (it.s || 0), 0);
    const est = todo.reduce((s, it) => s + Math.min(it.s || 0, ((it.m && it.m.dur) || (it.s || 0) / 2.5e6) * (BITRATE + 128e3) / 8), 0);
    dialog(`<h2>Vidéos fluides partout</h2>
      <p>Chaque vidéo reçoit une <strong>version de lecture légère</strong> (H.264, 720p, ≈ 19 Mo par minute) qui démarre tout de suite, même en 4G, et se lit sur tous les appareils. <strong>L’original reste intact</strong> : c’est lui qu’on télécharge.</p>
      <p>${todo.length ? `<strong>${todo.length} vidéo${todo.length > 1 ? 's' : ''}</strong> à préparer (${fmtSize(total)} d’originaux, environ ${fmtSize(est)} en plus sur le stockage).` : 'Toutes tes vidéos sont déjà prêtes ✓'}</p>
      <p class="muted">Le travail est fait par cet appareil (rien à payer en plus) : garde la page ouverte. Un ordinateur ou un iPhone récent va le plus vite. ${ok ? '' : '<br><strong>Ce navigateur ne sait pas le faire</strong> : ouvre le site dans Chrome, Edge ou Safari récent.'}</p>
      <div class="row"><button class="btn" value="no">Plus tard</button>${todo.length && ok ? '<button class="btn primary" value="go">Préparer maintenant</button>' : ''}</div>`, (v) => {
      if (v !== 'go') return;
      // les plus récentes d'abord, et les plus légères d'abord à date égale
      add(todo.sort((a, b) => (a.b < b.b ? 1 : -1)).map((it) => ({ b: it.b, size: it.s, poster: !it.t })));
    });
  }

  return { store, afterUpload, backfill, add, canPrepare, tileCss, running: () => Q.running };
}

// ---------------------------------------------------------------------------------------
// Lecteur : choix de la version, découpe, bande d'images pour se déplacer dans la vidéo
// ---------------------------------------------------------------------------------------
/**
 * À brancher dans la visionneuse. ctx : { el, videoInfo(b), isAdmin(), toast, onTrim?(it, tr), onPrepare?(it),
 *   onAddClip?(it, file), fileInfo }
 */
export function createPlayerUi(ctx) {
  const { el, toast } = ctx;
  style();
  const bar = document.createElement('div');
  bar.className = 'v-scrub';
  bar.hidden = true;
  bar.innerHTML = '<div class="strip"></div><div class="out l"></div><div class="out r"></div><div class="hd a"></div><div class="hd z"></div><div class="head"></div>';
  const pop = document.createElement('div');
  pop.className = 'v-pop';
  pop.hidden = true;
  pop.innerHTML = '<span></span>';
  const tbar = document.createElement('div');
  tbar.className = 'v-trimbar';
  tbar.hidden = true;
  const prep = document.createElement('button');
  prep.className = 'v-prep v-chrome';
  prep.hidden = true;
  el.append(bar, pop, tbar, prep);
  const $ = (s) => bar.querySelector(s);
  let cur = null; // { it, v, f, vi }
  let trim = null; // édition en cours : [a, z]

  const dur = () => (cur && cur.v.duration && isFinite(cur.v.duration) ? cur.v.duration : (cur && cur.vi && cur.vi.d) || 0);
  const range = () => (trim || (cur && cur.vi && cur.vi.tr) || [0, dur()]);

  function paintStrip() {
    const strip = $('.strip');
    strip.textContent = '';
    if (!cur || !cur.vi || !cur.vi.sb || !cur.f.k) { strip.style.background = '#222'; return; }
    const r = bar.getBoundingClientRect();
    const sb = cur.vi.sb;
    const h = r.height || 46;
    const w = (h * sb.tw) / sb.th;
    const n = Math.max(1, Math.ceil((r.width || 300) / w));
    for (let i = 0; i < n; i++) {
      const d = document.createElement('div');
      d.style.cssText = tileCss(sb, cur.f.k, (i + 0.5) / n, w, h);
      strip.appendChild(d);
    }
  }
  function paintHead() {
    if (!cur) return;
    const D = dur();
    if (!D) return;
    $('.head').style.left = `${(100 * cur.v.currentTime) / D}%`;
    const [a, z] = range();
    $('.out.l').style.cssText = `left:0;width:${(100 * a) / D}%`;
    $('.out.r').style.cssText = `right:0;width:${100 - (100 * z) / D}%`;
    $('.hd.a').style.left = `${(100 * a) / D}%`;
    $('.hd.z').style.left = `${(100 * z) / D}%`;
    if (trim) tbar.querySelector('b').textContent = `${fmtTime(a)} → ${fmtTime(z)} · ${fmtTime(z - a)}`;
  }
  function showPop(frac) {
    if (!cur || !cur.vi || !cur.vi.sb || !cur.f.k) { pop.hidden = true; return; }
    const sb = cur.vi.sb;
    const r = bar.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const w = Math.min(220, er.width * 0.42); const h = (w * sb.th) / sb.tw;
    pop.style.cssText = `${tileCss(sb, cur.f.k, frac, w, h)};width:${w}px;height:${h}px;left:${clamp(r.left - er.left + frac * r.width, w / 2 + 6, er.width - w / 2 - 6)}px`;
    pop.firstChild.textContent = fmtTime(frac * dur());
    pop.hidden = false;
  }

  // glisser sur la bande : aperçu de l'image + déplacement dans la vidéo (ou réglage du début / de la fin)
  let drag = null;
  bar.addEventListener('pointerdown', (e) => {
    if (!cur) return;
    e.stopPropagation();
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    const hd = e.target.closest('.hd');
    drag = { what: hd ? (hd.classList.contains('a') ? 'a' : 'z') : 'seek', wasPlaying: !cur.v.paused };
    if (drag.what === 'seek') cur.v.pause();
    move(e);
  });
  const fracOf = (e) => { const r = bar.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1); };
  function move(e) {
    if (!drag || !cur) return;
    const D = dur();
    const f = fracOf(e);
    const t = f * D;
    if (drag.what === 'a') trim[0] = Math.min(t, trim[1] - 0.5);
    else if (drag.what === 'z') trim[1] = Math.max(t, trim[0] + 0.5);
    const tt = drag.what === 'a' ? trim[0] : drag.what === 'z' ? trim[1] : t;
    showPop(D ? tt / D : 0);
    if (cur.v.fastSeek) cur.v.fastSeek(tt); else cur.v.currentTime = tt;
    paintHead();
  }
  bar.addEventListener('pointermove', (e) => {
    if (drag) return move(e);
    if (e.pointerType === 'mouse' && cur) showPop(fracOf(e));
  });
  bar.addEventListener('pointerleave', () => { if (!drag) pop.hidden = true; });
  const end = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    pop.hidden = true;
    if (d.what === 'seek' && d.wasPlaying) cur && cur.v.play().catch(() => {});
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  // les gestes sur la bande ne doivent pas faire glisser la visionneuse
  ['pointerdown', 'pointermove', 'pointerup', 'touchstart', 'touchmove'].forEach((t) => tbar.addEventListener(t, (e) => e.stopPropagation()));
  ['touchstart', 'touchmove'].forEach((t) => bar.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  prep.addEventListener('pointerdown', (e) => e.stopPropagation());

  function onTime() {
    if (!cur) return;
    const v = cur.v;
    const tr = trim ? null : cur.vi && cur.vi.tr;
    if (tr) {
      if (v.currentTime >= tr[1] - 0.05 && !v.paused) { v.pause(); v.currentTime = tr[1]; }
      else if (v.currentTime < tr[0] - 0.3) v.currentTime = tr[0];
    } else if (trim && !v.paused && v.currentTime >= trim[1]) v.currentTime = trim[0];
    paintHead();
  }
  function onPlay() {
    const tr = cur && !trim && cur.vi && cur.vi.tr;
    if (tr && (cur.v.currentTime >= tr[1] - 0.1 || cur.v.currentTime < tr[0] - 0.3)) cur.v.currentTime = tr[0];
  }

  function detach() {
    if (!cur) return;
    cur.v.removeEventListener('timeupdate', onTime);
    cur.v.removeEventListener('play', onPlay);
    cur.v.removeEventListener('loadedmetadata', onMeta);
    cur = null;
  }
  function onMeta() {
    if (!cur) return;
    const tr = cur.vi && cur.vi.tr;
    if (tr && cur.v.currentTime < tr[0]) cur.v.currentTime = tr[0];
    paintHead();
  }

  /** Lien à lire : la version légère si elle existe, sinon l'original. */
  function src(it, f) {
    const vi = ctx.videoInfo(it.b);
    return vi && vi.s > 0 && f.s ? f.s : f.o;
  }

  /** La visionneuse affiche une vidéo (ou autre chose : entry = null). */
  function attach(it, entry, f) {
    stopTrim(false);
    detach();
    const video = it && entry && entry.kind === 'video' ? entry.media : null;
    if (!video || !f) { bar.hidden = true; prep.hidden = true; pop.hidden = true; return; }
    cur = { it, v: video, f, vi: ctx.videoInfo(it.b) };
    video.addEventListener('timeupdate', onTime);
    video.addEventListener('play', onPlay);
    video.addEventListener('loadedmetadata', onMeta);
    bar.hidden = !(cur.vi && cur.vi.sb && f.k);
    prep.hidden = !(ctx.onPrepare && ctx.isAdmin() && !cur.vi);
    prep.textContent = '🎞️ Préparer pour une lecture fluide';
    if (!bar.hidden) requestAnimationFrame(paintStrip);
    if (video.readyState >= 1) onMeta();
  }
  prep.onclick = () => { if (cur && ctx.onPrepare) { ctx.onPrepare(cur.it); prep.hidden = true; } };
  addEventListener('resize', () => { if (cur && !bar.hidden) paintStrip(); });

  // ------------------------- découpe -------------------------
  function startTrim() {
    if (!cur) return;
    const D = dur();
    if (!D) { toast('Lance la vidéo une seconde, puis réessaie.'); return; }
    trim = [...((cur.vi && cur.vi.tr) || [0, D])];
    bar.hidden = false;
    if (!(cur.vi && cur.vi.sb && cur.f.k)) paintStrip();
    bar.classList.add('trim');
    tbar.innerHTML = `<b></b>
      <button type="button" data-t="cancel">Annuler</button>
      ${cur.vi && cur.vi.tr ? '<button type="button" data-t="reset" title="Revenir à la vidéo entière">Entière</button>' : ''}
      <button type="button" data-t="dl" title="Télécharger l’extrait (qualité d’origine)">⬇︎ Extrait</button>
      ${ctx.onAddClip ? '<button type="button" data-t="add" title="Ajouter l’extrait comme nouvelle vidéo (qualité d’origine)">＋ Copie</button>' : ''}
      <button type="button" class="primary" data-t="save">Enregistrer</button>`;
    tbar.hidden = false;
    cur.v.pause();
    paintHead();
  }
  function stopTrim(repaint = true) {
    trim = null;
    bar.classList.remove('trim');
    tbar.hidden = true;
    if (cur && repaint) { bar.hidden = !(cur.vi && cur.vi.sb && cur.f.k); paintHead(); }
  }
  tbar.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-t]')?.dataset.t;
    if (!t || !cur) return;
    const it = cur.it;
    const D = dur();
    const [a, z] = trim || [0, D];
    const whole = a < 0.15 && z > D - 0.15;
    if (t === 'cancel') return stopTrim();
    if (t === 'reset' || t === 'save') {
      const tr = t === 'reset' || whole ? null : [Math.round(a * 100) / 100, Math.round(z * 100) / 100];
      try {
        await ctx.onTrim(it, tr);
        cur.vi = ctx.videoInfo(it.b);
        stopTrim();
        cur.v.currentTime = tr ? tr[0] : 0;
        toast(tr ? `Découpe enregistrée (${fmtTime(tr[1] - tr[0])}). L’original n’a pas changé.` : 'Vidéo entière rétablie.');
      } catch (err) { toast(err.message); }
      return;
    }
    if (t === 'dl' || t === 'add') {
      const btn = e.target.closest('button');
      const label = btn.textContent;
      btn.disabled = true;
      try {
        const f = await ctx.fileInfo(it.b);
        const { blob, ext } = await cutCopy(f.o, { size: it.s, start: a, end: z, onProgress: (p) => { btn.textContent = `${Math.round(p * 100)} %`; } });
        const base = (it.n || 'video').replace(/\.[^.]+$/, '');
        const file = new File([blob], `${base}-extrait-${fmtTime(a).replace(':', 'm')}.${ext}`, { type: blob.type });
        if (t === 'add') { await ctx.onAddClip(it, file); toast('L’extrait est ajouté comme nouvelle vidéo (qualité d’origine).'); } else {
          const u = URL.createObjectURL(file);
          const link = document.createElement('a');
          link.href = u; link.download = file.name;
          document.body.appendChild(link); link.click(); link.remove();
          setTimeout(() => URL.revokeObjectURL(u), 60000);
        }
      } catch (err) { toast(`Extrait impossible : ${err.message}`); } finally { btn.disabled = false; btn.textContent = label; }
    }
  });

  return { src, attach, startTrim, trimming: () => !!trim, refresh() { if (cur) { cur.vi = ctx.videoInfo(cur.it.b); attach(cur.it, { kind: 'video', media: cur.v }, cur.f); } } };
}

// ---------------------------------------------------------------------------------------
// Grille : survoler une vignette vidéo (souris) fait défiler ses images
// ---------------------------------------------------------------------------------------
export function gridHover(root, { itemOf, videoInfo, fileInfo }) {
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  style();
  let tile = null; let ov = null; let k = null; let sb = null; let token = 0;
  const clear = () => { if (ov) ov.remove(); ov = null; tile = null; k = null; };
  root.addEventListener('pointermove', (e) => {
    const t = e.target.closest('.tile');
    if (t !== tile) {
      clear();
      const it = t && itemOf(t.dataset.b);
      const vi = it && it.video && videoInfo(it.b);
      if (!vi || !vi.sb) return;
      tile = t; sb = vi.sb;
      const my = ++token;
      fileInfo(it.b).then((f) => {
        if (my !== token || tile !== t || !f.k) return;
        k = f.k;
        ov = document.createElement('div');
        ov.className = 'vsb';
        t.insertBefore(ov, t.firstChild.nextSibling);
        paint(e);
      }).catch(() => {});
      return;
    }
    paint(e);
  });
  function paint(e) {
    if (!ov || !tile || !k) return;
    const r = tile.getBoundingClientRect();
    const frac = clamp((e.clientX - r.left) / r.width, 0, 0.999);
    // la tuile est carrée : l'image est agrandie pour la remplir (comme la vignette)
    const s = Math.max(r.width / sb.tw, r.height / sb.th);
    const w = sb.tw * s; const h = sb.th * s;
    ov.style.cssText = `${tileCss(sb, k, frac, w, h)};left:${(r.width - w) / 2}px;top:${(r.height - h) / 2}px;width:${w}px;height:${h}px;inset:auto`;
  }
  root.addEventListener('pointerleave', clear, true);
  root.addEventListener('pointerout', (e) => { if (tile && !tile.contains(e.relatedTarget)) clear(); });
}
