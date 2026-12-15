import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPoiQuery, fetchPois, parsePois, poisAlong } from '../js/poi.js';

const line = Array.from({ length: 51 }, (_, i) => ({ lat: 45, lon: 6 + i * 0.0002 })); // ~800 m vers l'est
const json = {
  elements: [
    { type: 'node', lat: 45.0004, lon: 6.002, tags: { amenity: 'drinking_water' } },
    { type: 'node', lat: 45.0004, lon: 6.00201, tags: { amenity: 'drinking_water' } }, // doublon à < 25 m
    { type: 'node', lat: 45.0003, lon: 6.008, tags: { natural: 'spring', name: 'Source du Pré' } },
    { type: 'way', center: { lat: 45.0002, lon: 6.005 }, tags: { amenity: 'shelter', name: 'Abri du col' } },
    { type: 'node', lat: 45.0001, lon: 6.007, tags: { tourism: 'wilderness_hut' } },
    { type: 'node', lat: 45.02, lon: 6.004, tags: { amenity: 'drinking_water' } }, // trop loin
    { type: 'node', lat: 45.0002, lon: 6.003, tags: { amenity: 'drinking_water', drinkable: 'no' } },
    { type: 'node', lat: 45.0002, lon: 6.003, tags: { shop: 'bakery' } },
    { type: 'way', tags: { amenity: 'shelter' } }, // sans position
  ],
};

test('requête Overpass : eaux, abris, cabanes', () => {
  const q = buildPoiQuery([45, 6, 45.1, 6.1]);
  for (const t of ['drinking_water', 'spring', 'shelter', 'alpine_hut', 'wilderness_hut', '"hut"', 'out center']) assert.ok(q.includes(t), t);
});

test('lecture : types reconnus, non potable et sans position écartés', () => {
  const p = parsePois(json);
  assert.deepEqual(p.map((x) => x.kind).sort(), ['hut', 'shelter', 'water', 'water', 'water', 'water'].sort());
  assert.ok(p.some((x) => x.name === 'Abri du col'));
});

test('le long du tracé : distance, km, doublons et éloignés écartés', () => {
  const near = poisAlong(parsePois(json), line, 150);
  assert.equal(near.length, 4); // eau (dédoublonnée), source, abri, cabane
  assert.deepEqual(near.map((x) => x.kind), ['water', 'shelter', 'hut', 'water']);
  assert.ok(near.every((x) => x.dist <= 150 && x.km >= 0));
  assert.ok(near[0].km < near[3].km);
});

test('fetchPois : essaie le serveur suivant et met en cache', async () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('a.test')) return { ok: false, status: 504, json: async () => ({}) };
    return { ok: true, json: async () => json };
  };
  const eps = ['https://a.test/api', 'https://b.test/api'];
  const r = await fetchPois(line, { fetchImpl, storage, endpoints: eps });
  assert.equal(r.length, 4);
  assert.equal(calls.length, 2);
  const again = await fetchPois(line, { fetchImpl, storage, endpoints: eps });
  assert.equal(again.length, 4);
  assert.equal(calls.length, 2, 'servi par le cache');
});

test('fetchPois : erreur claire si aucun serveur ne répond', async () => {
  const fetchImpl = async () => { throw new Error('réseau'); };
  await assert.rejects(fetchPois(line, { fetchImpl, storage: null, endpoints: ['https://a.test/x'] }), /injoignable/);
});

test('fetchPois : trop grand tracé → rien (pas de requête)', async () => {
  let n = 0;
  const big = [{ lat: 44, lon: 5 }, { lat: 46, lon: 7 }];
  const r = await fetchPois(big, { fetchImpl: async () => { n++; return { ok: true, json: async () => json }; }, storage: null, endpoints: ['https://a.test/x'] });
  assert.deepEqual(r, []);
  assert.equal(n, 0);
});
