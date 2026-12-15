import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_FILTERS, activeFilterCount, filterVariants, passes, sortVariants, wxBadge, wxStats } from '../js/filters.js';

const mk = (id, o = {}) => ({
  id, type: 'loop', distance: 10000, ascent: 300, flags: [],
  analysis: { calm: 70, surf: { hard: 0.2, stable: 0.2, soil: 0.6, other: 0 } },
  ...o,
});
const wx = (rain, gust = 20, extra = {}) => ({ wx: { ws: [{ ok: true, rain, gust, wind: gust / 2, temp: 15, feels: 15, ...extra }] } });

test('filtres : par défaut tout passe', () => {
  const l = [mk(1), mk(2, { type: 'ab' }), mk(3, { type: 'custom', analysis: null })];
  assert.equal(filterVariants(l, DEFAULT_FILTERS).length, 3);
  assert.equal(activeFilterCount(DEFAULT_FILTERS), 0);
});

test('filtres : type, calme, bitume, terre, D+', () => {
  const f = { ...DEFAULT_FILTERS };
  assert.equal(passes(mk(1), { ...f, types: ['ab'] }), false);
  assert.equal(passes(mk(1), { ...f, calm: 80 }), false);
  assert.equal(passes(mk(1), { ...f, calm: 70 }), true);
  assert.equal(passes(mk(1), { ...f, asph: 10 }), false);
  assert.equal(passes(mk(1), { ...f, soil: 50 }), false);
  assert.equal(passes(mk(1), { ...f, asc: 200 }), false);
  assert.equal(passes(mk(1, { ascent: 5000 }), f), true, 'D+ illimité');
  assert.equal(activeFilterCount({ ...f, calm: 20, asph: 50, dry: true }), 3);
});

test('filtres : un tracé sans analyse n’est pas écarté par les critères de revêtement', () => {
  assert.equal(passes(mk(1, { analysis: null }), { ...DEFAULT_FILTERS, calm: 80, asph: 0 }), true);
});

test('filtres : « sans pluie » écarte seulement ce qui est connu mouillé', () => {
  const f = { ...DEFAULT_FILTERS, dry: true };
  assert.equal(passes(mk(1, wx(0)), f), true);
  assert.equal(passes(mk(2, wx(1.2)), f), false);
  assert.equal(passes(mk(3, wx(0, 20, { code: 95 })), f), false);
  assert.equal(passes(mk(4), f), true, 'météo non chargée');
});

test('tri : distance, D+, calme, bitume, terre, météo, pertinence', () => {
  const a = mk(1, { distance: 12000, ascent: 100, analysis: { calm: 50, surf: { hard: 0.5, soil: 0.1 } }, ...wx(0) });
  const b = mk(2, { distance: 9000, ascent: 500, analysis: { calm: 90, surf: { hard: 0.1, soil: 0.7 } }, ...wx(3) });
  const c = mk(3, { distance: 10000, ascent: 300, analysis: null });
  const ids = (s) => sortVariants([a, b, c], s, 10000).map((v) => v.id);
  assert.deepEqual(ids('dist'), [2, 3, 1]);
  assert.deepEqual(ids('asc'), [1, 3, 2]);
  assert.deepEqual(ids('calm'), [2, 1, 3]);
  assert.deepEqual(ids('asph'), [2, 1, 3]);
  assert.deepEqual(ids('soil'), [1, 2, 3]);
  assert.deepEqual(ids('wx'), [1, 2, 3]);
  assert.deepEqual(ids('rel'), [3, 2, 1]);
});

test('tri : stable, mes tracés en tête en mode pertinence', () => {
  const l = [mk(1), mk(2), mk(1000, { type: 'custom', analysis: null }), mk(3)];
  assert.deepEqual(sortVariants(l, 'rel', 10000).map((v) => v.id), [1000, 1, 2, 3]);
  assert.deepEqual(sortVariants(l, 'dist', 10000).map((v) => v.id), [1, 2, 1000, 3]);
});

test('météo : badge et statistiques', () => {
  assert.equal(wxStats(mk(1)), null);
  assert.equal(wxBadge(mk(1, wx(0))).label, 'Sec');
  assert.equal(wxBadge(mk(1, wx(0.5))).label, 'Averses');
  assert.equal(wxBadge(mk(1, wx(3))).level, 'bad');
  assert.equal(wxBadge(mk(1, wx(0, 80))).label, 'Vent fort');
  assert.equal(wxBadge(mk(1, wx(0, 10, { cape: 1500 }))).label, 'Orage');
});
