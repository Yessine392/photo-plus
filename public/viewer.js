// Visionneuse plein écran : glisser pour changer de photo, pincer / double-toucher pour zoomer,
// glisser vers le bas pour fermer, vers le haut pour les infos, diaporama.
const SAFARI = /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent);
const WEB_IMG = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);
const canShowOriginal = (it) => !it.e && canShowOriginalFormat(it); // photo retouchée : on reste sur la version retouchée
const canShowOriginalFormat = (it) => WEB_IMG.has(it.ext) || (SAFARI && (it.ext === 'heic' || it.ext === 'heif'));
const MAX_ZOOM = 8;
const SLIDE_MS = 3500;

const ICON = {
  close: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>',
  share: '<svg viewBox="0 0 24 24"><path d="M12 3v12M7.5 7.5L12 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  fav: '<svg viewBox="0 0 24 24"><path d="M12 20s-7.5-4.5-7.5-10A4.2 4.2 0 0 1 12 7.5 4.2 4.2 0 0 1 19.5 10c0 5.5-7.5 10-7.5 10z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  favOn: '<svg viewBox="0 0 24 24"><path d="M12 20s-7.5-4.5-7.5-10A4.2 4.2 0 0 1 12 7.5 4.2 4.2 0 0 1 19.5 10c0 5.5-7.5 10-7.5 10z" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  trim: '<svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="3" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="6" cy="18" r="3" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8.2 8.2L20 19M8.2 15.8L20 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M13.5 6.5l4 4" stroke="currentColor" stroke-width="2"/></svg>',
  comment: '<svg viewBox="0 0 24 24"><path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>',
  info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 11v6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="7.6" r="1.3" fill="currentColor"/></svg>',
  album: '<svg viewBox="0 0 24 24"><rect x="3.5" y="6.5" width="13" height="13" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M10 10v6M7 13h6M7 3.5h10a3.5 3.5 0 0 1 3.5 3.5v10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  download: '<svg viewBox="0 0 24 24"><path d="M12 3v12M7.5 10.5L12 15l4.5-4.5M5 20h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

const SOURCES = { snapchat: 'Snapchat', 'ios-shortcut': 'Raccourci iPhone', shortcut: 'Raccourci iPhone', share: 'Partage Android', web: 'Navigateur' };
const DATE_SOURCES = { exif: 'appareil photo', nom: 'nom du fichier', fichier: 'date du fichier', quicktime: 'vidéo', mp4: 'vidéo', snapchat: 'Snapchat' };

export function createViewer(ctx) {
  const { el, fileInfo, thumbUrl, isFav, isAdmin, placeOf, fmtSize, F, esc, cap, toast } = ctx;
  const commentsOf = ctx.commentsOf || (() => []);
  el.innerHTML = `
    <div class="v-bg"></div>
    <div class="v-track"></div>
    <button class="v-nav prev v-chrome" aria-label="Précédent">‹</button>
    <button class="v-nav next v-chrome" aria-label="Suivant">›</button>
    <div class="v-top v-chrome">
      <button class="v-btn" data-v="close" aria-label="Fermer">${ICON.close}</button>
      <div class="v-t"><b></b><span></span></div>
      <button class="v-live-btn" data-v="live" aria-label="Lire la photo animée" hidden>LIVE</button>
      <button class="v-btn" data-v="trim" aria-label="Découper la vidéo" hidden>${ICON.trim}</button>
      <button class="v-btn" data-v="edit" aria-label="Retoucher" hidden>${ICON.edit}</button>
      <button class="v-btn" data-v="play" aria-label="Diaporama">${ICON.play}</button>
    </div>
    <div class="v-bottom v-chrome">
      <button class="v-btn" data-v="share" aria-label="Partager">${ICON.share}</button>
      <button class="v-btn" data-v="fav" aria-label="Favori">${ICON.fav}</button>
      <button class="v-btn" data-v="info" aria-label="Informations">${ICON.info}</button>
      <button class="v-btn v-cm" data-v="comment" aria-label="Commentaires">${ICON.comment}<i></i></button>
      <button class="v-btn" data-v="album" aria-label="Ajouter à un album">${ICON.album}</button>
      <button class="v-btn" data-v="download" aria-label="Télécharger l’original">${ICON.download}</button>
      <button class="v-btn danger" data-v="delete" aria-label="Supprimer">${ICON.trash}</button>
    </div>
    <div class="v-info" aria-live="polite"></div>`;
  const $ = (s) => el.querySelector(s);
  const track = $('.v-track');
  const bg = $('.v-bg');
  const info = $('.v-info');
  const slides = [0, 1, 2].map(() => {
    const s = document.createElement('div');
    s.className = 'v-slide';
    track.appendChild(s);
    return s;
  });

  let list = [];
  let idx = 0;
  let open = false;
  let slideTimer = null;
  let infoOpen = false;
  const cache = new Map(); // b → { box, media, kind, loaded }
  const api = { open: openV, close, isOpen: () => open, refresh, onClosed: null, invalidate };
  function invalidate(b) {
    const e = cache.get(b);
    if (e) { cache.delete(b); e.media.removeAttribute('src'); }
    if (open) render();
  }

  const W = () => el.clientWidth;
  const H = () => el.clientHeight;
  const cur = () => list[idx];

  // ---------------------------------------------------------------------------------------
  // Construction d'une diapositive
  // ---------------------------------------------------------------------------------------
  function fitBox(entry) {
    const m = entry.media;
    if (entry.kind !== 'image') return;
    const nw = m.naturalWidth || entry.aw || 1;
    const nh = m.naturalHeight || entry.ah || 1;
    if (!entry.aw && m.naturalWidth) { entry.aw = nw; entry.ah = nh; }
    const k = Math.min(W() / entry.aw, H() / entry.ah);
    m.style.width = `${Math.round(entry.aw * k)}px`;
    m.style.height = `${Math.round(entry.ah * k)}px`;
  }

  function loadInto(entry, url, level) {
    return new Promise((resolve) => {
      const im = new Image();
      im.decoding = 'async';
      im.onload = async () => {
        try { await im.decode(); } catch { /* déjà décodée */ }
        if (level > entry.level) {
          entry.level = level;
          if (!entry.aw) { entry.aw = im.naturalWidth; entry.ah = im.naturalHeight; }
          entry.media.src = url;
          fitBox(entry);
          entry.spin && entry.spin.remove();
          entry.spin = null;
        }
        resolve(true);
      };
      im.onerror = () => resolve(false);
      im.src = url;
    });
  }

  function build(it) {
    if (cache.has(it.b)) return cache.get(it.b);
    const box = document.createElement('div');
    box.style.cssText = 'display:contents';
    const entry = { box, it, level: 0, kind: it.video ? 'video' : 'image' };
    const t = thumbUrl(it);
    if (it.video) {
      const v = document.createElement('video');
      v.className = 'v-media';
      v.playsInline = true;
      v.controls = true;
      v.preload = 'none';
      if (t) v.poster = t;
      entry.media = v;
      box.appendChild(v);
    } else {
      const img = document.createElement('img');
      img.className = 'v-media';
      img.alt = '';
      img.draggable = false;
      img.style.maxWidth = img.style.maxHeight = 'none';
      entry.media = img;
      box.appendChild(img);
      const spin = document.createElement('div');
      spin.className = 'v-spin';
      entry.spin = spin;
      box.appendChild(spin);
      if (t) {
        img.src = t;
        entry.level = 1;
        img.onload = () => { if (entry.level === 1) fitBox(entry); };
      }
      fileInfo(it.b).then(async (f) => {
        entry.f = f;
        let ok = false;
        if (it.p) ok = await loadInto(entry, f.p, 2);
        if (!ok && canShowOriginal(it)) ok = await loadInto(entry, f.o, 3);
        if (!ok) {
          entry.spin && entry.spin.remove();
          entry.spin = null;
          if (entry.level === 0) {
            const note = document.createElement('div');
            note.className = 'v-note';
            note.textContent = 'Aperçu indisponible pour ce format. L’original est intact : télécharge-le pour l’ouvrir.';
            box.appendChild(note);
          }
        }
      }).catch(() => { entry.spin && entry.spin.remove(); });
    }
    cache.set(it.b, entry);
    if (cache.size > 30) {
      for (const [b, e] of cache) {
        if (cache.size <= 24) break;
        if (!list.slice(Math.max(0, idx - 2), idx + 3).some((x) => x.b === b)) { cache.delete(b); e.media.removeAttribute('src'); }
      }
    }
    return entry;
  }

  /** Charge la meilleure qualité (l'original) quand on zoome fort. */
  function upgrade(entry) {
    if (!entry || entry.kind !== 'image' || entry.level >= 3 || entry.upgrading || !canShowOriginal(entry.it)) return;
    entry.upgrading = true;
    fileInfo(entry.it.b).then((f) => loadInto(entry, f.o, 3)).finally(() => (entry.upgrading = false));
  }

  async function startVideo(entry) {
    if (entry.kind !== 'video' || entry.media.src) return;
    try {
      const f = await fileInfo(entry.it.b);
      if (!entry.media.src) {
        entry.media.preload = 'auto';
        // version de lecture légère (public/video.js) si elle existe, sinon l'original
        const src = ctx.player ? ctx.player.src(entry.it, f) : f.o;
        entry.media.src = src;
        entry.media.onerror = () => {
          if (src !== f.o && entry.media.src === src) { entry.media.src = f.o; return; } // repli sur l'original
          if (!entry.noted) {
            entry.noted = true;
            const note = document.createElement('div');
            note.className = 'v-note';
            note.textContent = 'Ce navigateur ne sait pas lire cette vidéo. L’original est intact : télécharge-la pour la regarder.';
            entry.box.appendChild(note);
          }
        };
      }
    } catch (e) { toast(`Vidéo indisponible : ${e.message}`); }
  }

  // ---------------------------------------------------------------------------------------
  // Rendu
  // ---------------------------------------------------------------------------------------
  let Z = { s: 1, x: 0, y: 0 };
  function applyZoom(anim) {
    const e = cache.get(cur()?.b);
    if (!e || e.kind !== 'image') return;
    const m = e.media;
    m.style.transition = anim ? 'transform .25s cubic-bezier(.2,.8,.2,1)' : 'none';
    m.style.transform = Z.s === 1 && !Z.x && !Z.y ? '' : `translate(${Z.x}px, ${Z.y}px) scale(${Z.s})`;
    if (Z.s > 1.6) upgrade(e);
  }
  function resetZoom() { Z = { s: 1, x: 0, y: 0 }; }

  function render() {
    const it = cur();
    if (!it) return;
    stopLive();
    resetZoom();
    [-1, 0, 1].forEach((d, k) => {
      const s = slides[k];
      s.style.transform = `translateX(${d * 100}%)`;
      const nb = list[idx + d];
      const want = nb ? build(nb) : null;
      if (s.firstChild !== (want && want.box)) {
        s.textContent = '';
        if (want) s.appendChild(want.box);
      }
      if (want) {
        const m = want.media;
        m.style.transition = 'none';
        m.style.transform = '';
        if (want.kind === 'image') fitBox(want);
        if (want.kind === 'video' && d !== 0) m.pause();
      }
    });
    track.style.transition = 'none';
    track.style.transform = '';
    const e = cache.get(it.b);
    if (e.kind === 'video' && !slideTimer) startVideo(e);
    // bande d'images, découpe (public/video.js)
    if (ctx.player) {
      if (e.kind === 'video') fileInfo(it.b).then((f) => { if (open && cur() === it) ctx.player.attach(it, e, f); }).catch(() => {});
      else ctx.player.attach(null);
    }
    // précharge les voisines un peu plus loin
    [idx + 2, idx - 2].forEach((j) => list[j] && !list[j].video && fileInfo(list[j].b).catch(() => {}));
    chrome();
    if (infoOpen) fillInfo();
  }

  function chrome() {
    const it = cur();
    if (!it) return;
    const d = it.d;
    const now = new Date();
    let title = 'Date inconnue';
    let sub = '';
    if (d) {
      title = cap(F.dm.format(d)) + (d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : '');
      sub = F.time.format(d);
    }
    const p = placeOf(it);
    if (p) sub = [p.c || p.r, sub].filter(Boolean).join(' · ');
    if (list.length > 1) sub = [sub, `${idx + 1} sur ${list.length.toLocaleString('fr-FR')}`].filter(Boolean).join(' · ');
    $('.v-t b').textContent = title;
    $('.v-t span').textContent = sub;
    const fav = $('[data-v="fav"]');
    const on = isFav(it.b);
    fav.classList.toggle('on', on);
    fav.innerHTML = on ? ICON.favOn : ICON.fav;
    fav.hidden = !isAdmin();
    $('[data-v="album"]').hidden = !isAdmin();
    $('[data-v="delete"]').hidden = !isAdmin();
    $('[data-v="info"]').classList.toggle('on-info', infoOpen);
    $('[data-v="live"]').hidden = !(it.live || it.lv);
    $('[data-v="edit"]').hidden = !(ctx.onEdit && isAdmin() && !it.video && it.p && !it.x);
    $('[data-v="trim"]').hidden = !(ctx.player && ctx.onTrim && isAdmin() && it.video && !it.x);
    const nc = commentsOf(it.b).filter((c) => !c.r).length;
    const cb = $('[data-v="comment"]');
    cb.hidden = !ctx.onComment;
    cb.querySelector('i').textContent = nc ? String(nc) : '';
    $('[data-v="play"]').innerHTML = slideTimer ? ICON.pause : ICON.play;
    $('[data-v="play"]').hidden = list.filter((x) => !x.video).length < 2;
    $('.v-nav.prev').hidden = idx === 0;
    $('.v-nav.next').hidden = idx >= list.length - 1;
  }

  function setBare(on) {
    el.classList.toggle('bare', on);
    el.classList.toggle('dark', on);
  }

  // ---------------------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------------------
  let animating = false;
  function go(dir, { fade = false } = {}) {
    const j = idx + dir;
    if (animating || j < 0 || j >= list.length) { snapBack(); return false; }
    const old = cache.get(cur().b);
    if (old && old.kind === 'video') old.media.pause();
    animating = true;
    if (fade) {
      track.style.transition = 'opacity .45s ease';
      track.style.opacity = '0';
      setTimeout(() => {
        idx = j;
        render();
        requestAnimationFrame(() => {
          track.style.transition = 'opacity .45s ease';
          track.style.opacity = '1';
          animating = false;
        });
      }, 450);
    } else {
      track.style.transition = 'transform .3s cubic-bezier(.2,.8,.2,1)';
      track.style.transform = `translateX(${-dir * (W() + 0)}px)`;
      setTimeout(() => {
        idx = j;
        render();
        animating = false;
      }, 300);
    }
    return true;
  }
  function snapBack() {
    track.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1)';
    track.style.transform = '';
  }

  function stopSlideshow() {
    if (!slideTimer) return;
    clearInterval(slideTimer);
    slideTimer = null;
    chrome();
  }
  function startSlideshow() {
    stopSlideshow();
    const imgs = list.filter((x) => !x.video);
    if (imgs.length < 2) return;
    if (imgs.length !== list.length) {
      const curB = cur().b;
      list = imgs;
      idx = Math.max(0, list.findIndex((x) => x.b === curB));
      render();
    }
    setBare(true);
    if (infoOpen) toggleInfo(false);
    slideTimer = setInterval(() => {
      if (idx >= list.length - 1) { stopSlideshow(); setBare(false); return; }
      go(1, { fade: true });
    }, SLIDE_MS);
    chrome();
  }

  // ---------------------------------------------------------------------------------------
  // Photos animées (Live Photo iPhone : photo + courte vidéo ; Motion Photo Android : vidéo extraite)
  // ---------------------------------------------------------------------------------------
  let liveVid = null;
  function stopLive() {
    if (!liveVid) return;
    const v = liveVid;
    liveVid = null;
    v.pause();
    v.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200 }).onfinish = () => v.remove();
  }
  async function playLive() {
    const it = cur();
    const e = curEntry();
    if (!it || !e || !(it.live || it.lv)) return;
    stopLive();
    const btn = $('[data-v="live"]');
    btn.classList.add('on');
    try {
      let url;
      if (it.live) { const f = await fileInfo(it.live.b); url = ctx.player ? ctx.player.src(it.live, f) : f.o; } else url = (await fileInfo(it.b)).v;
      if (!url || cur() !== it) return;
      const slide = slides[1].getBoundingClientRect();
      const r = e.media.getBoundingClientRect();
      const v = document.createElement('video');
      v.className = 'v-live';
      v.playsInline = true;
      v.src = url;
      Object.assign(v.style, { left: `${r.left - slide.left}px`, top: `${r.top - slide.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      slides[1].appendChild(v);
      liveVid = v;
      v.onended = stopLive;
      v.onerror = () => { stopLive(); toast('Ce navigateur ne sait pas lire cette vidéo.'); };
      await v.play().catch(() => { v.muted = true; return v.play(); });
    } catch (err) { toast(`Lecture impossible : ${err.message}`); } finally { btn.classList.remove('on'); }
  }

  // ---------------------------------------------------------------------------------------
  // Panneau d'informations
  // ---------------------------------------------------------------------------------------
  function miniMap(g) {
    const z = 13;
    const n = 2 ** z;
    const fx = ((g[1] + 180) / 360) * n;
    const r = (g[0] * Math.PI) / 180;
    const fy = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
    const tx = Math.floor(fx);
    const ty = Math.floor(fy);
    let html = '';
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const x = ((tx + dx) % n + n) % n;
        const left = (tx + dx - fx) * 256;
        const top = (ty + dy - fy) * 256;
        html += `<img src="https://tile.openstreetmap.org/${z}/${x}/${ty + dy}.png" alt="" loading="lazy" style="position:absolute;width:256px;height:256px;left:calc(50% + ${left.toFixed(1)}px);top:calc(50% + ${top.toFixed(1)}px)">`;
      }
    }
    html += '<span style="position:absolute;left:50%;top:50%;width:16px;height:16px;margin:-8px 0 0 -8px;border-radius:50%;background:var(--accent);border:3px solid #fff;box-shadow:0 1px 6px rgba(0,0,0,.5)"></span>';
    return `<div class="minimap"><a href="#" data-v="map" aria-label="Voir sur la carte" style="position:relative;overflow:hidden">${html}</a></div>`;
  }

  const row = (k, v) => (v || v === 0 ? `<div class="row"><span>${esc(k)}</span><span>${esc(v)}</span></div>` : '');
  function exposure(x) {
    const v = Number(x);
    if (!v) return '';
    return v >= 1 ? `${v.toLocaleString('fr-FR')} s` : `1/${Math.round(1 / v)} s`;
  }

  const AGO = new Intl.RelativeTimeFormat('fr-FR', { numeric: 'auto' });
  function ago(iso) {
    const s = (Date.parse(iso) - Date.now()) / 1000;
    if (!isFinite(s)) return '';
    if (s > -60) return 'à l’instant';
    if (s > -3600) return AGO.format(Math.round(s / 60), 'minute');
    if (s > -86400) return AGO.format(Math.round(s / 3600), 'hour');
    if (s > -86400 * 7) return AGO.format(Math.round(s / 86400), 'day');
    return F.long.format(new Date(iso));
  }
  const EMOJIS = ['❤️', '😂', '😮', '👍', '😢', '🔥'];
  const isMine = ctx.isMine || (() => false);
  const authorOf = (c) => c.by || (c.guest ? 'Invité' : ctx.ownerLabel || (isAdmin() ? 'Moi' : 'Propriétaire'));
  function reactionsHtml(all) {
    if (!ctx.onReact) return '';
    const rs = all.filter((c) => c.r);
    return `<div class="reacts" role="group" aria-label="Réactions">${EMOJIS.map((e) => {
      const mine = rs.filter((c) => c.r === e);
      const on = mine.some(isMine);
      const names = [...new Set(mine.map(authorOf))].join(', ');
      return `<button type="button" data-react="${e}" class="${on ? 'on' : ''}" aria-pressed="${on}" title="${esc(names)}">${e}${mine.length ? `<b>${mine.length}</b>` : ''}</button>`;
    }).join('')}</div>${rs.length ? `<div class="react-who">${esc([...new Set(rs.map((c) => `${authorOf(c)} ${c.r}`))].join(' · '))}</div>` : ''}`;
  }
  function commentsHtml(it) {
    const all = commentsOf(it.b);
    const cs = all.filter((c) => !c.r);
    return `${reactionsHtml(all)}<h4>Commentaires${cs.length ? ` <small>${cs.length}</small>` : ''}</h4>
      ${cs.map((c) => `<div class="cmt" data-id="${esc(c.id)}">
        <div class="cmt-t">${esc(c.t)}</div>
        <div class="cmt-m">${esc([authorOf(c), ago(c.at)].filter(Boolean).join(' · '))}${isAdmin() ? '<button type="button" data-cdel aria-label="Supprimer le commentaire">Supprimer</button>' : ''}</div>
      </div>`).join('') || '<div class="cmt-empty">Aucun commentaire pour l’instant.</div>'}
      ${ctx.onComment ? `<form class="cmt-new">
        <textarea rows="2" maxlength="2000" placeholder="Ajouter un commentaire…" aria-label="Nouveau commentaire"></textarea>
        <button type="submit" class="btn primary">Publier</button>
      </form>` : ''}`;
  }
  function fillComments(keepDraft = true) {
    const it = cur();
    const box = info.querySelector('.v-cmts');
    if (!it || !box) return;
    const ta = box.querySelector('textarea');
    const draft = keepDraft && ta && box.dataset.b === it.b ? ta.value : '';
    const focused = ta && document.activeElement === ta;
    box.dataset.b = it.b;
    box.innerHTML = commentsHtml(it);
    const nt = box.querySelector('textarea');
    if (nt) { nt.value = draft; if (focused) nt.focus(); }
  }
  info.addEventListener('submit', async (e) => {
    e.preventDefault();
    const it = cur();
    const form = e.target.closest('.cmt-new');
    if (!it || !form) return;
    const ta = form.querySelector('textarea');
    const btn = form.querySelector('button');
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    btn.disabled = true;
    try {
      const c = await ctx.onComment(it, text);
      if (c) { ta.value = ''; if (cur() === it) fillComments(false); chrome(); }
    } catch (err) { toast(`Échec : ${err.message}`); } finally { btn.disabled = false; }
  });
  info.addEventListener('keydown', (e) => {
    // Entrée publie (Maj+Entrée = retour à la ligne), comme dans une messagerie
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target.matches('.cmt-new textarea')) {
      e.preventDefault();
      e.target.form.requestSubmit();
    }
  });
  info.addEventListener('click', async (e) => {
    const rb = e.target.closest('[data-react]');
    if (rb) {
      e.preventDefault();
      const it = cur();
      if (!it || rb.disabled) return;
      rb.disabled = true;
      rb.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.3)' }, { transform: 'scale(1)' }], { duration: 260 });
      try { await ctx.onReact(it, rb.dataset.react); if (cur() === it) fillComments(); } catch (err) { toast(`Échec : ${err.message}`); } finally { rb.disabled = false; }
      return;
    }
    const del = e.target.closest('[data-cdel]');
    if (!del) return;
    e.preventDefault();
    const it = cur();
    const id = del.closest('.cmt')?.dataset.id;
    if (!it || !id) return;
    try {
      if (await ctx.onDelComment(it, id) && cur() === it) { fillComments(); chrome(); }
    } catch (err) { toast(`Échec : ${err.message}`); }
  });

  async function fillInfo() {
    const it = cur();
    if (!it) return;
    if (info.dataset.b !== it.b) {
      info.dataset.b = it.b;
      info.innerHTML = '<div class="grab"></div><div class="v-head"></div><div class="v-cmts"></div><div class="v-meta"></div>';
    }
    fillComments();
    const p = placeOf(it);
    const g = it.m && it.m.g;
    const d = it.d;
    const tags = [];
    if (isFav(it.b)) tags.push('♥ Favori');
    if (it.video) tags.push(it.m && it.m.dur ? `Vidéo ${Math.floor(it.m.dur / 60)}:${String(it.m.dur % 60).padStart(2, '0')}` : 'Vidéo');
    if (it.selfie) tags.push('Selfie');
    if (it.pano) tags.push('Panorama');
    if (it.shot) tags.push('Capture d’écran');
    if (it.raw) tags.push('RAW');
    if (it.snap) tags.push('Snapchat');
    if (it.live || it.lv) tags.push('Live');
    if (it.e) tags.push('Retouchée (original intact)');
    const render = (f) => {
      if (cur() !== it) return;
      const meta = (f && f.meta) || {};
      const x = meta.exif || {};
      const cam = (it.m && it.m.cam) || [x.make, x.model].filter(Boolean).join(' ');
      const w = x.width || (it.m && it.m.w);
      const h = x.height || (it.m && it.m.h);
      const exif = [
        x.iso && `ISO ${x.iso}`,
        x.focal && `${Math.round(x.focal)} mm`,
        x.fNumber && `ƒ${Number(x.fNumber).toLocaleString('fr-FR', { maximumFractionDigits: 1 })}`,
        exposure(x.exposure),
      ].filter(Boolean);
      const placeTxt = p ? [p.c, p.r, p.p].filter((v, i, a) => v && a.indexOf(v) === i).join(', ') : '';
      info.querySelector('.v-head').innerHTML = `
        <h3>${esc(d ? cap(F.long.format(d)) : 'Date inconnue')}</h3>
        <div class="when">${esc([d && F.time.format(d), placeTxt].filter(Boolean).join(' · '))}${it.fixed ? ' <br><small>Date ou lieu corrigé à la main</small>' : meta.dateSource && meta.dateSource !== 'exif' ? ` <br><small>Date lue depuis : ${esc(DATE_SOURCES[meta.dateSource] || meta.dateSource)}</small>` : ''}</div>
        ${ctx.onFix && isAdmin() && !it.x ? '<button class="linkbtn v-fix" data-v="fix">Corriger la date ou le lieu</button>' : ''}
`;
      info.querySelector('.v-meta').innerHTML = `
        ${g ? miniMap(g) : ''}
        ${cam || exif.length ? `<div class="box">
          ${cam ? `<div style="font-weight:600">${esc(cam)}</div>` : ''}
          ${x.lens ? `<div style="color:var(--muted);font-size:13.5px">${esc(x.lens)}</div>` : ''}
          ${exif.length ? `<div class="exif">${exif.map((e) => `<span>${esc(e)}</span>`).join('')}</div>` : ''}
        </div>` : ''}
        <div class="box">
          ${row('Fichier', (meta.originalName) || it.n)}
          ${row('Format', it.ext.toUpperCase())}
          ${row('Taille', fmtSize(it.s))}
          ${w && h ? row('Dimensions', `${w} × ${h}${!it.video ? ` · ${((w * h) / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mpx` : ''}`) : ''}
          ${row('Ajouté par', SOURCES[meta.source] || (it.m && it.m.src) || '')}
          ${g ? row('Coordonnées', `${g[0].toFixed(5)}, ${g[1].toFixed(5)}`) : ''}
        </div>
        <div style="color:var(--muted);font-size:13px">Original conservé tel quel, sans aucune compression.</div>
        ${tags.length ? `<div class="tags">${tags.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` : ''}`;
    };
    render(null);
    try { render(await fileInfo(it.b)); } catch { /* infos de base seulement */ }
  }
  function toggleInfo(on = !infoOpen, focusComment = false) {
    infoOpen = on;
    info.classList.toggle('open', on);
    if (on) { setBare(false); fillInfo(); resetZoom(); applyZoom(true); }
    if (on && focusComment) {
      const sec = info.querySelector('.v-cmts');
      if (sec) sec.scrollIntoView({ block: 'start' });
      const ta = info.querySelector('.cmt-new textarea');
      // sur téléphone, attendre la fin de l'animation du panneau avant d'ouvrir le clavier
      if (ta) setTimeout(() => ta.focus({ preventScroll: true }), 300);
    }
    chrome();
  }

  // ---------------------------------------------------------------------------------------
  // Boutons
  // ---------------------------------------------------------------------------------------
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-v], .v-nav');
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    const it = cur();
    if (b.classList.contains('prev')) { stopSlideshow(); go(-1); return; }
    if (b.classList.contains('next')) { stopSlideshow(); go(1); return; }
    switch (b.dataset.v) {
      case 'close': close(); break;
      case 'trim': if (ctx.player) ctx.player.startTrim(); break;
      case 'play': if (slideTimer) { stopSlideshow(); setBare(false); } else startSlideshow(); break;
      case 'info': toggleInfo(); break;
      case 'live': playLive(); break;
      case 'edit': ctx.onEdit(it); break;
      case 'comment': if (infoOpen) toggleInfo(false); else toggleInfo(true, true); break;
      case 'share': ctx.onShare(it); break;
      case 'download': ctx.onDownload(it); break;
      case 'album': ctx.onAlbum(it); break;
      case 'map': ctx.onMap(it); break;
      case 'fix': ctx.onFix(it); break;
      case 'fav': {
        const on = !isFav(it.b);
        b.classList.toggle('on', on);
        b.innerHTML = on ? ICON.favOn : ICON.fav;
        b.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.35)' }, { transform: 'scale(1)' }], { duration: 300 });
        try { await ctx.onFav(it, on); } catch (err) { toast(`Échec : ${err.message}`); }
        chrome();
        break;
      }
      case 'delete': {
        const done = await ctx.onDelete(it);
        if (!done || !open) break;
        cache.delete(it.b);
        const k = list.indexOf(it);
        if (k >= 0) list.splice(k, 1);
        if (!list.length) { close(); break; }
        idx = Math.min(idx, list.length - 1);
        render();
        break;
      }
      default:
    }
  });

  // ---------------------------------------------------------------------------------------
  // Gestes (Pointer Events : doigt, souris, stylet)
  // ---------------------------------------------------------------------------------------
  const pts = new Map();
  let G = null; // geste en cours
  let lastTap = 0;
  let tapTimer = null;

  function curEntry() { return cache.get(cur()?.b); }
  function slideRect() { return slides[1].getBoundingClientRect(); }
  function bounds(e, s) {
    const m = e.media;
    const ox = m.offsetLeft;
    const oy = m.offsetTop;
    const cw = m.offsetWidth * s;
    const ch = m.offsetHeight * s;
    const w = W();
    const h = H();
    const bx = cw <= w ? [(w - cw) / 2 - ox, (w - cw) / 2 - ox] : [w - cw - ox, -ox];
    const by = ch <= h ? [(h - ch) / 2 - oy, (h - ch) / 2 - oy] : [h - ch - oy, -oy];
    // à l'échelle 1, la position neutre est (0,0)
    if (s === 1) return { x: [0, 0], y: [0, 0] };
    return { x: bx, y: by };
  }
  const clamp = (v, [a, b]) => Math.min(b, Math.max(a, v));
  const rubber = (v, [a, b]) => (v < a ? a - (a - v) / 3 : v > b ? b + (v - b) / 3 : v);

  function zoomAt(e, s, cx, cy, anim) {
    // garde le point (cx, cy) (coordonnées dans la diapositive) fixe pendant le zoom
    const m = e.media;
    const ox = m.offsetLeft;
    const oy = m.offsetTop;
    s = Math.min(MAX_ZOOM, Math.max(1, s));
    const px = (cx - ox - Z.x) / Z.s;
    const py = (cy - oy - Z.y) / Z.s;
    let x = cx - ox - px * s;
    let y = cy - oy - py * s;
    const bd = bounds(e, s);
    x = clamp(x, bd.x);
    y = clamp(y, bd.y);
    Z = { s, x, y };
    applyZoom(anim);
  }

  el.addEventListener('pointerdown', (e) => {
    if (!open || e.target.closest('.v-chrome, .v-info, button')) return;
    const ent = curEntry();
    if (ent && ent.kind === 'video') {
      const r = ent.media.getBoundingClientRect();
      if (e.clientY > r.bottom - 70) return; // zone des commandes vidéo
    }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { el.setPointerCapture(e.pointerId); } catch { /* ignoré */ }
    if (pts.size === 1) {
      G = { mode: null, x0: e.clientX, y0: e.clientY, t0: performance.now(), zx: Z.x, zy: Z.y, last: [] };
    } else if (pts.size === 2 && ent && ent.kind === 'image') {
      const [a, b] = [...pts.values()];
      const r = slideRect();
      track.style.transform = '';
      G = {
        mode: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: Z.s, zx: Z.x, zy: Z.y,
        cx0: (a.x + b.x) / 2 - r.left, cy0: (a.y + b.y) / 2 - r.top, r,
      };
    }
  });

  el.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId) || !G) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const ent = curEntry();
    if (G.mode === 'pinch') {
      if (pts.size < 2) return;
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2 - G.r.left;
      const cy = (a.y + b.y) / 2 - G.r.top;
      const s = Math.max(0.6, Math.min(MAX_ZOOM * 1.2, G.s0 * (d / G.d0)));
      const m = ent.media;
      const px = (G.cx0 - m.offsetLeft - G.zx) / G.s0;
      const py = (G.cy0 - m.offsetTop - G.zy) / G.s0;
      Z = { s, x: cx - m.offsetLeft - px * s, y: cy - m.offsetTop - py * s };
      applyZoom(false);
      return;
    }
    const dx = e.clientX - G.x0;
    const dy = e.clientY - G.y0;
    G.last.push({ t: performance.now(), x: e.clientX, y: e.clientY });
    if (G.last.length > 5) G.last.shift();
    if (!G.mode) {
      if (Math.hypot(dx, dy) < 8) return;
      clearTimeout(tapTimer);
      if (Z.s > 1.01) G.mode = 'pan';
      else if (Math.abs(dx) > Math.abs(dy)) G.mode = 'swipe';
      else G.mode = dy > 0 ? 'dismiss' : 'up';
      if (G.mode !== 'pan') stopSlideshow();
    }
    if (G.mode === 'pan') {
      const bd = bounds(ent, Z.s);
      Z.x = rubber(G.zx + dx, bd.x);
      Z.y = rubber(G.zy + dy, bd.y);
      applyZoom(false);
    } else if (G.mode === 'swipe') {
      const edge = (idx === 0 && dx > 0) || (idx === list.length - 1 && dx < 0);
      track.style.transition = 'none';
      track.style.transform = `translateX(${edge ? dx / 3 : dx}px)`;
    } else if (G.mode === 'dismiss') {
      if (infoOpen) { if (dy > 40) { toggleInfo(false); G.mode = 'done'; } return; }
      const k = Math.max(0.55, 1 - dy / (H() * 1.6));
      const m = ent && ent.media;
      if (m) { m.style.transition = 'none'; m.style.transform = `translate(${dx}px, ${dy}px) scale(${k})`; }
      bg.style.opacity = String(Math.max(0, 1 - dy / (H() * 0.6)));
      el.querySelectorAll('.v-chrome').forEach((c) => (c.style.opacity = '0'));
    }
  });

  function endPointer(e) {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (!G) return;
    const ent = curEntry();
    if (G.mode === 'pinch') {
      if (pts.size === 1) {
        // on continue en déplacement avec le doigt restant
        const [p] = [...pts.values()];
        if (Z.s < 1) { resetZoom(); applyZoom(true); }
        else { const bd = bounds(ent, Z.s); Z.x = clamp(Z.x, bd.x); Z.y = clamp(Z.y, bd.y); applyZoom(true); }
        G = { mode: Z.s > 1.01 ? 'pan' : 'done', x0: p.x, y0: p.y, zx: Z.x, zy: Z.y, last: [] };
        return;
      }
      if (pts.size === 0) {
        if (Z.s <= 1.02) resetZoom();
        else if (Z.s > MAX_ZOOM) { const r = G.r; zoomAt(ent, MAX_ZOOM, r.width / 2, r.height / 2, true); G = null; return; }
        else { const bd = bounds(ent, Z.s); Z.x = clamp(Z.x, bd.x); Z.y = clamp(Z.y, bd.y); }
        applyZoom(true);
        G = null;
      }
      return;
    }
    if (pts.size) return;
    const dx = e.clientX - G.x0;
    const dy = e.clientY - G.y0;
    const l = G.last;
    const vel = l.length > 1 ? (l[l.length - 1].x - l[0].x) / Math.max(1, l[l.length - 1].t - l[0].t) : 0;
    const vely = l.length > 1 ? (l[l.length - 1].y - l[0].y) / Math.max(1, l[l.length - 1].t - l[0].t) : 0;
    if (!G.mode && e.type === 'pointerup') tap(e);
    else if (G.mode === 'pan') {
      const bd = bounds(ent, Z.s);
      Z.x = clamp(Z.x + vel * 120, bd.x);
      Z.y = clamp(Z.y + vely * 120, bd.y);
      applyZoom(true);
    } else if (G.mode === 'swipe') {
      const dir = dx < -W() * 0.22 || vel < -0.45 ? 1 : dx > W() * 0.22 || vel > 0.45 ? -1 : 0;
      if (!dir || !go(dir)) snapBack();
    } else if (G.mode === 'dismiss') {
      el.querySelectorAll('.v-chrome').forEach((c) => (c.style.opacity = ''));
      if (!infoOpen && (dy > 110 || vely > 0.6)) close();
      else {
        bg.style.transition = 'opacity .2s';
        bg.style.opacity = '';
        setTimeout(() => (bg.style.transition = ''), 220);
        if (ent) { ent.media.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1)'; ent.media.style.transform = ''; }
      }
    } else if (G.mode === 'up') {
      if (dy < -50 || vely < -0.4) toggleInfo(true);
    }
    G = null;
  }
  el.addEventListener('pointerup', endPointer);
  el.addEventListener('pointercancel', endPointer);

  function tap(e) {
    const now = performance.now();
    const ent = curEntry();
    if (ent && ent.kind === 'video') { toggleChromeSoon(); return; }
    if (now - lastTap < 320 && ent && ent.kind === 'image') {
      clearTimeout(tapTimer);
      lastTap = 0;
      const r = slideRect();
      if (Z.s > 1.05) { resetZoom(); applyZoom(true); } else zoomAt(ent, 2.6, e.clientX - r.left, e.clientY - r.top, true);
      return;
    }
    lastTap = now;
    toggleChromeSoon();
  }
  function toggleChromeSoon() {
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => {
      if (infoOpen) { toggleInfo(false); return; }
      if (slideTimer) { stopSlideshow(); setBare(false); return; }
      setBare(!el.classList.contains('bare'));
    }, 260);
  }

  // Molette : Ctrl/pincement du trackpad = zoom ; sinon déplacement si zoomé.
  el.addEventListener('wheel', (e) => {
    if (!open || e.target.closest('.v-info')) return;
    const ent = curEntry();
    if (!ent || ent.kind !== 'image') return;
    e.preventDefault();
    const r = slideRect();
    if (e.ctrlKey || e.metaKey) {
      zoomAt(ent, Z.s * Math.exp(-e.deltaY / 120), e.clientX - r.left, e.clientY - r.top, false);
    } else if (Z.s > 1.01) {
      const bd = bounds(ent, Z.s);
      Z.x = clamp(Z.x - e.deltaX, bd.x);
      Z.y = clamp(Z.y - e.deltaY, bd.y);
      applyZoom(false);
    } else if (Math.abs(e.deltaX) > 30 && Math.abs(e.deltaX) > Math.abs(e.deltaY) && !animating) {
      go(e.deltaX > 0 ? 1 : -1);
    }
  }, { passive: false });

  // Safari (iOS / macOS) envoie des événements « gesture » pour le pincement : on les neutralise.
  ['gesturestart', 'gesturechange'].forEach((t) => el.addEventListener(t, (e) => e.preventDefault()));

  document.addEventListener('keydown', (e) => {
    if (!open || e.target.closest('input, textarea, dialog')) return;
    if (document.querySelector('dialog[open]')) return;
    const k = e.key;
    if (k === 'ArrowRight') { stopSlideshow(); go(1); }
    else if (k === 'ArrowLeft') { stopSlideshow(); go(-1); }
    else if (k === 'Escape') { if (infoOpen) toggleInfo(false); else if (Z.s > 1) { resetZoom(); applyZoom(true); } else close(); }
    else if (k === 'i') toggleInfo();
    else if (k === 'c' && ctx.onComment) toggleInfo(true, true);
    else if (k === ' ') { if (cur()?.video) return; if (slideTimer) { stopSlideshow(); setBare(false); } else startSlideshow(); }
    else if (k === 'f' && isAdmin()) $('[data-v="fav"]').click();
    else if (k === '+' || k === '=') { const ent = curEntry(); if (ent && ent.kind === 'image') zoomAt(ent, Z.s * 1.5, W() / 2, H() / 2, true); }
    else if (k === '-') { const ent = curEntry(); if (ent && ent.kind === 'image') zoomAt(ent, Z.s / 1.5, W() / 2, H() / 2, true); }
    else return;
    e.preventDefault();
  });

  window.addEventListener('resize', () => {
    if (!open) return;
    for (const e of cache.values()) fitBox(e);
    resetZoom();
    applyZoom(false);
  });

  // ---------------------------------------------------------------------------------------
  // API
  // ---------------------------------------------------------------------------------------
  function openV(l, i = 0, opts = {}) {
    list = l.slice();
    idx = Math.max(0, Math.min(i, list.length - 1));
    if (!list.length) return;
    open = true;
    el.hidden = false;
    document.documentElement.style.overflow = 'hidden';
    setBare(false);
    infoOpen = false;
    info.classList.remove('open');
    bg.style.opacity = '';
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
    render();
    const e = curEntry();
    if (e) e.media.animate([{ transform: 'scale(.92)' }, { transform: 'scale(1)' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
    if (opts.slideshow) startSlideshow();
    else if (opts.comments && ctx.onComment) setTimeout(() => { if (open) toggleInfo(true, true); }, 250);
  }

  function close(fromPop = false) {
    if (!open) return;
    open = false;
    stopSlideshow();
    clearTimeout(tapTimer);
    for (const e of cache.values()) if (e.kind === 'video') e.media.pause();
    if (ctx.player) ctx.player.attach(null);
    const a = el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease-in' });
    a.onfinish = () => {
      if (open) return;
      el.hidden = true;
      bg.style.opacity = '';
      slides.forEach((s) => (s.textContent = ''));
      for (const e of cache.values()) if (e.kind === 'video') { e.media.removeAttribute('src'); e.media.load(); }
      cache.clear();
    };
    document.documentElement.style.overflow = '';
    if (!fromPop && api.onClosed) api.onClosed();
  }

  function refresh() {
    if (!open) return;
    chrome();
    if (infoOpen) fillInfo();
  }

  return api;
}
