const $ = (s) => document.querySelector(s);
const info = await fetch('/api/signup').then((r) => r.json()).catch(() => ({ open: true }));
if (!info.open) $('#closed').hidden = false;
const sync = () => ($('#go').disabled = !info.open || !$('#accept').checked);
$('#accept').addEventListener('change', sync);
sync();
$('#go').addEventListener('click', async () => {
  const name = $('#name').value.trim();
  const keyId = $('#keyId').value.trim();
  const key = $('#key').value.trim();
  $('#err').textContent = '';
  if (!name) { $('#err').textContent = 'Indique ton prénom.'; return; }
  if (!keyId || !key) { $('#err').textContent = 'Colle le keyID et l’applicationKey de Backblaze.'; return; }
  $('#go').disabled = true;
  $('#go').textContent = 'Vérification chez Backblaze…';
  try {
    const r = await fetch('/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, keyId, key, accept: true }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `Erreur ${r.status}`);
    try { localStorage.setItem('photoplus.key', d.key); } catch { /* navigation privée */ }
    $('#form').hidden = true;
    $('#ok').hidden = false;
    $('#link').value = d.link;
    $('#copy').onclick = async () => { try { await navigator.clipboard.writeText(d.link); $('#copy').textContent = 'Copié ✓'; } catch { $('#link').select(); } };
    $('#open').onclick = () => { location.href = d.link; };
    window.scrollTo(0, 0);
  } catch (e) {
    $('#err').textContent = e.message;
    $('#go').textContent = 'Créer mon espace';
    sync();
  }
});
