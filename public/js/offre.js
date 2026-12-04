const $ = (s) => document.querySelector(s);
let plan = 'month';
const info = await fetch('/api/checkout').then((r) => r.json()).catch(() => ({ enabled: false, plans: [] }));
if (info.plans.includes('year')) $('[data-plan=year]').hidden = false;
if (info.test) $('#testNote').hidden = false;
if (!info.enabled) $('#soon').hidden = false;
if (new URLSearchParams(location.search).has('annule')) $('#err').textContent = 'Paiement annulé, rien n’a été débité.';
$('#plans').addEventListener('click', (e) => {
  const b = e.target.closest('[data-plan]');
  if (!b) return;
  plan = b.dataset.plan;
  document.querySelectorAll('[data-plan]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
});
const sync = () => ($('#go').disabled = !$('#accept').checked || !info.enabled);
$('#accept').addEventListener('change', sync);
sync();
$('#go').addEventListener('click', async () => {
  $('#go').disabled = true;
  $('#err').textContent = '';
  try {
    const r = await fetch('/api/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plan, accept: true }) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || r.status);
    location.href = d.url;
  } catch (e) {
    $('#err').textContent = `Impossible d’ouvrir le paiement : ${e.message}`;
    sync();
  }
});
