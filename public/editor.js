// Retouche simple : pivoter, recadrer, luminosité / contraste / saturation.
// L'original n'est JAMAIS modifié : on recalcule seulement l'aperçu (2048 px) et la vignette
// à partir de la copie mise de côté par le serveur (routes/edit.js). « Revenir à l'original » annule tout.
const RATIOS = [['Libre', 0], ['Carré', 1], ['4:3', 4 / 3], ['3:4', 3 / 4], ['16:9', 16 / 9]];

/** Applique luminosité (multiplication), contraste (autour de 0,5) et saturation, comme les filtres CSS. */
function adjustPixels(ctx, w, h, { br, ct, sa }) {
  if (br === 1 && ct === 1 && sa === 1) return;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  // matrice de saturation (identique au filtre CSS saturate())
  const m = [
    0.213 + 0.787 * sa, 0.715 - 0.715 * sa, 0.072 - 0.072 * sa,
    0.213 - 0.213 * sa, 0.715 + 0.285 * sa, 0.072 - 0.072 * sa,
    0.213 - 0.213 * sa, 0.715 - 0.715 * sa, 0.072 + 0.928 * sa,
  ];
  const lut = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) lut[i] = ((i / 255) * br - 0.5) * ct * 255 + 127.5;
  for (let i = 0; i < d.length; i += 4) {
    const r = lut[d[i]]; const g = lut[d[i + 1]]; const b = lut[d[i + 2]];
    d[i] = m[0] * r + m[1] * g + m[2] * b;
    d[i + 1] = m[3] * r + m[4] * g + m[5] * b;
    d[i + 2] = m[6] * r + m[7] * g + m[8] * b;
  }
  ctx.putImageData(img, 0, 0);
}

/** Dessine la source pivotée dans un canevas de largeur maximale `max`. */
function rotated(src, rot, max = Infinity) {
  const sw = src.naturalWidth || src.width;
  const sh = src.naturalHeight || src.height;
  const side = rot % 180 === 0;
  const W = side ? sw : sh;
  const H = side ? sh : sw;
  const k = Math.min(1, max / Math.max(W, H));
  const c = document.createElement('canvas');
  c.width = Math.round(W * k);
  c.height = Math.round(H * k);
  const x = c.getContext('2d');
  x.translate(c.width / 2, c.height / 2);
  x.rotate((rot * Math.PI) / 180);
  x.drawImage(src, (-sw * k) / 2, (-sh * k) / 2, sw * k, sh * k);
  return c;
}

/** Rendu final : pivoter, recadrer, régler, réduire à `max` px. */
function render(src, e, max) {
  const r = rotated(src, e.rot);
  const [cx, cy, cw, ch] = e.crop || [0, 0, 1, 1];
  const sx = cx * r.width; const sy = cy * r.height; const sw = cw * r.width; const sh = ch * r.height;
  const k = Math.min(1, max / Math.max(sw, sh));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * k));
  c.height = Math.max(1, Math.round(sh * k));
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  x.drawImage(r, sx, sy, sw, sh, 0, 0, c.width, c.height);
  adjustPixels(x, c.width, c.height, e);
  return c;
}
const toBlob = (c, q) => new Promise((ok, ko) => c.toBlob((b) => (b ? ok(b) : ko(new Error('Image impossible à créer'))), 'image/jpeg', q));

async function put(url, blob) {
  const r = await fetch(url, { method: 'PUT', body: blob, headers: { 'Content-Type': 'image/jpeg' } });
  if (!r.ok) throw new Error(`Envoi refusé (${r.status})`);
}

export async function openEditor({ it, api, toast, ask, onSaved }) {
  let start;
  try { start = await api('/api/edit', { method: 'POST', body: { b: it.b, action: 'start' } }); } catch (e) { toast(`Retouche impossible : ${e.message}`); return; }
  let src;
  try {
    const r = await fetch(start.src);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const url = URL.createObjectURL(await r.blob());
    src = await new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ko(new Error('Aperçu illisible')); i.src = url; });
  } catch (e) { toast(`Retouche impossible : ${e.message}`); return; }

  const was = start.edits;
  const E = { rot: 0, br: 1, ct: 1, sa: 1, crop: null, ...(was || {}) };
  let ratio = 0;
  const el = document.createElement('div');
  el.className = 'editor';
  el.innerHTML = `
    <div class="ed-top">
      <button class="btn" data-e="cancel">Annuler</button>
      <b>Retoucher</b>
      <button class="btn primary" data-e="save">Enregistrer</button>
    </div>
    <div class="ed-stage"><div class="ed-wrap"><canvas class="ed-canvas"></canvas><div class="ed-crop"><i data-h="nw"></i><i data-h="ne"></i><i data-h="sw"></i><i data-h="se"></i></div></div></div>
    <div class="ed-tools">
      <div class="ed-row">
        <button class="chip" data-e="rot">↻ Pivoter</button>
        ${RATIOS.map(([n, v], i) => `<button class="chip${i === 0 ? ' on' : ''}" data-ratio="${v}">${n}</button>`).join('')}
        <button class="chip" data-e="nocrop">Sans recadrage</button>
      </div>
      <label class="ed-sl"><span>☀︎ Luminosité</span><input type="range" min="0.5" max="1.5" step="0.01" data-k="br"></label>
      <label class="ed-sl"><span>◐ Contraste</span><input type="range" min="0.5" max="1.5" step="0.01" data-k="ct"></label>
      <label class="ed-sl"><span>◉ Saturation</span><input type="range" min="0" max="2" step="0.01" data-k="sa"></label>
      <div class="ed-row ed-foot">
        <button class="chip" data-e="reset">Réinitialiser</button>
        ${was ? '<button class="chip danger" data-e="revert">Revenir à l’original</button>' : ''}
        <span class="muted">L’original reste intact.</span>
      </div>
    </div>`;
  document.body.appendChild(el);
  document.documentElement.classList.add('editing');
  const $ = (s) => el.querySelector(s);
  const canvas = $('.ed-canvas');
  const box = $('.ed-crop');
  let view = null; // canevas pivoté basse définition pour l'affichage
  let crop = E.crop ? [...E.crop] : [0, 0, 1, 1];

  function draw() {
    view = rotated(src, E.rot, 1400);
    canvas.width = view.width;
    canvas.height = view.height;
    canvas.getContext('2d').drawImage(view, 0, 0);
    layout();
  }
  function layout() {
    const st = $('.ed-stage').getBoundingClientRect();
    const k = Math.min((st.width - 32) / view.width, (st.height - 32) / view.height);
    const w = view.width * k; const h = view.height * k;
    const wrap = $('.ed-wrap');
    wrap.style.width = `${w}px`;
    wrap.style.height = `${h}px`;
    canvas.style.filter = `brightness(${E.br}) contrast(${E.ct}) saturate(${E.sa})`;
    const [x, y, cw, ch] = crop;
    Object.assign(box.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${cw * 100}%`, height: `${ch * 100}%` });
  }
  function sliders() { el.querySelectorAll('[data-k]').forEach((i) => { i.value = E[i.dataset.k]; }); }
  function applyRatio() {
    if (!ratio) return;
    const ar = view.width / view.height;
    let [x, y, w, h] = crop;
    const cx = x + w / 2; const cy = y + h / 2;
    // ratio exprimé en proportions du canevas : (w * W) / (h * H) = ratio
    h = Math.min(1, w * ar / ratio);
    w = h * ratio / ar;
    if (w > 1) { w = 1; h = w * ar / ratio; }
    x = Math.min(1 - w, Math.max(0, cx - w / 2));
    y = Math.min(1 - h, Math.max(0, cy - h / 2));
    crop = [x, y, w, h];
  }
  draw();
  sliders();
  const onResize = () => layout();
  window.addEventListener('resize', onResize);

  // Glisser le cadre ou ses coins
  let drag = null;
  box.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    box.setPointerCapture(e.pointerId);
    const r = $('.ed-wrap').getBoundingClientRect();
    drag = { h: e.target.dataset.h || 'move', x0: e.clientX, y0: e.clientY, c0: [...crop], W: r.width, H: r.height };
  });
  box.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = (e.clientX - drag.x0) / drag.W;
    const dy = (e.clientY - drag.y0) / drag.H;
    let [x, y, w, h] = drag.c0;
    const MIN = 0.05;
    if (drag.h === 'move') {
      x = Math.min(1 - w, Math.max(0, x + dx));
      y = Math.min(1 - h, Math.max(0, y + dy));
    } else {
      let x2 = x + w; let y2 = y + h;
      if (drag.h.includes('w')) x = Math.min(x2 - MIN, Math.max(0, x + dx));
      if (drag.h.includes('e')) x2 = Math.max(x + MIN, Math.min(1, x2 + dx));
      if (drag.h.includes('n')) y = Math.min(y2 - MIN, Math.max(0, y + dy));
      if (drag.h.includes('s')) y2 = Math.max(y + MIN, Math.min(1, y2 + dy));
      w = x2 - x; h = y2 - y;
      if (ratio) {
        const ar = drag.W / drag.H;
        const hh = (w * ar) / ratio;
        if (drag.h.includes('n')) y = Math.max(0, y2 - hh);
        h = Math.min(hh, 1 - y);
        w = (h * ratio) / ar;
        if (drag.h.includes('w')) x = x2 - w;
      }
    }
    crop = [x, y, w, h];
    layout();
  });
  const endDrag = () => { drag = null; };
  box.addEventListener('pointerup', endDrag);
  box.addEventListener('pointercancel', endDrag);

  el.addEventListener('input', (e) => {
    const k = e.target.dataset.k;
    if (!k) return;
    E[k] = Number(e.target.value);
    layout();
  });

  function close() {
    window.removeEventListener('resize', onResize);
    document.documentElement.classList.remove('editing');
    el.remove();
    URL.revokeObjectURL(src.src);
  }

  el.addEventListener('click', async (e) => {
    const rb = e.target.closest('[data-ratio]');
    if (rb) {
      ratio = Number(rb.dataset.ratio);
      el.querySelectorAll('[data-ratio]').forEach((b) => b.classList.toggle('on', b === rb));
      if (!ratio) return;
      if (crop[2] > 0.999 && crop[3] > 0.999) crop = [0.05, 0.05, 0.9, 0.9];
      applyRatio();
      layout();
      return;
    }
    const a = e.target.closest('[data-e]')?.dataset.e;
    if (!a) return;
    if (a === 'cancel') close();
    if (a === 'rot') {
      E.rot = (E.rot + 90) % 360;
      // le cadre tourne avec l'image
      const [x, y, w, h] = crop;
      crop = [1 - y - h, x, h, w];
      draw();
      applyRatio();
      layout();
    }
    if (a === 'nocrop') { crop = [0, 0, 1, 1]; ratio = 0; el.querySelectorAll('[data-ratio]').forEach((b, i) => b.classList.toggle('on', i === 0)); layout(); }
    if (a === 'reset') { Object.assign(E, { rot: 0, br: 1, ct: 1, sa: 1 }); crop = [0, 0, 1, 1]; ratio = 0; sliders(); draw(); }
    if (a === 'revert') {
      if (ask && !(await ask('Revenir à l’original ?', 'Toutes les retouches de cette photo seront annulées.', 'Revenir', false))) return;
      try {
        await api('/api/edit', { method: 'POST', body: { b: it.b, action: 'revert' } });
        close();
        onSaved(null, null);
        toast('Photo remise comme à l’origine');
      } catch (err) { toast(`Échec : ${err.message}`); }
    }
    if (a === 'save') {
      const btn = e.target.closest('button');
      btn.disabled = true;
      btn.textContent = 'Enregistrement…';
      try {
        E.crop = crop[2] > 0.999 && crop[3] > 0.999 ? null : crop;
        const preview = render(src, E, 2048);
        const pBlob = await toBlob(preview, 0.86);
        const tc = document.createElement('canvas');
        const k = Math.min(1, 480 / Math.max(preview.width, preview.height));
        tc.width = Math.round(preview.width * k); tc.height = Math.round(preview.height * k);
        const tx = tc.getContext('2d');
        tx.imageSmoothingQuality = 'high';
        tx.drawImage(preview, 0, 0, tc.width, tc.height);
        const tBlob = await toBlob(tc, 0.8);
        await Promise.all([put(start.p, pBlob), put(start.t, tBlob)]);
        const r = await api('/api/edit', { method: 'POST', body: { b: it.b, action: 'save', edits: E } });
        close();
        onSaved(r.edits, URL.createObjectURL(tBlob));
        toast('Retouche enregistrée · l’original reste intact');
      } catch (err) {
        toast(`Échec : ${err.message}`);
        btn.disabled = false;
        btn.textContent = 'Enregistrer';
      }
    }
  });
}
