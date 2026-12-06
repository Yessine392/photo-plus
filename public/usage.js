// Tableau « Espace utilisé et coût » : répartition, ajouts des 12 derniers mois, années de prise de vue,
// et estimation du coût mensuel (stockage Cloudflare R2 + copie de secours Backblaze B2).
const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

export async function openUsage({ api, dialog, toast, fmtSize, esc, account }) {
  const d = dialog('<h2>Espace utilisé</h2><p class="muted">Calcul en cours…</p><div class="row"><button class="btn" value="ok">Fermer</button></div>');
  let u;
  try { u = await api('/api/usage'); } catch (e) { toast(`Échec : ${e.message}`); d.close(); return; }
  if (!d.open) return;
  const c = u.cat;
  const other = c.other + c.trash;
  const parts = [
    { k: 'photos', label: `Photos (${c.nPhotos.toLocaleString('fr-FR')})`, v: c.photos },
    { k: 'videos', label: `Vidéos (${c.nVideos.toLocaleString('fr-FR')})`, v: c.videos },
    { k: 'derived', label: 'Aperçus et vignettes', v: c.derived },
    { k: 'other', label: c.trash ? `Corbeille et divers (${fmtSize(c.trash)} en corbeille)` : 'Divers', v: other },
  ];
  if (c.subscribers) parts.push({ k: 'subs', label: `Amis et abonnés (${c.nSubscribers})`, v: c.subscribers });
  const total = u.total || 1;
  const eur = (n) => n.toLocaleString('fr-FR', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const maxM = Math.max(1, ...u.months.map((m) => m.bytes));
  const years = Object.entries(u.byYear).sort((a, b) => (a[0] < b[0] ? 1 : -1));
  const maxY = Math.max(1, ...years.map((y) => y[1]));

  let cost = '';
  if (u.cost) {
    const k = u.cost;
    const p = k.prices;
    const gb = u.total / 1e9;
    const yearGb = gb + (12 * k.avgMonthlyAdd) / 1e9;
    const inYear = (Math.max(0, yearGb - p.r2Free) * p.r2PerGB + Math.max(0, yearGb - p.b2Free) * p.b2PerGB) * p.usdToEur;
    cost = `<div class="us-cost">
      <div><span class="muted">Coût estimé ce mois-ci</span><b>${k.totalEur < 0.005 ? 'Gratuit' : `≈ ${eur(k.totalEur)}`}</b>
      <small>Stockage ${eur(k.r2 * p.usdToEur)} · copie de secours ${eur(k.b2 * p.usdToEur)}</small></div>
      <div><span class="muted">Dans un an, au rythme actuel</span><b>${inYear < 0.005 ? 'Gratuit' : `≈ ${eur(inYear)} / mois`}</b>
      <small>≈ ${fmtSize(yearGb * 1e9)} stockés</small></div>
    </div>
    <p class="muted us-note">Les 10 premiers Go sont gratuits chez Cloudflare et chez Backblaze. Au-delà : 0,015 $ par Go et par mois (Cloudflare) et 6,95 $ par To et par mois (Backblaze), regarder et télécharger les photos est gratuit. Tarifs vérifiés le 6 décembre 2026, dollar compté à ${p.usdToEur.toLocaleString('fr-FR')} €.</p>`;
  } else if (account) {
    cost = `<div class="us-cost"><div><span class="muted">Ton abonnement</span><b>${fmtSize(account.used)} sur ${fmtSize(account.quota)}</b><small>${Math.round((100 * account.used) / account.quota)} % utilisés</small></div></div>`;
  }

  d.querySelector('#dlgBody').innerHTML = `
    <h2>Espace utilisé</h2>
    <div class="us-hero"><b>${esc(fmtSize(u.total))}</b><span class="muted">${u.objects.toLocaleString('fr-FR')} fichiers en tout</span></div>
    <div class="us-stack" role="img" aria-label="Répartition de l’espace">${parts.filter((x) => x.v > 0).map((x) => `<span class="us-${x.k}" style="flex:${x.v / total}" title="${esc(x.label)} : ${esc(fmtSize(x.v))}"></span>`).join('')}</div>
    <ul class="us-legend">${parts.map((x) => `<li><i class="us-${x.k}"></i><span>${esc(x.label)}</span><b>${esc(fmtSize(x.v))}</b></li>`).join('')}</ul>
    ${cost}
    <h3 class="us-h">Ajouts des 12 derniers mois</h3>
    <div class="us-bars" role="img" aria-label="Taille des fichiers ajoutés chaque mois">${u.months.map((m) => {
      const [y, mo] = m.month.split('-');
      const lbl = `${MONTHS[+mo - 1]} ${y}`;
      return `<div class="us-bar" tabindex="0" title="${esc(lbl)} : ${esc(fmtSize(m.bytes))}"><span style="height:${m.bytes ? Math.max(2, (100 * m.bytes) / maxM) : 0}%"></span><small>${MONTHS[+mo - 1].replace('.', '')}</small></div>`;
    }).join('')}</div>
    <p class="muted us-note">Touche ou survole une barre pour voir la taille exacte.</p>
    <details class="us-years"><summary>Par année de prise de vue</summary>
      <table><tbody>${years.map(([y, v]) => `<tr><th>${esc(y)}</th><td><span class="us-yb" style="width:${(100 * v) / maxY}%"></span></td><td>${esc(fmtSize(v))}</td></tr>`).join('')}</tbody></table>
    </details>
    <div class="row"><button class="btn primary" value="ok">Fermer</button></div>`;
  // sur écran tactile, le « title » ne s'affiche pas : on montre la valeur de la barre touchée
  const note = d.querySelectorAll('.us-note')[u.cost ? 1 : 0] || d.querySelector('.us-note');
  d.querySelector('.us-bars').addEventListener('click', (e) => {
    const b = e.target.closest('.us-bar');
    if (!b) return;
    d.querySelectorAll('.us-bar.on').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    if (note) note.textContent = b.title;
  });
}
