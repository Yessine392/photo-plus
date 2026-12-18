// Classement automatique de la photothèque : voyages, sorties, évènements, lieux et saisons.
//
// Tout est calculé sur l'appareil à partir des dates et positions GPS déjà connues (EXIF), des noms
// de lieux mis en cache (state/places.json) et, s'il a été fait, de l'analyse sur l'appareil
// (mots-clés et visages). Rien n'est envoyé ailleurs et les originaux ne sont jamais touchés :
// un groupe n'est qu'une liste calculée à la volée. Seules les retouches de l'utilisateur
// (renommer, fusionner, masquer, retirer une photo) sont enregistrées, dans state/library.json → groups.
//
// Module pur (aucun accès au DOM ni au réseau) : il est testé par test/groups.test.mjs.

import { LABELS } from './labels.js';

const DAY = 86400000;
const HOUR = 3600000;
/** Au-delà de cette distance du domicile, on est « en voyage ». */
export const AWAY_KM = 60;
/** Nombre de jours sans photo tolérés à l'intérieur d'un même voyage. */
const TRIP_GAP_DAYS = 3;
/** Une coupure de plus de 3 h sépare deux évènements. */
const EVENT_GAP = 3 * HOUR;

const TIME_KINDS = new Set(['trip', 'outing', 'event']);
export const isTimeKind = (k) => TIME_KINDS.has(k);

// ---------------------------------------------------------------------------------------
// Petits outils
// ---------------------------------------------------------------------------------------
export function km(a, b) {
  const r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r;
  const dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}
const geoOf = (it) => {
  const g = it.m && it.m.g;
  return Array.isArray(g) && g.length >= 2 && isFinite(g[0]) && isFinite(g[1]) && !(g[0] === 0 && g[1] === 0) ? g : null;
};
const dayOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const dayKey = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
const keyOf = (it) => it.k || it.b;
const byKeyDesc = (a, b) => (keyOf(a) < keyOf(b) ? 1 : keyOf(a) > keyOf(b) ? -1 : 0);
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
function topOf(map) {
  return [...map].sort((a, b) => b[1] - a[1]);
}
function joinEt(list) {
  return list.length <= 1 ? (list[0] || '') : `${list.slice(0, -1).join(', ')} et ${list[list.length - 1]}`;
}

const FMT = {
  day: new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' }),
  d: new Intl.DateTimeFormat('fr-FR', { day: 'numeric' }),
  dm: new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' }),
  dmy: new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }),
  dmyShort: new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' }),
  my: new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric' }),
};
/** « 12 – 19 août 2025 », « 28 juil. – 3 août 2025 », « 28 déc. 2024 – 3 janv. 2025 ». */
export function fmtRange(a, b) {
  if (dayKey(a) === dayKey(b)) return cap(FMT.day.format(a));
  if (a.getFullYear() !== b.getFullYear()) return `${FMT.dmyShort.format(a)} – ${FMT.dmyShort.format(b)}`;
  if (a.getMonth() !== b.getMonth()) return `${FMT.dm.format(a)} – ${FMT.dmyShort.format(b)}`;
  return `${FMT.d.format(a)} – ${FMT.dmy.format(b)}`;
}
const nbDays = (a, b) => Math.round((dayOf(b) - dayOf(a)) / DAY) + 1;

// ---------------------------------------------------------------------------------------
// Domicile : l'endroit où l'on prend des photos le plus grand nombre de jours (année par année,
// pour suivre un déménagement), à 25 km près.
// ---------------------------------------------------------------------------------------
export function findHomes(items) {
  const cellOf = (g) => `${Math.round(g[0] * 4)},${Math.round(g[1] * 4)}`;
  const all = new Map();
  const years = new Map();
  const add = (m, c, g, day) => {
    let x = m.get(c);
    if (!x) m.set(c, (x = { days: new Set(), lat: 0, lon: 0, n: 0 }));
    x.days.add(day); x.lat += g[0]; x.lon += g[1]; x.n++;
  };
  for (const it of items) {
    const g = geoOf(it);
    if (!g || !it.d) continue;
    const day = dayKey(it.d);
    const c = cellOf(g);
    add(all, c, g, day);
    const y = it.d.getFullYear();
    if (!years.has(y)) years.set(y, { cells: new Map(), days: new Set() });
    const Y = years.get(y);
    add(Y.cells, c, g, day);
    Y.days.add(day);
  }
  const best = (m) => {
    let top = null;
    for (const x of m.values()) if (!top || x.days.size > top.days.size) top = x;
    return top && { g: [top.lat / top.n, top.lon / top.n], days: top.days.size };
  };
  const home = best(all);
  const byYear = new Map();
  for (const [y, Y] of years) {
    const h = best(Y.cells);
    // une année passée surtout ailleurs (long séjour) ne déplace pas le domicile
    if (h && h.days >= 15 && h.days >= Y.days.size * 0.3) byYear.set(y, h.g);
  }
  return { home: home && home.g, byYear, at: (d) => byYear.get(d.getFullYear()) || (home && home.g) };
}

// ---------------------------------------------------------------------------------------
// Noms
// ---------------------------------------------------------------------------------------
// Mots-clés de l'analyse sur l'appareil qui donnent un nom à un évènement.
const EVENT_TAGS = [
  ['mariage', 'Mariage'], ['anniversaire', 'Anniversaire'], ['concert', 'Concert'], ['feu', 'Feu d’artifice'],
  ['fête', 'Fête'], ['barbecue', 'Barbecue'], ['football', 'Match de foot'], ['basket', 'Match de basket'],
  ['randonnée', 'Randonnée'], ['neige', 'Journée à la neige'], ['plage', 'Plage'], ['animal', 'Zoo'],
  ['musée', 'Musée'], ['restaurant', 'Restaurant'],
];
const TAG_INDEX = new Map();
LABELS.forEach(([fr], i) => { const w = fr.split(' ')[0]; if (!TAG_INDEX.has(w)) TAG_INDEX.set(w, i); });
const EVENT_TAG_IDX = EVENT_TAGS.map(([w, name]) => [TAG_INDEX.get(w), name]).filter(([i]) => i !== undefined);
// Mots-clés qui donnent une couleur à un voyage (« plage », « montagne »…), affichés en sous-titre.
const TRIP_TAGS = [['plage', 'plage'], ['montagne', 'montagne'], ['neige', 'neige'], ['désert', 'désert'], ['forêt', 'nature'], ['randonnée', 'randonnée']]
  .map(([w, name]) => [TAG_INDEX.get(w), name]).filter(([i]) => i !== undefined);

// Fêtes à date fixe, et Aïd (dates officielles en France, ±1 jour selon les pays).
const AID_FITR = ['2015-07-17', '2016-07-06', '2017-06-25', '2018-06-15', '2019-06-04', '2020-05-24', '2021-05-13', '2022-05-02', '2023-04-21', '2024-04-10', '2025-03-30', '2026-03-20', '2027-03-09', '2028-02-26'];
const AID_ADHA = ['2015-09-24', '2016-09-12', '2017-09-01', '2018-08-21', '2019-08-11', '2020-07-31', '2021-07-20', '2022-07-09', '2023-06-28', '2024-06-16', '2025-06-06', '2026-05-27', '2027-05-16', '2028-05-05'];
const near = (d, list) => list.some((s) => Math.abs(new Date(`${s}T12:00:00`) - new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12)) <= 1.5 * DAY);
export function holidayOf(start, end) {
  const m = start.getMonth();
  const dd = start.getDate();
  const y = start.getFullYear();
  if ((m === 11 && dd === 31 && end.getHours() >= 20) || (m === 11 && dd === 31 && end.getDate() === 1) || (m === 0 && dd === 1 && start.getHours() < 6)) {
    return `Nouvel An ${m === 0 ? y : y + 1}`;
  }
  if (m === 11 && (dd === 24 || dd === 25)) return `Noël ${y}`;
  if (near(start, AID_FITR)) return `Aïd el-Fitr ${y}`;
  if (near(start, AID_ADHA)) return `Aïd el-Kébir ${y}`;
  return '';
}

function placeStats(list, ctx) {
  const cities = new Map(); const regions = new Map(); const countries = new Map();
  let total = 0;
  for (const it of list) {
    const p = ctx.placeOf ? ctx.placeOf(it) : null;
    if (!p) continue;
    total++;
    const c = p.c || p.r;
    if (c) cities.set(c, (cities.get(c) || 0) + 1);
    if (p.r) regions.set(p.r, (regions.get(p.r) || 0) + 1);
    if (p.p) countries.set(p.p, (countries.get(p.p) || 0) + 1);
  }
  return { total, cities: topOf(cities), regions: topOf(regions), countries: topOf(countries) };
}
function tagShare(list, ctx, table) {
  if (!ctx.tagsOf) return [];
  let tagged = 0;
  const cnt = new Map();
  for (const it of list) {
    const t = ctx.tagsOf(it.b);
    if (!t || !t.length) continue;
    tagged++;
    for (const [i, name] of table) if (t.includes(i)) cnt.set(name, (cnt.get(name) || 0) + 1);
  }
  if (tagged < 3) return [];
  return topOf(cnt).filter(([, n]) => n >= 2 && n >= tagged * 0.25).map(([name]) => name);
}
function peopleIn(list, ctx) {
  if (!ctx.peopleOf || !ctx.personName) return [];
  const cnt = new Map();
  for (const it of list) for (const id of new Set(ctx.peopleOf(it.b) || [])) cnt.set(id, (cnt.get(id) || 0) + 1);
  return topOf(cnt).filter(([id, n]) => n >= 2 && ctx.personName(id)).slice(0, 3).map(([id]) => ctx.personName(id));
}

function tripTitle(ps, homeCountry, kind) {
  if (!ps.total) return kind === 'trip' ? 'Voyage' : 'Sortie';
  const [c1, n1] = ps.cities[0] || ['', 0];
  const countries = ps.countries;
  if (countries.length >= 2 && countries[1][1] >= ps.total * 0.2) return joinEt(countries.filter(([, n]) => n >= ps.total * 0.15).slice(0, 3).map(([c]) => c));
  if (c1 && n1 >= ps.total * 0.75) return c1;
  const [c2, n2] = ps.cities[1] || ['', 0];
  if (c2 && n2 >= ps.total * 0.2 && n1 + n2 >= ps.total * 0.7) return joinEt([c1, c2]);
  const ctry = countries[0] && countries[0][0];
  if (ctry && homeCountry && ctry !== homeCountry) return ctry;
  return (ps.regions[0] && ps.regions[0][0]) || c1 || ctry || 'Voyage';
}

/** Construit un groupe à partir de ses éléments (aussi utilisé après une fusion). */
function makeGroup(kind, list, ctx, extra = {}) {
  const items = [...list].sort(byKeyDesc);
  const start = items[items.length - 1].d;
  const end = items[0].d;
  const ps = placeStats(items, ctx);
  const people = peopleIn(items, ctx);
  const dates = fmtRange(start, end);
  const days = nbDays(start, end);
  let title;
  let sub = dates;
  if (kind === 'trip' || kind === 'outing') {
    title = tripTitle(ps, ctx.homeCountry, kind);
    if (kind === 'outing' && ps.total) title = `Journée à ${title}`;
    if (kind === 'trip' && days > 60) title = `Séjour · ${title}`;
    if (kind === 'trip') sub += ` · ${days} jours`;
    const moods = tagShare(items, ctx, TRIP_TAGS);
    if (moods.length) sub += ` · ${moods.slice(0, 2).join(', ')}`;
  } else {
    const city = ps.cities[0] && ps.cities[0][1] >= ps.total * 0.5 ? ps.cities[0][0] : '';
    const holiday = holidayOf(start, end);
    const tag = tagShare(items, ctx, EVENT_TAG_IDX)[0];
    if (holiday) { title = holiday; if (city) sub += ` · ${city}`; } else {
      const what = tag || (start.getHours() >= 18 ? 'Soirée' : 'Journée');
      title = city ? `${what} à ${city}` : what;
    }
  }
  if (people.length) sub += ` · avec ${joinEt(people)}`;
  return {
    id: `${kind[0]}${keyOf(items[items.length - 1]).slice(0, 13)}`,
    kind, title, autoTitle: title, sub, dates, days, start, end,
    from: keyOf(items[items.length - 1]), to: keyOf(items[0]),
    items, places: ps.cities.slice(0, 4).map(([c]) => c), countries: ps.countries.map(([c]) => c), people,
    ...extra,
  };
}

// ---------------------------------------------------------------------------------------
// Détection
// ---------------------------------------------------------------------------------------
/**
 * Voyages (2 jours ou plus loin de chez soi), sorties (1 journée loin de chez soi) et évènements
 * (beaucoup de photos en peu de temps, près de chez soi).
 */
export function detectTimeGroups(items, ctx = {}) {
  const homes = ctx.homes || findHomes(items);
  const days = new Map();
  for (const it of items) {
    if (!it.d || isNaN(it.d) || it.shot) continue;
    const k = dayKey(it.d);
    let day = days.get(k);
    if (!day) days.set(k, (day = { k, d: dayOf(it.d), items: [], away: 0, home: 0 }));
    day.items.push(it);
    const g = geoOf(it);
    const h = homes.at(it.d);
    if (g && h) { if (km(g, h) > AWAY_KM) day.away++; else day.home++; }
  }
  const sorted = [...days.values()].sort((a, b) => a.k - b.k);
  const out = [];
  const used = new Set();
  // 1. Voyages et sorties : jours « loin » qui se suivent (quelques jours sans photo tolérés,
  //    un jour à la maison coupe le voyage).
  let cur = null;
  let pending = [];
  const close = () => {
    if (!cur) return;
    const list = cur.days.flatMap((d) => d.items);
    const span = nbDays(cur.days[0].d, cur.days[cur.days.length - 1].d);
    const kind = span >= 2 ? 'trip' : 'outing';
    if (list.length >= (kind === 'trip' ? 4 : 6)) {
      out.push(makeGroup(kind, list, ctx));
      cur.days.forEach((d) => used.add(d.k));
    }
    cur = null; pending = [];
  };
  for (const day of sorted) {
    const status = day.away > day.home ? 'away' : day.home > 0 ? 'home' : 'none';
    if (status === 'away') {
      if (cur && (day.d - cur.last) <= (TRIP_GAP_DAYS + 1) * DAY) { cur.days.push(...pending, day); cur.last = day.d; pending = []; }
      else { close(); cur = { days: [day], last: day.d }; }
    } else if (status === 'home') close();
    else if (cur) pending.push(day);
  }
  close();
  // 2. Évènements : séances de photos (coupure > 3 h) hors voyages.
  const rest = sorted.filter((d) => !used.has(d.k)).flatMap((d) => d.items).sort((a, b) => a.d - b.d);
  let ses = [];
  const flush = () => {
    if (ses.length >= 10) {
      const span = ses[ses.length - 1].d - ses[0].d;
      let moments = 1;
      for (let i = 1; i < ses.length; i++) if (ses[i].d - ses[i - 1].d >= 30000) moments++;
      const labelled = !!holidayOf(ses[0].d, ses[ses.length - 1].d) || tagShare(ses, ctx, EVENT_TAG_IDX).length > 0;
      if (span >= 10 * 60000 && span <= 30 * HOUR && moments >= 6 && (ses.length >= 15 || labelled)) out.push(makeGroup('event', ses, ctx));
    }
    ses = [];
  };
  for (const it of rest) {
    if (ses.length && it.d - ses[ses.length - 1].d > EVENT_GAP) flush();
    ses.push(it);
  }
  flush();
  return out;
}

/** Lieux : une ville (ou une région) où il y a au moins 15 photos. */
export function detectPlaces(items, ctx = {}, min = 15) {
  if (!ctx.placeOf) return [];
  const by = new Map();
  for (const it of items) {
    if (it.shot || !it.d) continue;
    const p = ctx.placeOf(it);
    const name = p && (p.c || p.r);
    if (!name) continue;
    const k = `${name}|${p.p || ''}`;
    if (!by.has(k)) by.set(k, { name, country: p.p || '', list: [] });
    by.get(k).list.push(it);
  }
  return [...by.values()].filter((x) => x.list.length >= min).sort((a, b) => b.list.length - a.list.length).map((x) => {
    const items = x.list.sort(byKeyDesc);
    const start = items[items.length - 1].d; const end = items[0].d;
    const years = start.getFullYear() === end.getFullYear() ? `${start.getFullYear()}` : `${start.getFullYear()} – ${end.getFullYear()}`;
    return { id: `p${x.name}|${x.country}`.slice(0, 80), kind: 'place', title: x.name, autoTitle: x.name, sub: [x.country, years].filter(Boolean).join(' · '), start, end, from: keyOf(items[items.length - 1]), to: keyOf(items[0]), items, places: [x.name], countries: [x.country], people: [] };
  });
}

/** Saisons : « Été 2025 », « Hiver 2024 – 2025 » (au moins 20 photos). */
const SEASON_OF = ['hiver', 'hiver', 'printemps', 'printemps', 'printemps', 'été', 'été', 'été', 'automne', 'automne', 'automne', 'hiver'];
export function detectSeasons(items, min = 20) {
  const by = new Map();
  for (const it of items) {
    if (it.shot || !it.d) continue;
    const m = it.d.getMonth();
    const s = SEASON_OF[m];
    const y = s === 'hiver' && m === 11 ? it.d.getFullYear() + 1 : it.d.getFullYear(); // l'hiver porte l'année de janvier
    const k = `${y}-${s}`;
    if (!by.has(k)) by.set(k, { y, s, list: [] });
    by.get(k).list.push(it);
  }
  return [...by.values()].filter((x) => x.list.length >= min).map((x) => {
    const items = x.list.sort(byKeyDesc);
    const title = x.s === 'hiver' ? `Hiver ${x.y - 1} – ${x.y}` : `${cap(x.s)} ${x.y}`;
    const start = items[items.length - 1].d; const end = items[0].d;
    return { id: `s${x.y}-${x.s}`, kind: 'season', title, autoTitle: title, sub: fmtRange(start, end), start, end, from: keyOf(items[items.length - 1]), to: keyOf(items[0]), items, places: [], countries: [], people: [] };
  }).sort((a, b) => b.start - a.start);
}

// ---------------------------------------------------------------------------------------
// Retouches de l'utilisateur (state/library.json → groups)
//   { id, from, to, name?, hide?, merge?, out?: [base…] }
// from/to sont les clés de tri (date) du premier et du dernier élément du groupe : un groupe
// retouché retrouve sa retouche même si de nouvelles photos le font un peu bouger.
// ---------------------------------------------------------------------------------------
const overlaps = (g, r) => g.from <= r.to && g.to >= r.from;
export function applyEdits(groups, recs = [], ctx = {}) {
  if (!recs.length) return groups;
  const timed = groups.filter((g) => isTimeKind(g.kind));
  const others = groups.filter((g) => !isTimeKind(g.kind));
  const used = new Set();
  const out = [];
  // 1. Fusions : tous les groupes datés qui tombent dans la période fusionnée n'en font plus qu'un.
  for (const r of recs.filter((x) => x.merge)) {
    const members = timed.filter((g) => !used.has(g) && overlaps(g, r));
    if (!members.length) continue;
    members.forEach((g) => used.add(g));
    const list = [...new Set(members.flatMap((g) => g.items))];
    const kind = members.some((g) => g.kind === 'trip') || nbDays(list.reduce((a, it) => (it.d < a ? it.d : a), list[0].d), list.reduce((a, it) => (it.d > a ? it.d : a), list[0].d)) >= 2 ? 'trip' : members[0].kind;
    const g = makeGroup(kind, list, ctx, { merged: members.length });
    g.id = r.id; g.rec = r;
    out.push(g);
  }
  // 2. Autres retouches : rattachées au groupe qui chevauche la période enregistrée.
  const rest = timed.filter((g) => !used.has(g));
  for (const r of recs.filter((x) => !x.merge)) {
    const g = rest.find((x) => !x.rec && overlaps(x, r));
    if (g) { g.id = r.id; g.rec = r; }
  }
  for (const g of [...out, ...rest]) {
    const r = g.rec;
    if (r) {
      if (r.out && r.out.length) {
        const drop = new Set(r.out);
        g.items = g.items.filter((it) => !drop.has(it.b));
      }
      if (r.name) { g.title = r.name; g.renamed = true; }
      if (r.hide) g.hidden = true;
    }
  }
  return [...out, ...rest].filter((g) => g.items.length).concat(others);
}

/**
 * Point d'entrée : tous les groupes, du plus récent au plus ancien.
 * ctx : { placeOf(it), tagsOf(b) → [indices], peopleOf(b) → [ids], personName(id), edits: [...] }
 */
export function computeGroups(items, ctx = {}) {
  const homes = findHomes(items);
  let homeCountry = ctx.homeCountry || '';
  if (!homeCountry && ctx.placeOf && homes.home) {
    const c = new Map();
    for (const it of items) {
      const g = geoOf(it);
      if (!g || !it.d || km(g, homes.at(it.d)) > AWAY_KM) continue;
      const p = ctx.placeOf(it);
      if (p && p.p) c.set(p.p, (c.get(p.p) || 0) + 1);
    }
    homeCountry = (topOf(c)[0] || [''])[0];
  }
  const C = { ...ctx, homes, homeCountry };
  const timed = applyEdits(detectTimeGroups(items, C), ctx.edits || [], C);
  return {
    home: homes.home, homeCountry,
    groups: [...timed].sort((a, b) => b.start - a.start),
    places: detectPlaces(items, C),
    seasons: detectSeasons(items),
  };
}
