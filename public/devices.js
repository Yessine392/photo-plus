// Connexion par passkey (Face ID, Touch ID, empreinte, Windows Hello…), codes de secours et appareils connectés.
// Le serveur vérifie tout (routes/auth.js) ; ici on ne fait que parler au navigateur et afficher.
const enc = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const dec = (s) => {
  const b = String(s).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0));
};

async function post(body, token) {
  const res = await fetch('/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data.error || `Erreur ${res.status}`);
    e.status = res.status;
    e.data = data;
    throw e;
  }
  return data;
}

export const passkeysSupported = () => !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.get);

/** Échange un lien secret (ou un lien « connecter un appareil ») contre une session de cet appareil. */
export const exchange = (key) => post({ action: 'exchange', key });
/** Connexion avec un code de secours. */
export const recover = (code) => post({ action: 'recover', code });

/** Connexion par passkey : l'appareil propose les passkeys « Photo + » enregistrées (aucun identifiant à taper). */
export async function passkeyLogin() {
  const o = await post({ action: 'login-options' });
  const cred = await navigator.credentials.get({
    publicKey: { challenge: dec(o.challenge), rpId: o.rpId, userVerification: 'required', timeout: 120000, allowCredentials: [] },
  });
  if (!cred) throw new Error('Connexion annulée');
  const r = cred.response;
  return post({
    action: 'login',
    credential: {
      id: cred.id,
      response: { clientDataJSON: enc(r.clientDataJSON), authenticatorData: enc(r.authenticatorData), signature: enc(r.signature), userHandle: r.userHandle ? enc(r.userHandle) : '' },
    },
  });
}

/** Ajoute une passkey à l'espace connecté (`api` envoie déjà la session). */
export async function addPasskey(api, name) {
  const o = await api('/api/auth', { method: 'POST', body: { action: 'register-options' } });
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Photo +', id: o.rpId },
      user: { id: dec(o.user.id), name: o.user.name, displayName: o.user.displayName },
      challenge: dec(o.challenge),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: (o.exclude || []).map((id) => ({ type: 'public-key', id: dec(id) })),
      attestation: 'none',
      timeout: 120000,
    },
  });
  if (!cred) throw new Error('Création annulée');
  return api('/api/auth', {
    method: 'POST',
    body: { action: 'register', name, credential: { id: cred.id, response: { clientDataJSON: enc(cred.response.clientDataJSON), attestationObject: enc(cred.response.attestationObject) } } },
  });
}

export function defaultDeviceName() {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'PC Windows' : 'Cet appareil';
}

const ago = (iso) => {
  if (!iso) return 'jamais';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 3600 * 1.5) return 'à l’instant';
  if (s < 86400) return `il y a ${Math.round(s / 3600)} h`;
  if (s < 86400 * 45) return `il y a ${Math.round(s / 86400)} j`;
  return new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
};
const day = (iso) => new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Fenêtre « Connexion et appareils ».
 * ctx : { api, dialog, toast, esc, onLoggedOut() }
 */
export async function openDevices(ctx) {
  const { api, dialog, toast, esc } = ctx;
  const d = dialog('<h2>Connexion et appareils</h2><p class="muted">Chargement…</p><div class="row"><button class="btn" value="no">Fermer</button></div>');
  const body = d.querySelector('#dlgBody');
  let st;
  const viaLabel = { passkey: 'passkey', link: 'lien secret', code: 'code de secours', pair: 'appairage', token: 'jeton' };

  async function render() {
    try { st = await api('/api/auth'); } catch (e) { body.innerHTML = `<h2>Connexion et appareils</h2><p class="err">${esc(e.message)}</p><div class="row"><button class="btn" value="no">Fermer</button></div>`; return; }
    if (!st.manage) {
      body.innerHTML = `<h2>Cet appareil</h2>
        <p class="muted">Tu regardes avec le lien consultation : seul le propriétaire gère les appareils connectés.</p>
        <div class="row"><button class="btn" value="no">Fermer</button><button class="btn danger" type="button" data-a="logout">Me déconnecter</button></div>`;
      return wire();
    }
    const pk = st.passkeys;
    const sessions = st.sessions;
    const canPk = passkeysSupported();
    body.innerHTML = `<h2>Connexion et appareils</h2>
      <h3 class="dv-h">Passkeys <span class="muted">(Face ID, Touch ID, empreinte)</span></h3>
      <p class="muted dv-p">Une passkey remplace le lien secret : on se connecte d’un regard, sans rien à copier. Elle est synchronisée par ton trousseau (iCloud, Google…) sur tes autres appareils.</p>
      <ul class="dv-list">${pk.length ? pk.map((p) => `<li><span><b>${esc(p.name)}</b><small>ajoutée le ${day(p.created)} · utilisée ${ago(p.used)}${p.synced ? ' · synchronisée' : ''}</small></span>
        <span class="dv-act"><button class="linkbtn" type="button" data-a="pkren" data-id="${esc(p.id)}">Renommer</button><button class="linkbtn danger" type="button" data-a="pkdel" data-id="${esc(p.id)}">Supprimer</button></span></li>`).join('') : '<li class="muted">Aucune passkey pour l’instant.</li>'}</ul>
      ${canPk ? '<button class="btn primary" type="button" data-a="pkadd">Ajouter une passkey sur cet appareil</button>' : '<p class="err">Ce navigateur ne gère pas les passkeys.</p>'}

      <h3 class="dv-h">Appareils connectés</h3>
      <ul class="dv-list">${sessions.map((s) => `<li><span><span class="dv-n"><b>${esc(s.name)}</b>${s.current ? ' <i class="dv-tag">cet appareil</i>' : ''}${s.api ? ' <i class="dv-tag">Raccourci</i>' : ''}${s.subject === 'view' ? ' <i class="dv-tag">consultation</i>' : ''}</span>
        <small>${s.api ? 'jeton sans expiration' : `vu ${ago(s.seen)}`}${s.place ? ` · ${esc(s.place)}` : ''} · connecté le ${day(s.created)} par ${esc(viaLabel[s.via] || s.via)}</small></span>
        <span class="dv-act"><button class="linkbtn danger" type="button" data-a="revoke" data-id="${esc(s.id)}" data-sub="${esc(s.subject)}">${s.current ? 'Me déconnecter' : 'Déconnecter'}</button></span></li>`).join('') || '<li class="muted">Aucun (tu utilises encore l’ancien lien secret sur cet appareil).</li>'}</ul>
      <div class="row dv-row"><button class="btn" type="button" data-a="pair">Connecter un autre appareil</button>${sessions.filter((s) => !s.current && !s.api).length ? '<button class="btn danger" type="button" data-a="others">Déconnecter tous les autres</button>' : ''}</div>

      <h3 class="dv-h">Codes de secours</h3>
      <p class="muted dv-p">${st.codesLeft ? `${st.codesLeft} code${st.codesLeft > 1 ? 's' : ''} restant${st.codesLeft > 1 ? 's' : ''} (créés le ${day(st.codesAt)}).` : 'Aucun code.'} Chaque code ouvre ton espace une seule fois, si tu perds tous tes appareils. Range-les hors de ton téléphone (papier, gestionnaire de mots de passe).</p>
      <button class="btn" type="button" data-a="codes">${st.codesLeft ? 'Remplacer mes codes de secours' : 'Créer mes codes de secours'}</button>

      <h3 class="dv-h">Lien secret</h3>
      <p class="muted dv-p">${st.link
        ? 'Le lien secret ouvre encore ton espace (pratique, mais quiconque l’obtient entre aussi). Une fois tes passkeys et tes codes de secours en place, tu peux le désactiver.'
        : '🔒 Désactivé : l’ancien lien ne permet plus d’entrer. Connexion par passkey ou code de secours uniquement.'}
        ${st.linkForced ? '<br><b>LINK_LOGIN_FORCE=1</b> est défini dans Vercel : le lien reste accepté tant que cette variable existe.' : ''}
        ${!st.link && st.subject === 'owner' ? '<br>Dernier recours si tu perds tout : ajoute la variable <code>LINK_LOGIN_FORCE</code> = <code>1</code> dans Vercel et redéploie.' : ''}</p>
      <button class="btn ${st.link ? 'danger' : ''}" type="button" data-a="link">${st.link ? 'Désactiver la connexion par lien secret' : 'Réactiver le lien secret'}</button>
      <div class="row"><button class="btn primary" value="no">Fermer</button></div>`;
    wire();
  }

  function wire() {
    body.querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => act(b.dataset.a, b).catch((e) => toast(e.name === 'NotAllowedError' ? 'Annulé.' : e.message)); });
  }

  async function act(a, el) {
    if (a === 'pkadd') {
      const name = ctx.defaultName || defaultDeviceName();
      await addPasskey(api, name);
      toast('Passkey ajoutée ✓ La prochaine fois : « Se connecter avec Face ID ».', 5000);
      return render();
    }
    if (a === 'pkren') {
      const cur = st.passkeys.find((p) => p.id === el.dataset.id);
      const name = window.prompt('Nom de la passkey', cur ? cur.name : '');
      if (!name) return;
      await api('/api/auth', { method: 'POST', body: { action: 'passkey-rename', id: el.dataset.id, name } });
      return render();
    }
    if (a === 'pkdel') {
      if (!window.confirm('Supprimer cette passkey ? Les appareils qui l’utilisent devront se reconnecter autrement.')) return;
      await api('/api/auth', { method: 'POST', body: { action: 'passkey-delete', id: el.dataset.id } });
      toast('Passkey supprimée. Supprime-la aussi de ton trousseau (Réglages → Mots de passe) pour qu’elle ne soit plus proposée.', 6000);
      return render();
    }
    if (a === 'revoke' || a === 'logout') {
      const me = a === 'logout' || st.sessions.find((s) => s.id === el.dataset.id && s.current);
      if (me) {
        await api('/api/auth', { method: 'POST', body: { action: 'logout' } }).catch(() => {});
        d.close();
        return ctx.onLoggedOut();
      }
      await api('/api/auth', { method: 'POST', body: { action: 'revoke', id: el.dataset.id, subject: el.dataset.sub } });
      toast('Appareil déconnecté (dans les 15 secondes).');
      return render();
    }
    if (a === 'others') {
      if (!window.confirm('Déconnecter tous les autres appareils ? Le jeton du Raccourci iPhone reste valable.')) return;
      const r = await api('/api/auth', { method: 'POST', body: { action: 'revoke-others' } });
      toast(`${r.revoked} appareil${r.revoked > 1 ? 's' : ''} déconnecté${r.revoked > 1 ? 's' : ''}.`);
      return render();
    }
    if (a === 'pair') {
      const r = await api('/api/auth', { method: 'POST', body: { action: 'pair' } });
      body.innerHTML = `<h2>Connecter un autre appareil</h2>
        <p>Ouvre ce lien sur l’autre appareil (envoie-le-toi par AirDrop, message…). Il marche <b>une seule fois</b> et <b>pendant 10 minutes</b>.</p>
        <div class="linkrow"><input readonly value="${esc(r.link)}"><button class="btn" type="button" id="pairCopy">Copier</button></div>
        ${navigator.share ? '<button class="btn" type="button" id="pairShare">Partager…</button>' : ''}
        <p class="muted dv-p">Ensuite, sur cet appareil-là, ajoute une passkey (⋯ → Connexion et appareils) pour ne plus avoir besoin de lien.</p>
        <div class="row"><button class="btn" type="button" id="pairBack">Retour</button><button class="btn primary" value="no">Fermer</button></div>`;
      body.querySelector('#pairCopy').onclick = () => navigator.clipboard.writeText(r.link).then(() => toast('Lien copié'), () => {});
      const sh = body.querySelector('#pairShare');
      if (sh) sh.onclick = () => navigator.share({ title: 'Photo +', url: r.link }).catch(() => {});
      body.querySelector('#pairBack').onclick = () => render();
      return;
    }
    if (a === 'codes') {
      if (st.codesLeft && !window.confirm('Créer de nouveaux codes ? Les anciens ne marcheront plus.')) return;
      const r = await api('/api/auth', { method: 'POST', body: { action: 'codes' } });
      const txt = `Photo + — codes de secours (${location.host}, ${new Date().toLocaleDateString('fr-FR')})\nChaque code s'utilise une seule fois, sur l'écran de connexion (« Code de secours »).\n\n${r.codes.join('\n')}\n`;
      body.innerHTML = `<h2>Tes codes de secours</h2>
        <p><b>Ils ne seront plus jamais affichés.</b> Imprime-les ou range-les dans un gestionnaire de mots de passe, pas dans ton téléphone seul.</p>
        <pre class="dv-codes">${r.codes.map(esc).join('\n')}</pre>
        <div class="row"><button class="btn" type="button" id="cCopy">Copier</button><button class="btn" type="button" id="cSave">Télécharger (.txt)</button><button class="btn primary" type="button" id="cDone">C’est rangé</button></div>`;
      body.querySelector('#cCopy').onclick = () => navigator.clipboard.writeText(txt).then(() => toast('Codes copiés'), () => {});
      body.querySelector('#cSave').onclick = () => {
        const a2 = document.createElement('a');
        a2.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
        a2.download = 'photo-plus-codes-de-secours.txt';
        a2.click();
        setTimeout(() => URL.revokeObjectURL(a2.href), 5000);
      };
      body.querySelector('#cDone').onclick = () => render();
      return;
    }
    if (a === 'link') {
      if (st.link && !window.confirm('Désactiver le lien secret ? Il ne permettra plus d’entrer, nulle part (Raccourcis compris s’ils utilisent encore l’ancienne clé). Tu te connecteras avec ta passkey ou un code de secours.')) return;
      await api('/api/auth', { method: 'POST', body: { action: 'link', on: !st.link } });
      toast(st.link ? 'Lien secret désactivé 🔒' : 'Lien secret réactivé');
      return render();
    }
  }
  await render();
}
