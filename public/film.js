// Film souvenir : les photos défilent avec un léger zoom (effet « Ken Burns »), des fondus et une musique
// composée en direct par le navigateur (aucun fichier audio, aucun droit d'auteur), ou ta propre musique.
// « Enregistrer la vidéo » produit un fichier MP4 à garder ou partager (WhatsApp, etc.) : calculé image par image par
// l'encodeur H.264 du navigateur (WebCodecs, public/video.js), en 1080p et bien plus vite que la lecture ; repli sur
// l'enregistrement en direct (MediaRecorder) sur les navigateurs qui n'ont pas WebCodecs.
const SLIDE = 3.6;  // secondes par photo
const FADE = 1.0;   // fondu enchaîné
const TITLE = 3.2;  // carton de titre
const MAX = 40;

const MOODS = {
  douce: { name: 'Douce', bpm: 72, root: 57, prog: [[0, 4, 7, 11], [9, 12, 16, 19], [5, 9, 12, 16], [7, 11, 14, 17]], arp: true, kick: false, wave: 'sine' },
  joyeuse: { name: 'Joyeuse', bpm: 104, root: 60, prog: [[0, 4, 7, 12], [7, 11, 14, 19], [9, 12, 16, 21], [5, 9, 12, 17]], arp: true, kick: true, wave: 'triangle' },
  nostalgique: { name: 'Nostalgique', bpm: 64, root: 55, prog: [[0, 3, 7, 10], [8, 12, 15, 19], [3, 7, 10, 14], [10, 14, 17, 21]], arp: true, kick: false, wave: 'sine' },
};
const hz = (m) => 440 * 2 ** ((m - 69) / 12);

/** Petite musique d'ambiance générée (accords + arpèges + battement doux). */
function makeMusic(ac, out, mood) {
  const M = MOODS[mood];
  const master = ac.createGain();
  master.gain.value = 0.0001;
  const lp = ac.createBiquadFilter();
  lp.type = 'lowpass'; lp.frequency.value = 2600;
  master.connect(lp); lp.connect(out);
  const beat = 60 / M.bpm;
  const bar = beat * 4;
  let next = ac.currentTime + 0.1;
  let barN = 0;
  let timer = null;
  const note = (freq, t, dur, vol, type = M.wave) => {
    const o = ac.createOscillator();
    const g = ac.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + Math.min(0.35, dur / 3));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(master);
    o.start(t); o.stop(t + dur + 0.05);
  };
  const kick = (t) => {
    const o = ac.createOscillator(); const g = ac.createGain();
    o.frequency.setValueAtTime(110, t); o.frequency.exponentialRampToValueAtTime(40, t + 0.18);
    g.gain.setValueAtTime(0.5, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    o.connect(g); g.connect(master); o.start(t); o.stop(t + 0.3);
  };
  const schedule = (until = ac.currentTime + 1.5) => {
    while (next < until) {
      const chord = M.prog[barN % M.prog.length];
      for (const iv of chord) note(hz(M.root + iv - 12), next, bar * 1.05, 0.05);   // nappe
      note(hz(M.root + chord[0] - 24), next, bar, 0.09, 'sine');                   // basse
      if (M.arp) {
        for (let i = 0; i < 8; i++) {
          const iv = chord[[0, 1, 2, 3, 2, 1, 2, 3][i]] + (i >= 4 && barN % 2 ? 12 : 0);
          note(hz(M.root + iv + 12), next + i * (beat / 2), beat * 0.9, 0.035, 'triangle');
        }
      }
      if (M.kick) for (let i = 0; i < 4; i++) kick(next + i * beat);
      next += bar; barN++;
    }
  };
  return {
    start() {
      master.gain.setValueAtTime(0.0001, ac.currentTime);
      master.gain.exponentialRampToValueAtTime(0.9, ac.currentTime + 2);
      schedule(); timer = setInterval(() => schedule(), 400);
    },
    /** Rendu hors ligne (export) : toute la musique d'un coup, avec fondus d'entrée et de sortie. */
    offline(total) {
      master.gain.setValueAtTime(0.0001, 0);
      master.gain.exponentialRampToValueAtTime(0.9, 2);
      schedule(total);
      master.gain.setValueAtTime(0.9, Math.max(2.1, total - 1.6));
      master.gain.exponentialRampToValueAtTime(0.0001, total);
    },
    stop(fade = 1.5) {
      clearInterval(timer);
      master.gain.cancelScheduledValues(ac.currentTime);
      master.gain.setValueAtTime(Math.max(0.0001, master.gain.value), ac.currentTime);
      master.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + fade);
      setTimeout(() => master.disconnect(), fade * 1000 + 200);
    },
  };
}

function pick(items) {
  // au plus 40 photos, réparties sur toute la période, dans l'ordre chronologique
  const list = [...items].sort((a, b) => (a.d || 0) - (b.d || 0));
  if (list.length <= MAX) return list;
  return Array.from({ length: MAX }, (_, i) => list[Math.floor((i * list.length) / MAX)]);
}

export function openFilm({ items, title, sub, preview, toast, esc }) {
  const list = pick(items);
  const wrap = document.createElement('div');
  wrap.className = 'film';
  wrap.innerHTML = `<canvas></canvas>
    <div class="film-bar">
      <button class="film-btn" data-f="play" aria-label="Lecture">❚❚</button>
      <select data-f="mood" aria-label="Musique">${Object.entries(MOODS).map(([k, m]) => `<option value="${k}">♪ ${m.name}</option>`).join('')}<option value="mine">♪ Ma musique…</option><option value="none">Sans musique</option></select>
      <button class="film-btn" data-f="rec">⬇︎ Enregistrer la vidéo</button>
      <button class="film-btn" data-f="close" aria-label="Fermer">✕</button>
    </div>
    <div class="film-msg" hidden></div>
    <input type="file" accept="audio/*" hidden>`;
  document.body.appendChild(wrap);
  document.documentElement.style.overflow = 'hidden';
  const cv = wrap.querySelector('canvas');
  const g = cv.getContext('2d');
  const msg = wrap.querySelector('.film-msg');
  const $ = (s) => wrap.querySelector(s);

  // taille : celle de l'écran (enregistrement en 1280×720 ou 720×1280)
  let W; let H; let recording = null; let closed = false;
  const size = () => {
    const portrait = innerHeight > innerWidth;
    if (recording) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    W = cv.width = Math.round(innerWidth * dpr);
    H = cv.height = Math.round(innerHeight * dpr);
    cv.dataset.portrait = portrait ? '1' : '';
  };
  size();
  addEventListener('resize', size);

  // chargement progressif des aperçus (CORS, pour pouvoir enregistrer la vidéo)
  const imgs = new Array(list.length).fill(null);
  let loadedN = 0;
  (async () => {
    for (let i = 0; i < list.length; i++) {
      if (closed) return;
      try {
        const url = await preview(list[i]);
        const r = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
        imgs[i] = await createImageBitmap(await r.blob());
      } catch { imgs[i] = false; }
      loadedN++;
    }
  })();

  const total = TITLE + list.length * (SLIDE - FADE) + FADE;
  let t0 = performance.now();
  let paused = false; let pauseAt = 0; let raf = 0;
  const now = () => (paused ? pauseAt : (performance.now() - t0) / 1000);

  function drawImg(bm, t, i, alpha) {
    if (!bm) return;
    // « cover » + zoom lent et léger déplacement, sens alterné
    const p = Math.min(1, Math.max(0, t / SLIDE));
    const z = 1.04 + 0.1 * (i % 2 ? 1 - p : p);
    const s = Math.max(W / bm.width, H / bm.height) * z;
    const dw = bm.width * s; const dh = bm.height * s;
    const dx = (W - dw) / 2 + (i % 3 === 0 ? 1 : -1) * (p - 0.5) * W * 0.03;
    const dy = (H - dh) / 2 + (i % 2 ? 1 : -1) * (p - 0.5) * H * 0.03;
    g.globalAlpha = alpha;
    g.drawImage(bm, dx, dy, dw, dh);
    g.globalAlpha = 1;
  }
  function frame() {
    if (closed) return;
    const t = now();
    const tt = t - TITLE + FADE;
    const i = Math.max(0, Math.floor(tt / (SLIDE - FADE)));
    if (i < list.length) {
      if (imgs[i] === null && !paused) { // pas encore chargée : on attend
        t0 += 16; msg.hidden = false; msg.dataset.loading = '1'; msg.textContent = `Chargement des photos… ${loadedN}/${list.length}`;
      } else if (msg.dataset.loading) { msg.hidden = true; delete msg.dataset.loading; }
    }
    drawAt(t);
    if (t >= total) return finish();
    raf = requestAnimationFrame(frame);
  }
  /** Dessine l'image du film à l'instant t (secondes) : sert à la lecture et à l'export image par image. */
  function drawAt(t) {
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, H);
    const step = SLIDE - FADE;
    const tt = t - TITLE + FADE;
    const i = Math.max(0, Math.floor(tt / step));
    if (i < list.length) {
      const local = tt - i * step;
      drawImg(imgs[i], local, i, i === 0 ? Math.min(1, Math.max(0, t / 0.8)) : 1);
      if (local > step && imgs[i + 1]) drawImg(imgs[i + 1], local - step, i + 1, Math.min(1, (local - step) / FADE));
    }
    if (t < TITLE + 0.6) {
      // carton de titre
      const a = t < TITLE - 0.6 ? Math.min(1, t / 0.6) : Math.max(0, (TITLE + 0.6 - t) / 1.2);
      g.fillStyle = `rgba(0,0,0,${0.35 * a})`;
      g.fillRect(0, 0, W, H);
      g.globalAlpha = a;
      g.fillStyle = '#fff';
      g.textAlign = 'center';
      g.shadowColor = 'rgba(0,0,0,.5)'; g.shadowBlur = H / 60;
      g.font = `700 ${Math.round(Math.min(W, H) / 11)}px -apple-system, system-ui, sans-serif`;
      g.fillText(title || 'Souvenirs', W / 2, H / 2);
      if (sub) { g.font = `500 ${Math.round(Math.min(W, H) / 26)}px -apple-system, system-ui, sans-serif`; g.fillText(sub, W / 2, H / 2 + Math.min(W, H) / 12); }
      g.shadowBlur = 0; g.globalAlpha = 1;
    }
    const end = Math.max(0, Math.min(1, (t - (total - 1.2)) / 1.2));
    if (end > 0) { g.fillStyle = `rgba(0,0,0,${end})`; g.fillRect(0, 0, W, H); }
  }

  // son
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  const out = ac.createGain();
  out.connect(ac.destination);
  let recDest = null;
  let music = null; let mine = null;
  function startMusic() {
    music?.stop(0.3);
    if (mine) { try { mine.stop(); } catch { /* déjà arrêtée */ } mine = null; }
    const mood = $('[data-f="mood"]').value;
    if (mood === 'none') return;
    if (mood === 'mine') {
      if (!wrap._buf) return;
      mine = ac.createBufferSource();
      mine.buffer = wrap._buf;
      const gg = ac.createGain();
      gg.gain.setValueAtTime(0.0001, ac.currentTime);
      gg.gain.exponentialRampToValueAtTime(1, ac.currentTime + 1.5);
      gg.gain.setValueAtTime(1, ac.currentTime + Math.max(2, total - now() - 2));
      gg.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + Math.max(2.5, total - now()));
      mine.connect(gg); gg.connect(out);
      mine.start(0, Math.min(now(), wrap._buf.duration - 1));
      music = { stop: () => { try { mine && mine.stop(); } catch { /* ignoré */ } } };
      return;
    }
    music = makeMusic(ac, out, mood);
    music.start();
  }

  function play(fromStart = false) {
    if (fromStart) { t0 = performance.now(); paused = false; }
    else if (paused) { t0 = performance.now() - pauseAt * 1000; paused = false; }
    ac.resume();
    startMusic();
    $('[data-f="play"]').textContent = '❚❚';
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(frame);
  }
  function pause() {
    if (paused) return;
    pauseAt = now(); paused = true;
    music?.stop(0.4); music = null;
    $('[data-f="play"]').textContent = '▶︎';
  }
  function finish() {
    music?.stop(1); music = null;
    paused = true; pauseAt = 0;
    $('[data-f="play"]').textContent = '↻';
    if (recording) recording.stop();
  }
  function close() {
    closed = true;
    cancelAnimationFrame(raf);
    music?.stop(0.2);
    if (recording) { recording.cancel = true; recording.stop(); }
    setTimeout(() => ac.close().catch(() => {}), 400);
    imgs.forEach((b) => b && b.close && b.close());
    removeEventListener('resize', size);
    document.removeEventListener('keydown', onKey);
    document.documentElement.style.overflow = '';
    wrap.remove();
  }
  const onKey = (e) => { if (e.key === 'Escape') close(); if (e.key === ' ') { e.preventDefault(); paused ? play() : pause(); } };
  document.addEventListener('keydown', onKey);

  /** Musique du film calculée d'un coup (pour l'export), ou null sans musique. */
  async function renderMusic() {
    const mood = $('[data-f="mood"]').value;
    if (mood === 'none' || (mood === 'mine' && !wrap._buf)) return null;
    const rate = 48000;
    const oac = new OfflineAudioContext(2, Math.ceil(total * rate), rate);
    if (mood === 'mine') {
      const src = oac.createBufferSource();
      src.buffer = wrap._buf;
      const gg = oac.createGain();
      gg.gain.setValueAtTime(0.0001, 0);
      gg.gain.exponentialRampToValueAtTime(1, 1.5);
      gg.gain.setValueAtTime(1, Math.max(2, total - 2));
      gg.gain.exponentialRampToValueAtTime(0.0001, total);
      src.connect(gg); gg.connect(oac.destination);
      src.start(0);
    } else makeMusic(oac, oac.destination, mood).offline(total);
    return oac.startRendering();
  }

  /** Export rapide image par image (WebCodecs) : MP4 H.264 + AAC 1080p, lisible partout (iPhone, WhatsApp…). */
  async function exportMp4() {
    const { lib } = await import('./video.js');
    const M = await lib();
    const portrait = innerHeight > innerWidth;
    const [EW, EH] = portrait ? [1080, 1920] : [1920, 1080];
    if (!(await M.canEncodeVideo('avc', { width: EW, height: EH, bitrate: 8e6 }))) return false;
    const btn = $('[data-f="rec"]');
    pause();
    cancelAnimationFrame(raf);
    recording = { cancel: false, stop() {} };
    btn.disabled = true;
    msg.hidden = false;
    try {
      while (loadedN < list.length) {
        if (closed || recording.cancel) return true;
        msg.textContent = `Chargement des photos… ${loadedN}/${list.length}`;
        await new Promise((r) => setTimeout(r, 200));
      }
      msg.textContent = 'Préparation de la musique…';
      const music = await renderMusic().catch(() => null);
      const withAudio = !!music && (await M.ensureAac().catch(() => false));
      W = cv.width = EW; H = cv.height = EH;
      const output = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new M.BufferTarget() });
      const video = new M.CanvasSource(cv, { codec: 'avc', bitrate: 8e6, keyFrameInterval: 2 });
      output.addVideoTrack(video, { frameRate: 30 });
      const audio = withAudio ? new M.AudioBufferSource({ codec: 'aac', bitrate: 160e3 }) : null;
      if (audio) output.addAudioTrack(audio);
      await output.start();
      const n = Math.ceil(total * 30);
      for (let i = 0; i < n; i++) {
        if (closed || recording.cancel) { await output.cancel(); return true; }
        drawAt(i / 30);
        await video.add(i / 30, 1 / 30);
        if (i % 15 === 0) { msg.textContent = `Création de la vidéo… ${Math.round((100 * i) / n)} %`; btn.textContent = `● ${Math.round((100 * i) / n)} %`; }
      }
      video.close();
      if (audio) { await audio.add(music); audio.close(); }
      await output.finalize();
      const file = new File([output.target.buffer], `${(title || 'Souvenirs').replace(/[\\/:*?"<>|]/g, '_')}.mp4`, { type: 'video/mp4' });
      ready(file);
      return true;
    } finally {
      recording = null;
      btn.textContent = '⬇︎ Enregistrer la vidéo';
      btn.disabled = false;
      size();
      if (!closed) drawAt(0);
    }
  }
  function ready(file) {
    msg.hidden = false;
    msg.innerHTML = `Vidéo prête (${(file.size / 1e6).toFixed(1)} Mo). <button class="film-btn" data-f="save">Télécharger</button>${navigator.canShare && navigator.canShare({ files: [file] }) ? ' <button class="film-btn" data-f="share">Partager</button>' : ''}`;
    wrap._file = file;
  }

  async function record() {
    if (window.VideoEncoder) {
      try { if (await exportMp4()) return; } catch (e) { console.warn('Export WebCodecs impossible, enregistrement en direct', e); }
    }
    if (!window.MediaRecorder || !cv.captureStream) { toast('Ce navigateur ne sait pas enregistrer de vidéo. Essaie Chrome ou Safari récent.'); return; }
    const types = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
    const type = types.find((t) => MediaRecorder.isTypeSupported(t));
    if (!type) { toast('Aucun format vidéo disponible dans ce navigateur.'); return; }
    if (loadedN < list.length) toast('Les photos se chargent encore : l’enregistrement les attendra.', 4000);
    pause();
    const portrait = innerHeight > innerWidth;
    W = cv.width = portrait ? 720 : 1280;
    H = cv.height = portrait ? 1280 : 720;
    recDest = recDest || ac.createMediaStreamDestination();
    out.connect(recDest);
    const stream = new MediaStream([...cv.captureStream(30).getVideoTracks(), ...recDest.stream.getAudioTracks()]);
    const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 5e6 });
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recording = rec;
    $('[data-f="rec"]').textContent = '● Enregistrement…';
    $('[data-f="rec"]').disabled = true;
    rec.onstop = async () => {
      out.disconnect(recDest);
      const cancel = rec.cancel;
      recording = null;
      $('[data-f="rec"]').textContent = '⬇︎ Enregistrer la vidéo';
      $('[data-f="rec"]').disabled = false;
      size();
      if (cancel || closed) return;
      const ext = type.startsWith('video/mp4') ? 'mp4' : 'webm';
      ready(new File([new Blob(chunks, { type: type.split(';')[0] })], `${(title || 'Souvenirs').replace(/[\\/:*?"<>|]/g, '_')}.${ext}`, { type: type.split(';')[0] }));
    };
    rec.start(1000);
    play(true);
  }

  wrap.addEventListener('click', async (e) => {
    const f = e.target.closest('[data-f]')?.dataset.f;
    if (f === 'close') close();
    if (f === 'play') { if (!paused) pause(); else play(pauseAt === 0 && now() === 0); }
    if (f === 'rec') record();
    if (f === 'save' && wrap._file) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(wrap._file); a.download = wrap._file.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    if (f === 'share' && wrap._file) { try { await navigator.share({ files: [wrap._file], title }); } catch (err) { if (err.name !== 'AbortError') toast(err.message); } }
    if (!f && e.target === cv) { if (paused) play(now() === 0); else pause(); }
  });
  $('[data-f="mood"]').addEventListener('change', (e) => {
    if (e.target.value === 'mine' && !wrap._buf) { $('input[type=file]').click(); return; }
    if (!paused) startMusic();
  });
  $('input[type=file]').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try { wrap._buf = await ac.decodeAudioData(await file.arrayBuffer()); if (!paused) startMusic(); } catch { toast('Ce fichier audio n’est pas lisible.'); }
  });
  play(true);
}
