// Écran de l'appli Photo + : connexion, autorisation, suivi et réglages de la sauvegarde.
// Tout le travail (lecture de la pellicule, envois) est fait par le plugin natif PhotoBackup.
'use strict';

(function () {
  const $ = (s) => document.querySelector(s);
  const cap = window.capacitorExports;
  const native = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const PB = cap && cap.registerPlugin('PhotoBackup');
  const AppPlugin = cap && cap.registerPlugin('App');
  const DEFAULT_SERVER = 'https://photo-plus-livid.vercel.app';
  let cfg = null;
  let pollTimer = null;

  function show(id) {
    for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id;
    if (id === 'main') startPolling(); else stopPolling();
  }

  /** Accepte le lien complet (https://site/#k=CLÉ), un lien photoplus://connect#u=…&k=…, ou la clé seule. */
  function parseLink(txt) {
    const t = String(txt || '').trim();
    if (!t) return null;
    try {
      const u = new URL(t);
      const h = new URLSearchParams(u.hash.slice(1));
      if (u.protocol === 'photoplus:') {
        const s = h.get('u') || DEFAULT_SERVER;
        return h.get('k') ? { server: new URL(s).origin, key: h.get('k') } : null;
      }
      if (h.get('k')) return { server: u.origin, key: h.get('k') };
      return null;
    } catch {
      return /^[\w.~-]{16,}$/.test(t) ? { server: DEFAULT_SERVER, key: t } : null;
    }
  }

  async function connect(link) {
    const err = $('#connectError');
    err.hidden = true;
    const p = parseLink(link);
    if (!p) { err.textContent = 'Ce lien n’est pas reconnu. Copie le lien secret complet depuis le site (menu ⋯).'; err.hidden = false; return; }
    const btn = $('#connectBtn');
    btn.disabled = true;
    btn.textContent = 'Vérification…';
    try {
      const r = await PB.testConnection(p);
      if (!r.ok) {
        err.textContent = r.status === 403
          ? 'Ce lien ne permet que de regarder (lien consultation). Il faut le lien secret principal pour ajouter des photos.'
          : r.status === 401 ? 'Lien secret refusé par le site.' : (r.error || 'Connexion impossible');
        err.hidden = false;
        return;
      }
      cfg = await PB.setConfig({ server: p.server, key: p.key });
      await route();
    } catch (e) {
      err.textContent = e.message || String(e);
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Se connecter';
    }
  }

  async function route() {
    cfg = await PB.getConfig();
    if (!cfg.hasKey) return show('connect');
    const { photos } = await PB.permission();
    if (photos === 'granted' || (photos === 'limited' && localStorage.getItem('pp.limitedOk'))) return openMain();
    $('#permLimited').hidden = photos !== 'limited';
    $('#permSettings').hidden = photos !== 'denied' && photos !== 'limited';
    $('#permSkip').hidden = photos !== 'limited';
    $('#permBtn').hidden = photos === 'denied';
    show('perm');
  }

  function openMain() {
    $('#auto').checked = cfg.auto;
    $('#wifiOnly').checked = cfg.wifiOnly;
    $('#videos').checked = cfg.videos;
    $('#cameraOnly').checked = cfg.cameraOnly;
    $('#cameraOnlyRow').hidden = cfg.platform !== 'android';
    $('#iosNote').hidden = cfg.platform !== 'ios';
    $('#androidNote').hidden = cfg.platform !== 'android';
    const since = Number(cfg.since) || 0;
    const mode = localStorage.getItem('pp.sinceMode') || (since ? 'date' : 'all');
    $('#sinceMode').value = mode;
    $('#sinceDateRow').hidden = mode !== 'date';
    if (since) $('#sinceDate').value = new Date(since).toISOString().slice(0, 10);
    show('main');
    if (cfg.auto && !localStorage.getItem('pp.started')) {
      // premier lancement : on démarre tout de suite
      localStorage.setItem('pp.started', '1');
      PB.start();
    }
  }

  const PHASES = {
    idle: ['En attente', ''],
    scanning: ['Analyse de la pellicule…', 'run'],
    checking: ['Vérification…', 'run'],
    uploading: ['Envoi en cours', 'run'],
    'waiting-wifi': ['En attente du Wi-Fi', 'wait'],
    offline: ['Pas de réseau', 'wait'],
    paused: ['En pause', 'wait'],
    done: ['À jour ✓', 'ok'],
    error: ['Problème', 'bad'],
    'no-permission': ['Accès aux photos refusé', 'bad'],
  };
  const fmt = (n) => Number(n || 0).toLocaleString('fr-FR');
  function fmtSize(b) {
    if (b > 1e9) return `${(b / 1e9).toFixed(1).replace('.', ',')} Go`;
    if (b > 1e6) return `${Math.round(b / 1e6)} Mo`;
    return `${Math.round(b / 1e3)} Ko`;
  }

  // vitesse moyenne sur les 20 dernières secondes
  let samples = [];
  function speedOf(s) {
    const now = Date.now();
    if (samples.length && (s.startedAt !== samples[0].run || s.bytes < samples[samples.length - 1].b)) samples = [];
    samples.push({ t: now, b: s.bytes || 0, d: s.done || 0, run: s.startedAt });
    while (samples.length > 2 && now - samples[0].t > 20000) samples.shift();
    const a = samples[0];
    const dt = (now - a.t) / 1000;
    if (dt < 3) return { bps: 0, ips: 0 };
    return { bps: Math.max(0, (s.bytes - a.b) / dt), ips: Math.max(0, (s.done - a.d) / dt) };
  }
  function fmtDuration(sec) {
    if (!isFinite(sec) || sec <= 0) return '–';
    if (sec < 90) return '1 min';
    if (sec < 3600) return `${Math.round(sec / 60)} min`;
    if (sec < 48 * 3600) { const h = Math.floor(sec / 3600); const m = Math.round((sec % 3600) / 60); return m ? `${h} h ${String(m).padStart(2, '0')}` : `${h} h`; }
    return `${Math.round(sec / 86400)} jours`;
  }

  async function refresh() {
    let s;
    try { s = await PB.status(); } catch { return; }
    let phase = s.phase || 'idle';
    if (!s.running && phase === 'idle' && s.total && s.pending === 0) phase = 'done';
    if (!s.running && phase === 'idle' && s.pending > 0 && !s.networkOk) phase = cfg.wifiOnly ? 'waiting-wifi' : 'offline';
    const [label, cls] = PHASES[phase] || [phase, ''];
    const pill = $('#phase');
    pill.textContent = label;
    pill.className = `pill ${cls}`;
    const pct = s.total ? Math.floor((100 * s.done) / s.total) : 0;
    $('#ring').style.background = `conic-gradient(var(--ok) ${pct}%, var(--fill) 0)`;
    $('#pct').textContent = s.total ? `${pct} %` : '–';
    $('#doneN').textContent = fmt(s.done);
    $('#totalN').textContent = fmt(s.total);
    const bits = [];
    if (s.pending) bits.push(`${fmt(s.pending)} à envoyer`);
    if (s.sent) bits.push(`${fmt(s.sent)} envoyé${s.sent > 1 ? 's' : ''}`);
    if (s.skipped) bits.push(`${fmt(s.skipped)} déjà en ligne`);
    if (s.inFlight) bits.push(`${fmt(s.inFlight)} en cours d’envoi`);
    $('#pendingTxt').textContent = bits.join(' · ');

    // vitesse, temps restant, volume
    const sp = s.running ? speedOf(s) : { bps: 0, ips: 0 };
    $('#stats').hidden = !s.running || !s.pending;
    $('#speed').textContent = sp.bps > 0 ? `${(sp.bps / 1e6).toFixed(1).replace('.', ',')} Mo/s` : '–';
    const left = s.remainingBytes > 0 ? s.remainingBytes : 0;
    $('#leftSize').textContent = left ? fmtSize(left) : `${fmt(s.pending)}`;
    const eta = left && sp.bps > 0 ? left / sp.bps : sp.ips > 0 ? s.pending / sp.ips : 0;
    $('#eta').textContent = fmtDuration(eta);

    // fichiers en cours (plusieurs à la fois)
    const act = (s.active && s.active.length ? s.active : s.current ? [{ name: s.current, progress: s.fileProgress }] : []).slice(0, 4);
    const box = $('#activeList');
    box.innerHTML = '';
    for (const a of act) {
      const d = document.createElement('div');
      d.className = 'current';
      d.innerHTML = '<div class="current-name"></div><div class="bar"><i></i></div>';
      d.querySelector('.current-name').textContent = a.name;
      d.querySelector('i').style.width = `${Math.round((a.progress || 0) * 100)}%`;
      box.appendChild(d);
    }

    $('#fastCard').hidden = !(s.pending > 30);
    $('#lastError').hidden = !s.lastError;
    $('#lastError').textContent = s.lastError ? `Dernière erreur : ${s.lastError}` : '';
    $('#startBtn').hidden = !!s.running;
    $('#stopBtn').hidden = !s.running;
    $('#lastRun').textContent = s.lastRun ? `Dernière vérification : ${new Date(s.lastRun).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })}` : '';
    // écran allumé seulement pendant l'import
    const awake = localStorage.getItem('pp.keepAwake') === '1' && !!s.running && s.pending > 0;
    if (awake !== lastAwake) { lastAwake = awake; PB.keepAwake({ on: awake }).catch(() => {}); }
    if (s.permission === 'prompt' || s.permission === 'denied') route();
  }
  let lastAwake = null;
  function startPolling() {
    stopPolling();
    refresh();
    pollTimer = setInterval(refresh, 1500);
  }
  function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

  async function save(patch) {
    cfg = await PB.setConfig(patch);
    refresh();
  }

  // --- événements ---------------------------------------------------------------
  $('#connectForm').addEventListener('submit', (e) => { e.preventDefault(); connect($('#link').value); });
  $('#permBtn').onclick = async () => {
    const { photos } = await PB.askPermission();
    if (photos === 'limited') localStorage.removeItem('pp.limitedOk');
    route();
  };
  $('#permSettings').onclick = () => PB.openSettings();
  $('#permSkip').onclick = () => { localStorage.setItem('pp.limitedOk', '1'); route(); };
  $('#startBtn').onclick = async () => { await PB.start(); refresh(); };
  $('#stopBtn').onclick = async () => { await PB.stop(); refresh(); };
  $('#openSite').onclick = async () => {
    const { key } = await PB.getKey();
    location.href = `${cfg.server}/#k=${encodeURIComponent(key)}`;
  };
  $('#keepAwake').checked = localStorage.getItem('pp.keepAwake') !== '0';
  if (localStorage.getItem('pp.keepAwake') == null) localStorage.setItem('pp.keepAwake', '1');
  $('#keepAwake').addEventListener('change', (e) => { localStorage.setItem('pp.keepAwake', e.target.checked ? '1' : '0'); lastAwake = null; refresh(); });
  for (const id of ['auto', 'wifiOnly', 'videos', 'cameraOnly']) {
    $(`#${id}`).addEventListener('change', (e) => save({ [id]: e.target.checked }));
  }
  $('#sinceMode').addEventListener('change', (e) => {
    const m = e.target.value;
    localStorage.setItem('pp.sinceMode', m);
    $('#sinceDateRow').hidden = m !== 'date';
    if (m === 'all') save({ since: 0 });
    if (m === 'today') save({ since: Date.now() });
    if (m === 'date' && $('#sinceDate').value) save({ since: Date.parse(`${$('#sinceDate').value}T00:00:00`) });
  });
  $('#sinceDate').addEventListener('change', (e) => { if (e.target.value) save({ since: Date.parse(`${e.target.value}T00:00:00`) }); });
  $('#recheck').onclick = async () => {
    if (!confirm('Revérifier toute la pellicule ? Rien ne sera envoyé deux fois : le site répond pour chaque photo si elle est déjà là.')) return;
    await PB.resetDone();
    await PB.start();
    refresh();
  };
  $('#logout').onclick = async () => {
    if (!confirm('Déconnecter l’appli ? La sauvegarde automatique s’arrête (tes photos en ligne ne sont pas touchées).')) return;
    await PB.stop();
    await PB.setConfig({ key: '', auto: false });
    localStorage.removeItem('pp.started');
    $('#link').value = '';
    route();
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) route(); });

  // Lien « photoplus://connect#u=…&k=… » ouvert depuis le site sur ce téléphone
  if (AppPlugin) {
    AppPlugin.addListener('appUrlOpen', (ev) => {
      if (ev && ev.url && ev.url.startsWith('photoplus://')) { $('#link').value = ev.url; connect(ev.url); }
    });
  }

  if (!native || !PB) {
    document.body.innerHTML = '<p style="padding:24px">Cette page est l’écran de l’appli mobile Photo +. Ouvre-la depuis l’appli installée sur ton téléphone.</p>';
    return;
  }
  route().then(async () => {
    // appli ouverte par un lien photoplus:// alors qu'elle était fermée
    try {
      const r = AppPlugin && (await AppPlugin.getLaunchUrl());
      if (r && r.url && r.url.startsWith('photoplus://') && !cfg.hasKey) { $('#link').value = r.url; connect(r.url); }
    } catch { /* rien */ }
  });
})();
