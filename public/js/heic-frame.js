// Cadre isolé qui convertit les HEIC en JPEG pour les vignettes (n'accepte que les messages de la page parente).
window.addEventListener('message', async (e) => {
  if (e.origin !== location.origin || e.source !== window.parent) return;
  const { id, blob, toType, quality } = e.data || {};
  if (!id || !(blob instanceof Blob)) return;
  try {
    let out = await window.heic2any({ blob, toType: toType || 'image/jpeg', quality: quality || 0.9 });
    if (Array.isArray(out)) out = out[0];
    window.parent.postMessage({ id, blob: out }, location.origin);
  } catch (err) {
    window.parent.postMessage({ id, error: String((err && err.message) || err) }, location.origin);
  }
});
window.parent.postMessage('ready', location.origin);
