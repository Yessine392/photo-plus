// « Espaces de mes amis » (propriétaire du site) : réserve gratuite de 10 Go, création d'un espace gratuit
// pour un ami (lien secret à lui envoyer), nouveau lien, quota, pause.
const QUOTAS = [0.5, 1, 2, 3, 5];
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
  const left = Math.max(0, u.stopAt - u.total);
  const friends = u.people.filter((p) => p.free);
  const paid = u.people.filter((p) => !p.free);
  const friendsUsed = friends.reduce((s, p) => s + p.used, 0);
  const warn = u.total >= u.stopAt
    ? '<p class="fr-warn">La réserve gratuite est pleine : tes amis ne peuvent plus envoyer de photos (ils peuvent toujours regarder et télécharger, ou passer à l’abonnement). Toi, tu peux continuer, mais chaque Go au-delà de 10 coûte environ 0,03 € par mois.</p>'
    : pct >= 80 ? `<p class="fr-warn">Attention : il reste ${esc(fmtSize(left))} avant la limite gratuite.</p>` : '';
  const row = (p) => `<li data-uid="${esc(p.uid)}">
      <div class="fr-who"><b>${esc(p.name || p.email || 'Abonné')}</b>
        <span class="muted">${esc(PLAN_FR[p.plan] || p.plan || '')}${p.status === 'paused' ? ' · en pause' : ''}${!p.free && !['active', 'trialing'].includes(p.status) ? ` · ${esc(p.status)}` : ''}</span></div>
      <div class="usage"><div style="width:${Math.min(100, (100 * p.used) / p.quota).toFixed(1)}%;${p.used >= p.quota ? 'background:var(--danger)' : ''}"></div></div>
      <div class="fr-line"><span class="muted">${esc(fmtSize(p.used))} sur ${esc(fmtSize(p.quota))}</span>
        <span class="fr-btns">
          <button class="btn sm" type="button" data-act="link">Nouveau lien</button>
          ${p.free ? `<select data-act="quota" aria-label="Espace offert">${QUOTAS.map((g) => `<option value="${g}"${Math.abs(g * 1e9 - p.quota) < 1e6 ? ' selected' : ''}>${String(g).replace('.', ',')} Go</option>`).join('')}</select>
          <button class="btn sm" type="button" data-act="${p.status === 'paused' ? 'resume' : 'pause'}">${p.status === 'paused' ? 'Réactiver' : 'Pause'}</button>` : ''}
        </span></div>
    </li>`;

  d.querySelector('#dlgBody').innerHTML = `
    <h2>Espaces de mes amis</h2>
    <p class="muted fr-intro">Offre un petit espace gratuit à un ami : il a son propre lien secret, ne voit que ses photos, et peut passer à 100 Go pour 1,99 € par mois s’il en veut plus${u.payments ? '' : ' (le paiement s’ouvrira quand Stripe sera branché)'}.</p>
    <div class="fr-pool">
      <div class="fr-pool-top"><b>${esc(fmtSize(u.total))}</b><span class="muted">sur 10 Go gratuits (tout compris)</span></div>
      <div class="usage"><div style="width:${pct.toFixed(1)}%;${pct >= 80 ? 'background:var(--danger)' : ''}"></div></div>
      <small class="muted">Toi : ${esc(fmtSize(u.owner))} · amis : ${esc(fmtSize(friendsUsed))}${paid.length ? ` · abonnés : ${esc(fmtSize(paid.reduce((s, p) => s + p.used, 0)))}` : ''}. Les envois gratuits s’arrêtent à ${esc(fmtSize(u.stopAt))} pour que tu ne paies jamais rien.</small>
    </div>
    ${warn}
    <div id="frNew" class="fr-new">
      <input type="text" id="frName" maxlength="40" placeholder="Prénom de l’ami" autocomplete="off" enterkeyhint="done">
      <select id="frQuota" aria-label="Espace offert">${QUOTAS.map((g) => `<option value="${g}"${g === u.friendQuota / 1e9 ? ' selected' : ''}>${String(g).replace('.', ',')} Go</option>`).join('')}</select>
      <button class="btn primary" type="button" id="frCreate">Créer</button>
    </div>
    ${friends.length ? `<h3 class="us-h">Amis (${friends.length})</h3><ul class="fr-list">${friends.map(row).join('')}</ul>` : '<p class="muted">Aucun ami pour l’instant.</p>'}
    ${paid.length ? `<h3 class="us-h">Abonnés payants (${paid.length})</h3><ul class="fr-list">${paid.map(row).join('')}</ul>` : ''}
    <div class="row"><button class="btn" value="ok">Fermer</button></div>`;

  const reopen = () => openFriends({ api, dialog, toast, esc, copyText });
  const showLink = (title, name, link) => {
    const text = `Salut ${name} ! Voici ton espace photos Photo + : tes photos et vidéos en qualité originale, rien que pour toi. Ouvre ce lien (et garde-le, c’est ta clé) : ${link}`;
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
      const r = await api('/api/friends', { method: 'POST', body: { action: 'create', name, quotaGB: Number(d.querySelector('#frQuota').value) } });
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
    ul.addEventListener('change', async (e) => {
      const s = e.target.closest('select[data-act=quota]');
      if (!s) return;
      const uid = s.closest('li').dataset.uid;
      try { await api('/api/friends', { method: 'POST', body: { action: 'quota', uid, quotaGB: Number(s.value) } }); toast('Espace modifié'); reopen(); } catch (err) { toast(err.message); }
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
