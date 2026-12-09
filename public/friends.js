// « Espaces de mes amis » (propriétaire du site) : création d'un espace pour un ami (lien secret à lui envoyer),
// nouveau lien, pause. Les amis rangent leurs photos dans LEUR stockage gratuit Backblaze : 0 octet chez toi.
const PLAN_FR = { free: 'Gratuit', month: '1,99 €/mois', year: '19,99 €/an' };

// Tailles en unités décimales, comme Cloudflare compte ses 10 Go gratuits.
const fmtSize = (n) => (n >= 1e9 ? `${(n / 1e9).toLocaleString('fr-FR', { maximumFractionDigits: n < 1e10 ? 2 : 1 })} Go`
  : n >= 1e6 ? `${Math.round(n / 1e6).toLocaleString('fr-FR')} Mo` : n >= 1e3 ? `${Math.round(n / 1e3)} Ko` : `${n} o`);

export async function openFriends({ api, dialog, toast, esc, copyText }) {
  const d = dialog('<h2>Espaces de mes amis</h2><p class="muted">Calcul en cours…</p><div class="row"><button class="btn" value="ok">Fermer</button></div>');
  let u;
  try { u = await api('/api/friends'); } catch (e) { toast(`Échec : ${e.message}`); d.close(); return; }
  if (!d.open) return;
  const pct = Math.min(100, (100 * u.total) / u.free);
  const friends = u.people.filter((p) => p.free);
  const paid = u.people.filter((p) => !p.free);
  const warn = u.total >= u.free
    ? '<p class="fr-warn">Tu as dépassé les 10 Go gratuits de Cloudflare : chaque Go en plus coûte environ 0,013 € par mois.</p>'
    : pct >= 80 ? `<p class="fr-warn">Attention : il reste ${esc(fmtSize(u.free - u.total))} avant la limite gratuite.</p>` : '';
  const row = (p) => `<li data-uid="${esc(p.uid)}">
      <div class="fr-who"><b>${esc(p.name || p.email || 'Abonné')}</b>
        <span class="muted">${esc(PLAN_FR[p.plan] || p.plan || '')}${p.self ? ' · inscrit seul' : ''}${p.status === 'paused' ? ' · en pause' : ''}${!p.free && !['active', 'trialing'].includes(p.status) ? ` · ${esc(p.status)}` : ''}</span></div>
      ${p.free ? '' : `<div class="usage"><div style="width:${Math.min(100, (100 * p.used) / (p.quota || 1)).toFixed(1)}%;${p.used >= p.quota ? 'background:var(--danger)' : ''}"></div></div>`}
      <div class="fr-line"><span class="muted">${p.free ? (p.own ? `✓ Backblaze branché${p.b2used != null ? ` · ${esc(fmtSize(p.b2used))} sur 10 Go${p.b2used >= 9e9 ? ' ⚠️' : ''}` : ''}` : 'Pas encore branché son stockage') : `${esc(fmtSize(p.used))} sur ${esc(fmtSize(p.quota))}`}${p.purgeOn ? ` · effacé le ${esc(new Date(p.purgeOn).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' }))}` : ''}</span>
        <span class="fr-btns">
          <button class="btn sm" type="button" data-act="link">Nouveau lien</button>
          ${p.free ? `<button class="btn sm" type="button" data-act="${p.status === 'paused' ? 'resume' : 'pause'}">${p.status === 'paused' ? 'Réactiver' : 'Pause'}</button>` : ''}
        </span></div>
    </li>`;

  d.querySelector('#dlgBody').innerHTML = `
    <h2>Espaces de mes amis</h2>
    <p class="muted fr-intro">Crée un espace pour un ami : il a son propre lien secret et ne voit que ses photos. Ses photos vont dans <b>son</b> stockage gratuit Backblaze (10 Go, il le branche en 5 minutes depuis son espace) : ça ne prend rien sur tes 10 Go. Il peut aussi passer à 100 Go pour 1,99 € par mois${u.payments ? '' : ' (le paiement s’ouvrira quand Stripe sera branché)'}.</p>
    <div class="fr-pool">
      <div class="fr-pool-top"><b>${esc(fmtSize(u.total))}</b><span class="muted">sur tes 10 Go gratuits</span></div>
      <div class="usage"><div style="width:${pct.toFixed(1)}%;${pct >= 80 ? 'background:var(--danger)' : ''}"></div></div>
      <small class="muted">Toi : ${esc(fmtSize(u.owner))}${paid.length ? ` · abonnés payants : ${esc(fmtSize(paid.reduce((s, p) => s + p.used, 0)))}` : ''}. Les amis ne comptent pas : leurs photos sont chez eux.</small>
    </div>
    ${warn}
    <div id="frNew" class="fr-new">
      <input type="text" id="frName" maxlength="40" placeholder="Prénom de l’ami" autocomplete="off" enterkeyhint="done">
      <button class="btn primary" type="button" id="frCreate">Créer</button>
    </div>
    ${friends.length ? `<h3 class="us-h">Amis et inscrits (${friends.length})</h3><ul class="fr-list">${friends.map(row).join('')}</ul>` : '<p class="muted">Aucun ami pour l’instant.</p>'}
    ${paid.length ? `<h3 class="us-h">Abonnés payants (${paid.length})</h3><ul class="fr-list">${paid.map(row).join('')}</ul>` : ''}
    <div class="row"><button class="btn" value="ok">Fermer</button></div>`;

  const reopen = () => openFriends({ api, dialog, toast, esc, copyText });
  const showLink = (title, name, link) => {
    const text = `Salut ${name} ! Voici ton espace photos Photo + : tes photos et vidéos en qualité originale, rien que pour toi. Ouvre ce lien (et garde-le, c’est ta clé), puis touche « Mon espace » pour brancher ton stockage gratuit : ${link}`;
    const d2 = dialog(`<h2>${esc(title)}</h2>
      <p>Envoie ce lien à <b>${esc(name)}</b>. Il ne sera plus affiché : copie-le maintenant. Toute personne qui l’a peut voir ses photos.</p>
      <div class="linkrow"><input readonly value="${esc(link)}"><button class="btn" type="button" id="frCopy">Copier</button></div>
      <div class="row"><button class="btn" type="button" id="frBack">Retour</button>${navigator.share ? '<button class="btn primary" type="button" id="frShare">Envoyer…</button>' : '<button class="btn primary" value="ok">OK</button>'}</div>`);
    d2.querySelector('#frCopy').onclick = () => copyText(link);
    d2.querySelector('#frBack').onclick = reopen;
    const sh = d2.querySelector('#frShare');
    if (sh) sh.onclick = () => navigator.share({ title: 'Photo +', text }).catch(() => {});
  };

  const create = async () => {
    const name = d.querySelector('#frName').value.trim();
    if (!name) { d.querySelector('#frName').focus(); return; }
    const btn = d.querySelector('#frCreate');
    btn.disabled = true;
    try {
      const r = await api('/api/friends', { method: 'POST', body: { action: 'create', name } });
      showLink(`Espace de ${name} créé ✓`, name, r.link);
    } catch (err) { toast(err.message); btn.disabled = false; }
  };
  d.querySelector('#frCreate').onclick = create;
  d.querySelector('#frName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); create(); } });
  d.querySelectorAll('.fr-list').forEach((ul) => {
    ul.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const li = b.closest('li');
      const p = u.people.find((x) => x.uid === li.dataset.uid);
      const act = b.dataset.act;
      if (act === 'link' && !confirmIn(li, b, 'L’ancien lien cessera de marcher. Sûr ?')) return;
      b.disabled = true;
      try {
        const r = await api('/api/friends', { method: 'POST', body: { action: act, uid: p.uid } });
        if (act === 'link') showLink(`Nouveau lien pour ${p.name || 'ce compte'}`, p.name || '', r.link);
        else { toast(act === 'pause' ? 'Espace en pause : lecture seule' : 'Espace réactivé'); reopen(); }
      } catch (err) { toast(err.message); b.disabled = false; }
    });
  });
}

// Double appui pour confirmer, sans boîte de dialogue du navigateur.
function confirmIn(li, b, msg) {
  if (b.dataset.armed) return true;
  b.dataset.armed = '1';
  const old = b.textContent;
  b.textContent = 'Confirmer';
  b.title = msg;
  const note = document.createElement('small');
  note.className = 'muted fr-confirm';
  note.textContent = msg;
  li.appendChild(note);
  setTimeout(() => { delete b.dataset.armed; b.textContent = old; note.remove(); }, 4000);
  return false;
}
