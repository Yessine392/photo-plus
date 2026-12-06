const $ = (s) => document.querySelector(s);
const id = new URLSearchParams(location.search).get('session_id');
async function load(tries = 0) {
  try {
    const r = await fetch(`/api/welcome?session_id=${encodeURIComponent(id || '')}`);
    const d = await r.json();
    if (r.status === 402 && tries < 10) return setTimeout(() => load(tries + 1), 2000);
    if (!r.ok) throw new Error(d.error || r.status);
    if (d.upgraded) {
      // un ami passe de l'espace gratuit à 100 Go : son lien ne change pas
      $('#h').textContent = 'Ton espace passe à 100 Go ✓';
      $('#ok').hidden = false;
      $('#ok .lead').textContent = 'Merci ! Tes photos sont toujours là et ton lien secret reste le même.';
      $('.linkbox').hidden = true;
      $('#ok .note').hidden = true;
      if (d.email) $('#mail').textContent = `Les factures sont envoyées à ${d.email}.`;
      $('#open').onclick = () => { location.href = '/'; };
      return;
    }
    $('#h').textContent = 'Bienvenue !';
    $('#ok').hidden = false;
    $('#link').value = d.link;
    if (d.email) $('#mail').textContent = `Les factures sont envoyées à ${d.email}.`;
    try { localStorage.setItem('photoplus.key', d.key); } catch { /* navigation privée */ }
    $('#copy').onclick = async () => { try { await navigator.clipboard.writeText(d.link); $('#copy').textContent = 'Copié ✓'; } catch { $('#link').select(); } };
    $('#open').onclick = () => { location.href = d.link; };
  } catch (e) {
    $('#h').textContent = 'Oups';
    $('#err').textContent = `Impossible de créer ton espace : ${e.message}. Recharge la page dans un instant.`;
  }
}
load();
