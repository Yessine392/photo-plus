/* Photo + : version anglaise. Fichier généré par scripts/i18n/build.py (ne pas modifier à la main :
   changer les traductions dans scripts/i18n/en.json puis relancer le script).
   Le site est écrit en français ; en anglais, ce script traduit les textes au moment où ils s'affichent
   (MutationObserver), et les dates / nombres sortent au format anglais. Choix : menu ⋯ → Langue,
   sinon la langue du navigateur. Script classique chargé tout en haut de la page, avant app.js. */
(function () {
  'use strict';
  var LS = 'photoplus.lang';
  var saved = null;
  try { saved = localStorage.getItem(LS); } catch (e) { /* navigation privée */ }
  var nav = ((navigator.languages && navigator.languages[0]) || navigator.language || 'fr').toLowerCase();
  var lang = saved || (nav.indexOf('fr') === 0 ? 'fr' : 'en');
  window.PP_LANG = lang;
  window.ppSetLang = function (l) { try { localStorage.setItem(LS, l); } catch (e) { /* ignoré */ } location.reload(); };
  if (lang !== 'en') return;
  document.documentElement.lang = 'en';

  /*__DATA__*/

  // ---- dates et nombres : 'fr-FR' → 'en-GB' -------------------------------------------
  var loc = function (l) { return l === 'fr-FR' || l === 'fr' ? 'en-GB' : l; };
  var DTF = Intl.DateTimeFormat;
  Intl.DateTimeFormat = new Proxy(DTF, {
    construct: function (t, a) { a = Array.prototype.slice.call(a); a[0] = loc(a[0]); return new t(a[0], a[1]); },
    apply: function (t, self, a) { a = Array.prototype.slice.call(a); a[0] = loc(a[0]); return new t(a[0], a[1]); },
  });
  var NF = Intl.NumberFormat;
  Intl.NumberFormat = new Proxy(NF, {
    construct: function (t, a) { a = Array.prototype.slice.call(a); a[0] = loc(a[0]); return new t(a[0], a[1]); },
    apply: function (t, self, a) { a = Array.prototype.slice.call(a); a[0] = loc(a[0]); return new t(a[0], a[1]); },
  });
  ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'].forEach(function (m) {
    var f = Date.prototype[m];
    Date.prototype[m] = function (l, o) { return f.call(this, loc(l), o); };
  });
  var nf = Number.prototype.toLocaleString;
  Number.prototype.toLocaleString = function (l, o) { return nf.call(this, loc(l), o); };

  // ---- traduction -------------------------------------------------------------------
  var esc = function (s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
  var PATS = [];
  for (var k in DATA.p) {
    var order = [];
    var src = '^' + esc(k).replace(/\\\{(\d+)\\\}/g, function (_, n) { order.push(n); return '(.*?)'; }) + '$';
    PATS.push({ re: new RegExp(src), en: DATA.p[k], order: order });
  }
  var NOUN = {};
  for (var s in DATA.n) {
    NOUN[s] = { one: DATA.n[s][0], many: DATA.n[s][1] };
    NOUN[DATA.n[s][2]] = NOUN[s];
  }
  var cache = new Map();
  var LETTER = /[A-Za-zÀ-ÿ]/;
  var NUM = /^([\d   .,]*\d)\s+(.+)$/;
  function num(s) { return Number(s.replace(/[\s  ]/g, '').replace(',', '.')); }
  function tr(text, depth) {
    var key = text.replace(/\s+/g, ' ').trim();
    if (!key || !LETTER.test(key)) return null;
    if (cache.has(key)) return cache.get(key);
    var out = null;
    if (Object.prototype.hasOwnProperty.call(DATA.x, key)) out = DATA.x[key];
    if (out === null) {
      var m = NUM.exec(key);
      if (m && NOUN[m[2]]) out = m[1] + ' ' + (num(m[1]) > 1 || num(m[1]) === 0 ? NOUN[m[2]].many : NOUN[m[2]].one);
    }
    if (out === null && (depth || 0) < 3) {
      for (var i = 0; i < PATS.length && out === null; i++) {
        var p = PATS[i];
        var g = p.re.exec(key);
        if (!g) continue;
        var vals = {};
        for (var j = 0; j < p.order.length; j++) {
          var v = g[j + 1];
          var t = tr(v, (depth || 0) + 1);
          vals[p.order[j]] = t === null ? v : t;
        }
        out = p.en.replace(/\{(\d+)\}/g, function (_, n) { return n in vals ? vals[n] : ''; });
      }
    }
    if (out === null && (depth || 0) < 3) {
      // morceaux séparés par « · » ou « — », sinon par « , »
      var parts = key.split(/( · | — )/);
      if (parts.length < 2) parts = key.split(/(, )/);
      if (parts.length > 1) {
        var changed = false;
        for (var q = 0; q < parts.length; q += 2) {
          var tp = tr(parts[q], (depth || 0) + 1);
          if (tp !== null) { parts[q] = tp; changed = true; }
        }
        if (changed) out = parts.join('');
      }
    }
    if (cache.size > 20000) cache.clear();
    cache.set(key, out);
    return out;
  }
  window.ppT = function (s) { var t = tr(String(s)); return t === null ? s : t; };

  var SKIP = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, CODE: 1, NOSCRIPT: 1 };
  var ATTRS = ['placeholder', 'title', 'aria-label'];
  function textNode(n) {
    var p = n.parentNode;
    if (!p || SKIP[p.nodeName]) return;
    var v = n.nodeValue;
    var t = tr(v);
    if (t === null || t === v.trim()) return;
    var lead = /^\s*/.exec(v)[0];
    var trail = /\s*$/.exec(v)[0];
    n.nodeValue = lead + t + trail;
  }
  function attrs(el) {
    if (el.classList && el.classList.contains('tile')) return; // des milliers de vignettes : inutile
    for (var i = 0; i < ATTRS.length; i++) {
      var v = el.getAttribute && el.getAttribute(ATTRS[i]);
      if (!v) continue;
      var t = tr(v);
      if (t !== null && t !== v) el.setAttribute(ATTRS[i], t);
    }
  }
  function walk(root) {
    if (root.nodeType === 3) return textNode(root);
    if (root.nodeType !== 1 && root.nodeType !== 11) return;
    if (root.nodeType === 1) { if (SKIP[root.nodeName]) return; attrs(root); }
    var w = document.createTreeWalker(root, 5, null);
    var n = w.nextNode();
    while (n) {
      if (n.nodeType === 3) textNode(n);
      else if (SKIP[n.nodeName]) { /* les enfants de ces éléments sont ignorés par textNode */ } else attrs(n);
      n = w.nextNode();
    }
  }
  var mo = new MutationObserver(function (list) {
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (m.type === 'characterData') textNode(m.target);
      else if (m.type === 'attributes') attrs(m.target);
      else for (var j = 0; j < m.addedNodes.length; j++) walk(m.addedNodes[j]);
    }
  });
  mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  document.addEventListener('DOMContentLoaded', function () { walk(document.body); document.title = window.ppT(document.title); });
  ['alert', 'confirm', 'prompt'].forEach(function (f) {
    var o = window[f];
    window[f] = function (msg) { var a = Array.prototype.slice.call(arguments); a[0] = window.ppT(String(msg == null ? '' : msg)); return o.apply(window, a); };
  });
})();
