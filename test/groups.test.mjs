// Tests du classement automatique (public/groups.js) : node --test test/groups.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { LABELS } from '../public/labels.js';
import { computeGroups, findHomes, fmtRange, holidayOf, km } from '../public/groups.js';

const PARIS = [48.8566, 2.3522];
const ROME = [41.9028, 12.4964];
const FLORENCE = [43.7696, 11.2558];
const LYON = [45.764, 4.8357];
const VERSAILLES = [48.8049, 2.1204];
const PLACES = {
  [PARIS]: { c: 'Paris', r: 'Île-de-France', p: 'France' },
  [VERSAILLES]: { c: 'Versailles', r: 'Île-de-France', p: 'France' },
  [ROME]: { c: 'Rome', r: 'Latium', p: 'Italie' },
  [FLORENCE]: { c: 'Florence', r: 'Toscane', p: 'Italie' },
  [LYON]: { c: 'Lyon', r: 'Auvergne-Rhône-Alpes', p: 'France' },
};
let n = 0;
const pad = (x) => String(x).padStart(2, '0');
function item(date, g, extra = {}) {
  const d = new Date(date);
  const b = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${(n++).toString(36).padStart(6, '0')}`;
  return { b, k: b, d, n: `IMG_${n}.HEIC`, m: g ? { g } : {}, ...extra };
}
/** n photos espacées de `every` minutes à partir de `start`. */
function burst(start, count, g, every = 10) {
  const t0 = new Date(start).getTime();
  return Array.from({ length: count }, (_, i) => item(t0 + i * every * 60000, g));
}
function homeLife() {
  // une photo par jour à Paris pendant toute l'année 2025
  const out = [];
  for (let day = 0; day < 365; day++) out.push(item(new Date(2025, 0, 1, 12).getTime() + day * 86400000, PARIS));
  return out;
}
const ctx = { placeOf: (it) => (it.m && it.m.g ? PLACES[it.m.g] || null : null) };
const withoutDays = (list, from, to) => list.filter((it) => it.d < from || it.d > to);

test('distance', () => {
  assert.ok(Math.abs(km(PARIS, ROME) - 1106) < 15);
});

test('le domicile est l’endroit des photos du plus grand nombre de jours', () => {
  const h = findHomes([...homeLife(), ...burst('2025-08-12T10:00', 200, ROME, 5)]);
  assert.ok(km(h.home, PARIS) < 30);
});

test('un voyage à Rome et Florence devient un groupe nommé par ses villes, avec les photos sans GPS', () => {
  const from = new Date(2025, 7, 12); const to = new Date(2025, 7, 19, 23, 59);
  const items = [
    ...withoutDays(homeLife(), from, to),
    ...burst('2025-08-12T10:00', 12, ROME, 30),
    ...burst('2025-08-14T10:00', 12, ROME, 30),
    item('2025-08-15T10:00', null), // photo sans position, au milieu du voyage
    ...burst('2025-08-17T10:00', 12, FLORENCE, 30),
    ...burst('2025-08-19T10:00', 6, FLORENCE, 30),
  ];
  const { groups, homeCountry } = computeGroups(items, ctx);
  assert.equal(homeCountry, 'France');
  const trips = groups.filter((g) => g.kind === 'trip');
  assert.equal(trips.length, 1);
  const t = trips[0];
  assert.equal(t.title, 'Rome et Florence');
  assert.equal(t.items.length, 43);
  assert.equal(t.days, 8);
  assert.match(t.sub, /12 – 19 août 2025 · 8 jours/);
});

test('un voyage dans plusieurs villes d’un pays étranger porte le nom du pays', () => {
  const NAPLES = [40.8518, 14.2681]; const VENISE = [45.4408, 12.3155]; const MILAN = [45.4642, 9.19];
  const P2 = { ...PLACES, [NAPLES]: { c: 'Naples', p: 'Italie' }, [VENISE]: { c: 'Venise', p: 'Italie' }, [MILAN]: { c: 'Milan', p: 'Italie' } };
  const items = [...withoutDays(homeLife(), new Date(2025, 8, 1), new Date(2025, 8, 9, 23)),
    ...burst('2025-09-01T10:00', 8, ROME), ...burst('2025-09-03T10:00', 8, NAPLES), ...burst('2025-09-05T10:00', 8, VENISE), ...burst('2025-09-07T10:00', 8, MILAN)];
  const t = computeGroups(items, { placeOf: (it) => (it.m && it.m.g ? P2[it.m.g] || null : null) }).groups.find((g) => g.kind === 'trip');
  assert.equal(t.title, 'Italie');
  assert.deepEqual(t.countries, ['Italie']);
});

test('une journée loin de chez soi est une sortie, une journée chargée à la maison un évènement', () => {
  const items = [
    ...withoutDays(homeLife(), new Date(2025, 4, 10), new Date(2025, 4, 10, 23)),
    ...burst('2025-05-10T09:00', 10, LYON, 20),
    ...burst('2025-06-14T19:00', 30, PARIS, 4),
  ];
  const { groups } = computeGroups(items, ctx);
  const outing = groups.find((g) => g.kind === 'outing');
  assert.ok(outing);
  assert.equal(outing.title, 'Journée à Lyon');
  const ev = groups.find((g) => g.kind === 'event');
  assert.ok(ev);
  assert.equal(ev.title, 'Soirée à Paris');
  assert.equal(ev.items.length, 30); // la photo quotidienne de midi, 7 h avant, n'en fait pas partie
});

test('Versailles (à moins de 60 km) n’est pas un voyage', () => {
  const items = [...homeLife(), ...burst('2025-03-01T10:00', 8, VERSAILLES, 30), ...burst('2025-03-02T10:00', 8, VERSAILLES, 30)];
  const { groups } = computeGroups(items, ctx);
  assert.equal(groups.filter((g) => g.kind === 'trip' || g.kind === 'outing').length, 0);
});

test('un jour à la maison coupe deux voyages ; renommer, fusionner, masquer et retirer une photo', () => {
  const items = [
    ...withoutDays(homeLife(), new Date(2025, 6, 1), new Date(2025, 6, 10, 23)),
    ...burst('2025-07-01T10:00', 8, ROME, 60), ...burst('2025-07-02T10:00', 8, ROME, 60),
    ...burst('2025-07-05T10:00', 3, PARIS, 60),
    ...burst('2025-07-08T10:00', 8, LYON, 60), ...burst('2025-07-10T10:00', 8, LYON, 60),
  ];
  let { groups } = computeGroups(items, ctx);
  const trips = groups.filter((g) => g.kind === 'trip').sort((a, b) => a.start - b.start);
  assert.deepEqual(trips.map((t) => t.title), ['Rome', 'Lyon']);
  // renommer
  const rename = { id: 'g1', from: trips[0].from, to: trips[0].to, name: 'Vacances d’été' };
  ({ groups } = computeGroups(items, { ...ctx, edits: [rename] }));
  assert.ok(groups.find((g) => g.id === 'g1' && g.title === 'Vacances d’été' && g.renamed));
  // fusionner les deux voyages
  const merge = { id: 'g2', from: trips[0].from, to: trips[1].to, merge: true, name: 'Italie et Lyon' };
  ({ groups } = computeGroups(items, { ...ctx, edits: [merge] }));
  const m = groups.find((g) => g.id === 'g2');
  assert.equal(m.merged, 2);
  assert.equal(m.items.length, 32);
  assert.equal(m.title, 'Italie et Lyon');
  // retirer une photo et masquer
  const out = { id: 'g3', from: trips[1].from, to: trips[1].to, out: [trips[1].items[0].b], hide: true };
  ({ groups } = computeGroups(items, { ...ctx, edits: [out] }));
  const lyon = groups.find((g) => g.id === 'g3');
  assert.equal(lyon.items.length, 15);
  assert.ok(lyon.hidden);
});

test('les retouches suivent un groupe même si de nouvelles photos l’agrandissent', () => {
  const items = [...homeLife().filter((it) => it.d.getMonth() !== 8), ...burst('2025-09-10T10:00', 10, ROME, 60), ...burst('2025-09-11T10:00', 10, ROME, 60)];
  const t = computeGroups(items, ctx).groups.find((g) => g.kind === 'trip');
  const rec = { id: 'gx', from: t.from, to: t.to, name: 'Rome avec Sami' };
  items.push(...burst('2025-09-09T18:00', 5, ROME, 30));
  const g = computeGroups(items, { ...ctx, edits: [rec] }).groups.find((x) => x.kind === 'trip');
  assert.equal(g.id, 'gx');
  assert.equal(g.title, 'Rome avec Sami');
  assert.equal(g.items.length, 25);
});

test('mots-clés de l’analyse et personnes dans les noms', () => {
  const ev = burst('2025-10-04T15:00', 20, PARIS, 5);
  const tags = new Map(ev.map((it) => [it.b, [LABELS.findIndex(([fr]) => fr.startsWith('anniversaire'))]]));
  const faces = new Map(ev.map((it) => [it.b, ['p1']]));
  const { groups } = computeGroups([...homeLife(), ...ev], { ...ctx, tagsOf: (b) => tags.get(b), peopleOf: (b) => faces.get(b), personName: (id) => (id === 'p1' ? 'Sarah' : '') });
  const g = groups.find((x) => x.kind === 'event');
  assert.equal(g.title, 'Anniversaire à Paris');
  assert.match(g.sub, /avec Sarah/);
});

test('fêtes', () => {
  assert.equal(holidayOf(new Date(2025, 11, 24, 19), new Date(2025, 11, 25, 1)), 'Noël 2025');
  assert.equal(holidayOf(new Date(2025, 11, 31, 21), new Date(2026, 0, 1, 2)), 'Nouvel An 2026');
  assert.equal(holidayOf(new Date(2025, 2, 30, 10), new Date(2025, 2, 30, 18)), 'Aïd el-Fitr 2025');
  assert.equal(holidayOf(new Date(2025, 4, 3, 10), new Date(2025, 4, 3, 18)), '');
});

test('lieux, saisons et dates', () => {
  const { places, seasons } = computeGroups(homeLife(), ctx);
  assert.equal(places[0].title, 'Paris');
  assert.deepEqual(seasons.map((s) => s.title), ['Hiver 2025 – 2026', 'Automne 2025', 'Été 2025', 'Printemps 2025', 'Hiver 2024 – 2025']);
  assert.equal(fmtRange(new Date(2025, 6, 28), new Date(2025, 7, 3)), '28 juil. – 3 août 2025');
  assert.equal(fmtRange(new Date(2024, 11, 28), new Date(2025, 0, 3)), '28 déc. 2024 – 3 janv. 2025');
});

test('les captures d’écran ne font pas d’évènement', () => {
  const shots = burst('2025-11-01T10:00', 40, null, 1).map((it) => ({ ...it, shot: true }));
  const { groups } = computeGroups([...homeLife(), ...shots], ctx);
  assert.equal(groups.filter((g) => g.kind === 'event').length, 0);
});

test('10 000 photos en moins d’une seconde', () => {
  const many = [];
  for (let i = 0; i < 10000; i++) many.push(item(new Date(2020, 0, 1).getTime() + i * 3 * 3600000, i % 7 ? PARIS : ROME));
  const t0 = performance.now();
  computeGroups(many, ctx);
  assert.ok(performance.now() - t0 < 1000);
});
