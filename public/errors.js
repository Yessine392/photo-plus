// Suivi des erreurs dans le navigateur : chargé AVANT app.js pour tout attraper (y compris une erreur de chargement
// d'app.js ou une règle de sécurité CSP qui bloque quelque chose). Les erreurs sont envoyées à /api/errors
// (lib/monitor.js), qui prévient le propriétaire. Au plus 5 envois par page, rien sans lien secret.
// Aucune photo, aucun nom de fichier, aucune clé n'est envoyé : seulement le message, l'endroit dans le code et la page.
(function () {
  'use strict';
  var MAX = 5;
  var sent = 0;
  var seen = {};
  var queue = [];
  var api = window.photoplusErrors = {
    // app.js donne ici sa clé (elle peut n'être qu'en mémoire avec le verrou Face ID)
    key: function () { try { return localStorage.getItem('photoplus.key'); } catch (e) { return null; } },
    report: report,
  };
  function clean(s, n) {
    // efface ce qui pourrait ressembler à une clé ou une adresse signée
    return String(s == null ? '' : s).replace(/(X-Amz-[A-Za-z]+=)[^&\s"']+/g, '$1…').replace(/#k=[^\s"']+/g, '#k=…').replace(/Bearer\s+\S+/g, 'Bearer …').slice(0, n);
  }
  function report(message, where, stack) {
    var id = message + '|' + where;
    if (seen[id] || sent >= MAX) return;
    seen[id] = 1;
    queue.push({ message: clean(message, 300), where: clean(where, 200), stack: clean(stack, 1500), url: location.pathname });
    flush();
  }
  function flush() {
    var key = api.key();
    if (!key) { setTimeout(flush, 5000); return; } // pas encore connecté : on réessaie un peu plus tard
    while (queue.length && sent < MAX) {
      sent++;
      var body = JSON.stringify(queue.shift());
      try {
        fetch('/api/errors', { method: 'POST', keepalive: true, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: body }).catch(function () {});
      } catch (e) { /* hors ligne */ }
    }
  }
  // bruit sans intérêt : extensions du navigateur, scripts d'autres sites, coupures de réseau
  var NOISE = /ResizeObserver loop|extension:\/\/|Script error\.?$|NetworkError|Failed to fetch|Load failed|AbortError|The user aborted|cancelled|annulé/i;
  window.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t !== window && (t.tagName === 'SCRIPT' || t.tagName === 'LINK')) {
      return report('Fichier du site introuvable : ' + (t.src || t.href || t.tagName), 'chargement');
    }
    var msg = e.message || (e.error && e.error.message) || 'Erreur';
    if (NOISE.test(msg) || NOISE.test(e.filename || '')) return;
    if (e.filename && e.filename.indexOf(location.origin) !== 0) return;
    report(msg, (e.filename || '').replace(location.origin, '') + ':' + (e.lineno || 0) + ':' + (e.colno || 0), e.error && e.error.stack);
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason || {};
    var msg = (r && r.message) || String(r);
    if (NOISE.test(msg) || (r && r.status) || (r && r.name === 'AbortError')) return; // erreurs d'API déjà notées par le serveur
    report('Promesse rejetée : ' + msg, ((r && r.stack) || '').split('\n')[1] || '', r && r.stack);
  });
  // une règle de sécurité (CSP) qui bloque une ressource du site lui-même = un bug à corriger
  document.addEventListener('securitypolicyviolation', function (e) {
    if (e.sourceFile && e.sourceFile.indexOf(location.origin) !== 0) return;
    report('Bloqué par la politique de sécurité : ' + e.effectiveDirective + ' ' + clean(e.blockedURI, 120), (e.sourceFile || '').replace(location.origin, '') + ':' + (e.lineNumber || 0));
  });
})();
