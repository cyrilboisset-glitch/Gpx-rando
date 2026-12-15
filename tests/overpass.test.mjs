import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuery, parseElements, pickSpread, gridCandidates, findStartCandidates } from '../js/overpass.js';
import { destination, distance, inZone } from '../js/geo.js';

const c = { lat: 45.3, lon: 5.78 };
const zone = { kind: 'circle', center: c, radius: 8000 };

const sample = {
  elements: [
    { type: 'node', lat: 45.31, lon: 5.79, tags: { highway: 'trailhead', name: 'Col de la Charmette' } },
    { type: 'way', center: { lat: 45.29, lon: 5.77 }, tags: { amenity: 'parking', name: 'Parking du Lac' } },
    { type: 'way', center: { lat: 45.295, lon: 5.775 }, tags: { amenity: 'parking', parking: 'street_side' } },
    { type: 'node', lat: 45.32, lon: 5.80, tags: { place: 'hamlet', name: 'Les Granges' } },
    { type: 'node', lat: 46.5, lon: 5.80, tags: { place: 'village', name: 'Loin' } }, // hors zone
    { type: 'node', lat: 45.3, lon: 5.78, tags: { shop: 'bakery' } }, // sans intérêt
  ],
};

test('requête Overpass : emprise + exclusion des parkings privés', () => {
  const q = buildQuery(zone);
  assert.match(q, /\[out:json\]/);
  assert.match(q, /"amenity"="parking"\]\["access"!~"private\|no\|customers"\]/);
  assert.match(q, /\(45\.2\d+,5\.\d+,45\.3\d+,5\.\d+\)/);
});

test('parseElements : types, noms, filtre zone et parkings de rue', () => {
  const r = parseElements(sample, zone);
  assert.equal(r.length, 3);
  assert.deepEqual(r.map((x) => x.kind).sort(), ['hamlet', 'parking', 'trailhead']);
  assert.equal(r.find((x) => x.kind === 'parking').name, 'Parking du Lac');
  assert.equal(r.find((x) => x.kind === 'trailhead').label, 'Départ de sentier');
});

test('pickSpread : répartition, sans doublon, k respecté', () => {
  const cands = Array.from({ length: 60 }, (_, i) => ({ ...destination(c, (i * 47) % 360, 500 + (i % 7) * 1000), kind: 'parking', weight: 2, name: '', label: 'Parking' }));
  const picked = pickSpread(cands, 8, () => 0.5);
  assert.equal(picked.length, 8);
  assert.equal(new Set(picked).size, 8);
  let minD = Infinity;
  for (let i = 0; i < picked.length; i++) for (let j = i + 1; j < picked.length; j++) minD = Math.min(minD, distance(picked[i], picked[j]));
  assert.ok(minD > 800, `distance mini entre départs: ${minD}`);
  assert.equal(pickSpread(cands.slice(0, 3), 8).length, 3);
});

test('gridCandidates : points dans la zone', () => {
  const g = gridCandidates(zone, 10);
  assert.ok(g.length >= 5);
  for (const p of g) assert.ok(inZone(zone, p));
});

test('findStartCandidates : Overpass, cache, puis repli grille', async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  let calls = 0;
  const okFetch = async (url, init) => {
    calls++;
    assert.equal(init.method, 'POST');
    assert.match(init.body, /^data=/);
    return { ok: true, json: async () => sample };
  };
  const a = await findStartCandidates(zone, { fetchImpl: okFetch, storage });
  assert.equal(a.source, 'overpass');
  assert.equal(a.candidates.length, 3);
  const b = await findStartCandidates(zone, { fetchImpl: okFetch, storage });
  assert.equal(b.source, 'cache');
  assert.equal(calls, 1);

  // 1er serveur en panne → le 2e répond
  let n = 0;
  const flaky = async () => (++n === 1 ? { ok: false, status: 504 } : { ok: true, json: async () => sample });
  const c2 = await findStartCandidates(zone, { fetchImpl: flaky, storage: null });
  assert.equal(c2.source, 'overpass');

  // tout en panne → grille
  const down = async () => { throw new TypeError('réseau'); };
  const d = await findStartCandidates(zone, { fetchImpl: down, storage: null });
  assert.equal(d.source, 'grille');
  assert.ok(d.candidates.length >= 5);
});

test('findStartCandidates : serveur lent → le suivant est interrogé sans attendre le délai complet', async () => {
  const urls = [];
  let abortedFirst = false;
  const fetchImpl = (url, init) => {
    urls.push(url);
    if (urls.length === 1) {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => { abortedFirst = true; reject(Object.assign(new Error('abort'), { name: 'AbortError' })); }));
    }
    return Promise.resolve({ ok: true, json: async () => sample });
  };
  const t0 = Date.now();
  const r = await findStartCandidates(zone, { fetchImpl, storage: null, endpoints: ['https://lent', 'https://rapide'], hedgeMs: 30, timeoutMs: 5000 });
  assert.equal(r.source, 'overpass');
  assert.deepEqual(urls, ['https://lent', 'https://rapide']);
  assert.ok(Date.now() - t0 < 1000, 'n’a pas attendu le délai du serveur lent');
  assert.equal(abortedFirst, true, 'le serveur lent est coupé');
});

test('findStartCandidates : un serveur qui répond vite n’en déclenche pas un second', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return { ok: true, json: async () => sample }; };
  await findStartCandidates(zone, { fetchImpl, storage: null, endpoints: ['https://a', 'https://b'], hedgeMs: 50 });
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(urls, ['https://a']);
});

test('findStartCandidates : abandon demandé → AbortError', async () => {
  const ctl = new AbortController();
  const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('abort'))));
  const p = findStartCandidates(zone, { fetchImpl, storage: null, endpoints: ['https://a'], signal: ctl.signal });
  setTimeout(() => ctl.abort(), 20);
  await assert.rejects(p, (e) => e.name === 'AbortError');
});

test('findStartCandidates : tous les serveurs lents → repli grille après le délai', async () => {
  const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('abort'))));
  const r = await findStartCandidates(zone, { fetchImpl, storage: null, endpoints: ['https://a', 'https://b'], hedgeMs: 20, timeoutMs: 80 });
  assert.equal(r.source, 'grille');
});
