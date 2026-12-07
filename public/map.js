// Carte des photos (Leaflet + regroupement), vignettes en guise d'épingles.
let loading = null;
function loadCss(href) {
  if (document.querySelector(`link[href="${href}"]`)) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = href;
  document.head.appendChild(l);
}
function loadJs(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Impossible de charger ${src}`));
    document.head.appendChild(s);
  });
}
export function loadLeaflet() {
  if (!loading) {
    loadCss('/vendor/leaflet/leaflet.css');
    loadCss('/vendor/leaflet/MarkerCluster.css');
    loading = (window.L ? Promise.resolve() : loadJs('/vendor/leaflet/leaflet.js'))
      .then(() => (window.L.markerClusterGroup ? null : loadJs('/vendor/leaflet/leaflet.markercluster.js')));
    loading.catch(() => (loading = null));
  }
  return loading;
}

const byDateDesc = (a, b) => (a.b < b.b ? 1 : -1);

export async function openMap(el, { items, thumbUrl, openViewer, center }) {
  const wrap = document.createElement('div');
  wrap.className = 'mapwrap';
  wrap.innerHTML = '<div id="map"></div>';
  el.appendChild(wrap);
  if (!items.length) {
    wrap.innerHTML = '<div class="empty" style="padding-top:20vh"><h2>Aucun lieu</h2><p>Les photos prises avec la localisation activée apparaîtront ici.</p></div>';
    return;
  }
  try { await loadLeaflet(); } catch (e) {
    wrap.innerHTML = `<div class="empty"><h2>Carte indisponible</h2><p>${e.message}</p></div>`;
    return;
  }
  if (!wrap.isConnected) return;
  const L = window.L;
  const map = L.map(wrap.querySelector('#map'), { zoomControl: false, worldCopyJump: true, attributionControl: true });
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
  }).addTo(map);

  const pinHtml = (it, n) => {
    const t = thumbUrl(it);
    return `<div class="pin">${t ? `<img src="${t}" alt="" loading="lazy">` : ''}${n > 1 ? `<b>${n > 999 ? '999+' : n}</b>` : ''}</div>`;
  };
  const icon = (it, n) => L.divIcon({ html: pinHtml(it, n), className: '', iconSize: [52, 52], iconAnchor: [26, 26] });

  const group = L.markerClusterGroup({
    showCoverageOnHover: false,
    spiderfyOnMaxZoom: false,
    zoomToBoundsOnClick: false,
    maxClusterRadius: 70,
    chunkedLoading: true,
    iconCreateFunction: (cluster) => {
      const its = cluster.getAllChildMarkers().map((m) => m.options.item).sort(byDateDesc);
      return icon(its.find((it) => thumbUrl(it)) || its[0], its.length);
    },
  });
  for (const it of items) {
    const m = L.marker(it.m.g, { icon: icon(it, 1), item: it });
    m.on('click', () => {
      // toutes les photos prises exactement au même endroit
      const same = items.filter((x) => x.m.g[0] === it.m.g[0] && x.m.g[1] === it.m.g[1]).sort(byDateDesc);
      openViewer(same, Math.max(0, same.indexOf(it)));
    });
    group.addLayer(m);
  }
  group.on('clusterclick', (e) => {
    const c = e.layer;
    const b = c.getBounds();
    const tiny = map.distance(b.getSouthWest(), b.getNorthEast()) < 60;
    if (tiny || map.getZoom() >= map.getMaxZoom() - 1) {
      const its = c.getAllChildMarkers().map((m) => m.options.item).sort(byDateDesc);
      openViewer(its, 0);
    } else {
      map.fitBounds(b, { padding: [60, 60] });
    }
  });
  map.addLayer(group);

  if (center) map.setView(center, 14);
  else {
    const bounds = group.getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 });
    else map.setView([46.6, 2.4], 5);
  }
  // le conteneur peut avoir changé de taille pendant le chargement
  setTimeout(() => map.invalidateSize(), 50);
  const ro = new ResizeObserver(() => map.invalidateSize());
  ro.observe(wrap);
  const mo = new MutationObserver(() => {
    if (!wrap.isConnected) { ro.disconnect(); mo.disconnect(); map.remove(); }
  });
  mo.observe(el, { childList: true });
}
