import test from 'node:test';
import assert from 'node:assert/strict';
import { createBRouterClient, generateRoutes, RouteError, explainError, zoneTooSmall } from '../js/router.js';
import { destination, distance, inZone, outsideFraction } from '../js/geo.js';

const start = { lat: 45.0, lon: 6.0 };

// Faux BRouter : relie les points par des segments avec un petit zigzag (détour ≈ 1,2).
function fakeGeojson(lonlats) {
  const pts = lonlats.split('|').map((s) => s.split(',').map(Number));
  const coords = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    for (let k = 0; k < 20; k++) {
      const t = k / 20;
      const wob = Math.sin(k * 3) * 0.0004;
      coords.push([x1 + (x2 - x1) * t + wob, y1 + (y2 - y1) * t + wob, 300 + 80 * Math.sin((i + t) * 2)]);
    }
  }
  const last = pts[pts.length - 1];
  coords.push([last[0], last[1], 300]);
  return { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: coords } }] };
}
function fakeFetch(log = []) {
  return async (url) => {
    log.push(url);
    const u = new URL(url);
    const profile = u.searchParams.get('profile');
    if (profile === 'hiking-mountain') {
      return { ok: false, status: 400, text: async () => 'profile hiking-mountain does not exist' };
    }
    return { ok: true, status: 200, json: async () => fakeGeojson(u.searchParams.get('lonlats')) };
  };
}

test('client BRouter : bascule sur le profil suivant si inconnu et lit le GeoJSON', async () => {
  const log = [];
  const client = createBRouterClient({ fetchImpl: fakeFetch(log) });
  const r = await client.route([start, destination(start, 90, 3000)]);
  assert.equal(client.profile, 'hiking-beta');
  assert.equal(log.length, 2);
  assert.match(log[1], /lonlats=6.000000,45.000000\|/);
  assert.match(log[1], /format=geojson/);
  assert.ok(r.coords.length > 10);
  assert.ok(r.distance > 3000);
  assert.ok(r.ascent > 0);
  // le profil retenu est mémorisé : pas de nouvel essai du profil cassé
  await client.route([start, destination(start, 0, 1000)]);
  assert.equal(log.length, 3);
});

test('client BRouter : erreurs explicites', async () => {
  const mk = (status, text) =>
    createBRouterClient({ profiles: ['p'], fetchImpl: async () => ({ ok: false, status, text: async () => text }) });
  await assert.rejects(mk(400, 'target island detected for section 0').route([start, start]), (e) => e.code === 'island');
  await assert.rejects(mk(500, 'datafile E5_N45.rd5 not found').route([start, start]), (e) => e.code === 'nodata');
  const net = createBRouterClient({ profiles: ['p'], fetchImpl: async () => { throw new TypeError('fail'); } });
  await assert.rejects(net.route([start, start]), (e) => e.code === 'network');
  assert.match(explainError(new RouteError('x', { code: 'island' })), /inaccessible à pied/);
});

test('boucle : dans la zone, proche de la distance visée', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = { kind: 'circle', center: start, radius: 8000 };
  let seed = 7;
  const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const { routes } = await generateRoutes(client, { type: 'loop', start, zone, distMin: 10, distMax: 14, count: 4, rng });
  assert.ok(routes.length >= 3, `variantes: ${routes.length}`);
  for (const r of routes) {
    assert.ok(outsideFraction(zone, r.coords, 150) <= 0.02);
    assert.ok(r.distance > 8000 && r.distance < 16000, `distance ${r.distance}`);
    assert.ok(distance(r.coords[0], start) < 5 && distance(r.coords.at(-1), start) < 5, 'boucle fermée');
    assert.ok(r.duration > 0);
  }
});

test('boucle : zone rectangulaire respectée', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = { kind: 'rect', south: 44.94, north: 45.06, west: 5.92, east: 6.08 };
  const { routes } = await generateRoutes(client, { type: 'loop', start, zone, distMin: 8, distMax: 12, count: 4, rng: Math.random });
  assert.ok(routes.length >= 1);
  for (const r of routes) assert.ok(outsideFraction(zone, r.coords, 150) <= 0.02);
});

test('aller-retour : symétrique, distance doublée, demi-tour renseigné', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = { kind: 'circle', center: start, radius: 10000 };
  const { routes } = await generateRoutes(client, { type: 'out-back', start, zone, distMin: 10, distMax: 14, count: 3 });
  assert.ok(routes.length >= 2);
  const r = routes[0];
  assert.ok(Math.abs(r.coords[0].lat - r.coords.at(-1).lat) < 1e-9);
  assert.equal(r.waypoints.length, 1);
  assert.ok(inZone(zone, r.waypoints[0], 150));
  assert.ok(r.distance > 8000 && r.distance < 16000, `distance ${r.distance}`);
});

test('A → B : alternatives, doublons ignorés, drapeaux de contraintes', async () => {
  const end = destination(start, 45, 6000);
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const { routes } = await generateRoutes(client, {
    type: 'ab', start, end, zone: null, distMin: 20, distMax: 25, ascMin: 0, ascMax: 10, count: 3,
  });
  assert.equal(routes.length, 1, 'le faux serveur renvoie 3 fois le même tracé');
  assert.ok(!routes[0].flags.some((f) => /Plus (court|long)/.test(f)), 'pas de drapeau de distance en A → B');
  assert.ok(routes[0].flags.some((f) => /D\+ au-dessus/.test(f)));
});

test('zoneTooSmall', () => {
  const zone = { kind: 'circle', center: start, radius: 1000 };
  assert.ok(zoneTooSmall(zone, start, 15000, 'loop'));
  assert.ok(!zoneTooSmall({ ...zone, radius: 10000 }, start, 15000, 'loop'));
});

test('erreur réseau : génération interrompue proprement', async () => {
  const client = createBRouterClient({ profiles: ['p'], fetchImpl: async () => { throw new TypeError('x'); } });
  const zone = { kind: 'circle', center: start, radius: 8000 };
  const { routes, errors } = await generateRoutes(client, { type: 'loop', start, zone, distMin: 10, distMax: 14, count: 4 });
  assert.equal(routes.length, 0);
  assert.equal(errors[0].code, 'network');
});

test('client : relance après un timeout serveur (watchdog), puis réussit', async () => {
  let n = 0;
  const client = createBRouterClient({
    profiles: ['p'], retryDelay: 1,
    fetchImpl: async (url) => {
      n++;
      if (n < 3) return { ok: false, status: 500, text: async () => 'operation killed by thread-priority-watchdog after 0 seconds' };
      return { ok: true, status: 200, json: async () => fakeGeojson(new URL(url).searchParams.get('lonlats')) };
    },
  });
  const r = await client.route([start, destination(start, 0, 1500)]);
  assert.equal(n, 3);
  assert.ok(r.distance > 1500);
});

test('client : timeout persistant → erreur "timeout" lisible', async () => {
  const client = createBRouterClient({
    profiles: ['p'], retryDelay: 1, retries: 1,
    fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'operation killed by thread-priority-watchdog' }),
  });
  await assert.rejects(client.route([start, start]), (e) => e.code === 'timeout' && /trop de temps/.test(explainError(e)));
});

test('client : requêtes parallèles + profil inconnu → un seul saut de profil', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() }); // hiking-mountain absent, hiking-beta présent
  await Promise.all([1, 2, 3].map(() => client.route([start, destination(start, 90, 2000)])));
  assert.equal(client.profile, 'hiking-beta');
});

test('génération : un échec isolé (timeout) n’empêche pas les autres variantes', async () => {
  let calls = 0;
  const inner = fakeFetch();
  const client = createBRouterClient({
    profiles: ['hiking-beta'], retries: 0,
    fetchImpl: async (url) => {
      calls++;
      if (calls === 1) return { ok: false, status: 500, text: async () => 'killed by thread-priority-watchdog' };
      return inner(url);
    },
  });
  const zone = { kind: 'circle', center: start, radius: 8000 };
  const { routes, errors } = await generateRoutes(client, { type: 'loop', start, zone, distMin: 10, distMax: 14, count: 4 });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'timeout');
  assert.ok(routes.length >= 3);
});
