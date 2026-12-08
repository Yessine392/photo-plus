// Corriger la date ou le lieu d'une ou plusieurs photos (photos WhatsApp sans date, scans, mauvais fuseau horaire…).
// Rien n'est réécrit dans les originaux : les corrections sont enregistrées dans state/library.json (« fix »)
// et peuvent être annulées à tout moment (« Revenir à l'original »).
import { loadLeaflet } from './map.js';

const pad = (n) => String(n).padStart(2, '0');
export const localIso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/**
 * Ouvre le formulaire. Renvoie { date: { mode, value, days, hours }, place: { mode, g } } ou null.
 * `items` : éléments enrichis (it.d, it.m.g, it.fixed).
 */
export function askFix({ dialog, esc, items }) {
  const first = items.find((it) => it.d) || items[0];
  const g0 = items.find((it) => it.m && it.m.g)?.m.g || null;
  const anyFixed = items.some((it) => it.fixed);
  const n = items.length;
  return new Promise((resolve) => {
    const d = dialog(`<h2>Date et lieu</h2>
      <p class="muted">${n > 1 ? `${n} éléments sélectionnés.` : esc(first && first.n || '')} Les fichiers d’origine ne sont pas modifiés : tu peux revenir en arrière quand tu veux.</p>
      <label class="tr-field"><span>Date</span>
        <select id="fxDateMode">
          <option value="keep">Ne pas changer</option>
          <option value="set">${n > 1 ? 'Mettre la même date à tous' : 'Choisir la date'}</option>
          <option value="shift">Décaler (fuseau horaire, appareil mal réglé)</option>
          ${anyFixed ? '<option value="reset">Revenir à la date d’origine</option>' : ''}
        </select></label>
      <div id="fxSet" hidden><input type="datetime-local" id="fxDate" step="1" value="${first && first.d ? localIso(first.d) : ''}"></div>
      <div id="fxShift" class="fx-shift" hidden>
        <label><input type="number" id="fxDays" value="0" step="1"> jours</label>
        <label><input type="number" id="fxHours" value="0" step="1"> heures</label>
        <label><input type="number" id="fxYears" value="0" step="1"> ans</label>
      </div>
      <label class="tr-field"><span>Lieu</span>
        <select id="fxPlaceMode">
          <option value="keep">Ne pas changer</option>
          <option value="map">Choisir sur la carte</option>
          <option value="remove">Enlever le lieu</option>
          ${anyFixed ? '<option value="reset">Revenir au lieu d’origine</option>' : ''}
        </select></label>
      <div id="fxMapBox" hidden><p class="muted" style="font-size:14px;margin:4px 0">Touche la carte pour placer l’épingle.</p><div id="fxMap" class="fx-map"></div></div>
      <div class="row"><button class="btn" value="no">Annuler</button><button class="btn primary" value="yes">Enregistrer</button></div>`, (v) => {
      if (v !== 'yes') return resolve(null);
      resolve({
        date: { mode: $('#fxDateMode').value, value: $('#fxDate').value, days: +$('#fxDays').value || 0, hours: +$('#fxHours').value || 0, years: +$('#fxYears').value || 0 },
        place: { mode: $('#fxPlaceMode').value, g: picked },
      });
    });
    const $ = (s) => d.querySelector(s);
    let picked = g0;
    let map = null;
    $('#fxDateMode').onchange = () => { $('#fxSet').hidden = $('#fxDateMode').value !== 'set'; $('#fxShift').hidden = $('#fxDateMode').value !== 'shift'; };
    $('#fxPlaceMode').onchange = async () => {
      const on = $('#fxPlaceMode').value === 'map';
      $('#fxMapBox').hidden = !on;
      if (!on || map) return;
      await loadLeaflet();
      const L = window.L;
      map = L.map($('#fxMap'), { attributionControl: true }).setView(g0 || [46.6, 2.4], g0 ? 13 : 5);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
      let marker = g0 ? L.marker(g0).addTo(map) : null;
      map.on('click', (e) => {
        picked = [+e.latlng.lat.toFixed(5), +e.latlng.lng.toFixed(5)];
        if (marker) marker.setLatLng(e.latlng); else marker = L.marker(e.latlng).addTo(map);
      });
      setTimeout(() => map.invalidateSize(), 50);
    };
  });
}

/** Applique le choix à la carte des corrections `fix` (objet modifié sur place). */
export function applyFix(fix, items, choice, baseDate) {
  for (const it of items) {
    const cur = { ...(fix[it.b] || {}) };
    const orig = baseDate(it.b);
    const { date, place } = choice;
    if (date.mode === 'set' && date.value) cur.d = date.value.length === 16 ? `${date.value}:00` : date.value;
    if (date.mode === 'shift' && it.d && (date.days || date.hours || date.years)) {
      const nd = new Date(it.d);
      nd.setFullYear(nd.getFullYear() + date.years);
      nd.setTime(nd.getTime() + (date.days * 24 + date.hours) * 3600000);
      cur.d = localIso(nd);
    }
    if (date.mode === 'reset') delete cur.d;
    if (cur.d && orig && localIso(orig) === cur.d) delete cur.d;
    if (place.mode === 'map' && place.g) cur.g = place.g;
    if (place.mode === 'remove') cur.g = null;
    if (place.mode === 'reset') delete cur.g;
    if (Object.keys(cur).length) fix[it.b] = cur; else delete fix[it.b];
  }
}
