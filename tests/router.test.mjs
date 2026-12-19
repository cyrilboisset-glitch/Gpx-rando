import test from 'node:test';
import assert from 'node:assert/strict';
import { createBRouterClient, generateRoutes, RouteError, explainError, ascentHopeless, zoneTooSmall } from '../js/router.js';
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

const circle = (r = 8000) => ({ kind: 'circle', center: start, radius: r });
const seeded = (seed = 7) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const starts3 = [start, destination(start, 90, 2500), destination(start, 210, 2500)];

test('boucle : dans la zone, proche de la distance visée', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = circle();
  const { routes } = await generateRoutes(client, { types: ['loop'], starts: starts3, zone, distMin: 10, distMax: 14, count: 4, rng: seeded() });
  assert.ok(routes.length >= 3, `variantes: ${routes.length}`);
  for (const r of routes) {
    assert.equal(r.type, 'loop');
    assert.ok(outsideFraction(zone, r.coords, 150) <= 0.02);
    assert.ok(r.distance > 8000 && r.distance < 16000, `distance ${r.distance}`);
    assert.ok(distance(r.coords[0], r.coords.at(-1)) < 5, 'boucle fermée');
    assert.ok(r.duration > 0);
    assert.ok(r.start && typeof r.start.lat === 'number');
  }
});

test('boucle : zone rectangulaire respectée', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = { kind: 'rect', south: 44.94, north: 45.06, west: 5.92, east: 6.08 };
  const { routes } = await generateRoutes(client, { types: ['loop'], starts: [start], zone, distMin: 8, distMax: 12, count: 4 });
  assert.ok(routes.length >= 1);
  for (const r of routes) assert.ok(outsideFraction(zone, r.coords, 150) <= 0.02);
});

test('aller-retour : symétrique, distance doublée, demi-tour renseigné', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = circle(10000);
  const { routes } = await generateRoutes(client, { types: ['out-back'], starts: starts3, zone, distMin: 10, distMax: 14, count: 3 });
  assert.ok(routes.length >= 2);
  const r = routes[0];
  assert.ok(Math.abs(r.coords[0].lat - r.coords.at(-1).lat) < 1e-9);
  assert.equal(r.waypoints.length, 1);
  assert.ok(inZone(zone, r.waypoints[0], 150));
  assert.ok(r.distance > 8000 && r.distance < 16000, `distance ${r.distance}`);
});

test('A → B automatique : arrivée choisie dans la zone, distance dans la fourchette', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = circle(10000);
  const { routes } = await generateRoutes(client, { types: ['ab'], starts: starts3, zone, distMin: 7, distMax: 11, count: 3 });
  assert.ok(routes.length >= 1);
  for (const r of routes) {
    assert.ok(distance(r.coords[0], r.coords.at(-1)) > 3000, 'départ ≠ arrivée');
    assert.ok(outsideFraction(zone, r.coords, 150) <= 0.02);
    assert.ok(r.distance / 1000 >= 7 && r.distance / 1000 <= 11, `distance ${r.distance}`);
  }
});

test('critères stricts : un D+ hors fourchette ne sort jamais, même si c’est le seul résultat', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = circle(10000);
  const { routes, stats } = await generateRoutes(client, { types: ['ab'], starts: starts3, zone, distMin: 7, distMax: 11, ascMax: 10, count: 3 });
  assert.equal(routes.length, 0);
  assert.ok(stats.rejected.ascent + stats.hopeless.high > 0, 'écarté après calcul ou abandonné d’avance, jamais proposé');
  assert.match(explainEmpty(stats, []), /ne respecte tes critères|hors de la fourchette de D\+|trop raides/);
});

test('ascentHopeless : seulement les cas évidents, avec marge', () => {
  const win = { distMin: 10, distMax: 15, ascMin: 0, ascMax: 800 };
  const r = (km, asc) => ({ distance: km * 1000, ascent: asc });
  assert.equal(ascentHopeless(r(20, 1000), win), null, '50 m/km → 500 m à 10 km : possible');
  assert.equal(ascentHopeless(r(12, 1000), win), null, '83 m/km → 833 m à 10 km : dans la marge de 15 %');
  assert.equal(ascentHopeless(r(12, 1300), win), 'high', '108 m/km → 1083 m même à 10 km : sans espoir');
  assert.equal(ascentHopeless(r(12, 300), { ...win, ascMin: 1000 }), 'low', '25 m/km → 375 m même à 15 km : trop plat');
  assert.equal(ascentHopeless(r(12, 300), { ...win, ascMin: 400 }), null, '375 m ≥ 60 % de 400 m : on tente');
  assert.equal(ascentHopeless(null, win), null);
  assert.equal(ascentHopeless(r(12, 5000), {}), null, 'sans fenêtre : jamais jugé');
});

test('D+ partout hors de portée : la recherche s’arrête tôt avec un message clair', async () => {
  let calls = 0;
  const f = fakeFetch();
  const fetchImpl = (...a) => { calls++; return f(...a); };
  const client = createBRouterClient({ fetchImpl });
  const zone = circle(10000);
  const t = await generateRoutes(client, { types: ['ab'], starts: starts3, zone, distMin: 7, distMax: 11, ascMax: 10, count: 12, rng: seeded(3) });
  assert.equal(t.routes.length, 0);
  assert.equal(t.stats.stoppedEarly, 'ascent-high');
  assert.ok(calls <= 14, `appels : ${calls}`);
  assert.match(explainEmpty(t.stats, []), /trop raides/);
});

test('outOfCriteria : distance, D+ et calme, sans tolérance', () => {
  const v = (o) => ({ distance: 10000, ascent: 300, analysis: { calmShare: 0.7 }, ...o });
  const c = { distMin: 8, distMax: 12, ascMin: 100, ascMax: 500, minCalm: 0.6 };
  assert.equal(outOfCriteria(v({}), c), null);
  assert.equal(outOfCriteria(v({ distance: 7990 }), c), 'distance');
  assert.equal(outOfCriteria(v({ distance: 12010 }), c), 'distance');
  assert.equal(outOfCriteria(v({ distance: 8000 }), c), null, 'bornes incluses');
  assert.equal(outOfCriteria(v({ ascent: 99 }), c), 'ascent');
  assert.equal(outOfCriteria(v({ ascent: 501 }), c), 'ascent');
  assert.equal(outOfCriteria(v({ analysis: { calmShare: 0.59 } }), c), 'calm');
  assert.equal(outOfCriteria(v({ analysis: null }), c), null, 'pas d’analyse : on ne peut pas juger');
});

test('critères stricts : aucun itinéraire renvoyé n’est hors critères (boucles et aller-retours)', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const zone = circle(10000);
  const crit = { distMin: 9, distMax: 13, ascMin: 0, ascMax: 2000 };
  const { routes } = await generateRoutes(client, { types: ['loop', 'out-back'], starts: starts3, zone, ...crit, count: 6, rng: seeded(5) });
  assert.ok(routes.length >= 1);
  for (const r of routes) assert.equal(outOfCriteria(r, crit), null, `${r.type} ${r.distance}`);
});

test('plusieurs types cochés simultanément : tous représentés, onRoute appelé au fil de l’eau', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const seen = [];
  const { routes } = await generateRoutes(client, {
    types: ['loop', 'out-back'], starts: starts3, zone: circle(10000), distMin: 10, distMax: 14, count: 6, rng: seeded(3),
    onRoute: (v) => seen.push(v.type),
  });
  assert.equal(seen.length, routes.length);
  assert.ok(routes.some((r) => r.type === 'loop'));
  assert.ok(routes.some((r) => r.type === 'out-back'));
  assert.deepEqual(routes.map((r) => r.id), routes.map((_, i) => i + 1));
});

test('départ imposé : un seul départ, utilisé par toutes les variantes', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch() });
  const { routes } = await generateRoutes(client, { types: ['loop', 'out-back'], starts: [start], zone: circle(), distMin: 8, distMax: 12, count: 4 });
  assert.ok(routes.length >= 2);
  for (const r of routes) assert.ok(distance(r.start, start) < 1);
});

test('départ inutilisable (zone isolée) : on essaie le suivant', async () => {
  const bad = destination(start, 90, 300);
  const inner = fakeFetch();
  const client = createBRouterClient({
    fetchImpl: async (url) => {
      const first = new URL(url).searchParams.get('lonlats').split('|')[0];
      if (first.startsWith(bad.lon.toFixed(6))) return { ok: false, status: 400, text: async () => 'target island detected for section 0' };
      return inner(url);
    },
  });
  const { routes, errors } = await generateRoutes(client, { types: ['loop'], starts: [bad, start], zone: circle(), distMin: 8, distMax: 12, count: 2, rng: seeded(5) });
  assert.equal(errors.length, 0);
  assert.equal(routes.length, 2);
});

test('zoneTooSmall (au moins un type doit tenir)', () => {
  const zone = circle(1000);
  assert.ok(zoneTooSmall(zone, start, 60000, ['loop', 'out-back', 'ab']));
  assert.ok(!zoneTooSmall(circle(10000), start, 15000, ['loop']));
  // Une boucle de 12 km ne tient pas dans 1 km de rayon, mais un A → B de 2 km oui
  assert.ok(zoneTooSmall(zone, start, 12000, ['loop']));
  assert.ok(!zoneTooSmall(zone, start, 1500, ['ab']));
});

test('erreur réseau : génération interrompue proprement', async () => {
  const client = createBRouterClient({ profiles: ['p'], fetchImpl: async () => { throw new TypeError('x'); } });
  const { routes, errors } = await generateRoutes(client, { types: ['loop'], starts: [start], zone: circle(), distMin: 10, distMax: 14, count: 4 });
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
  const { routes, errors } = await generateRoutes(client, { types: ['loop'], starts: [start], zone, distMin: 10, distMax: 14, count: 4 });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'timeout');
  assert.ok(routes.length >= 3);
});

import { buildLoop, loopWaypoints, MAX_LOOP_OVERLAP } from '../js/router.js';
import { overlapFraction } from '../js/geo.js';

test('têtard détecté puis corrigé : le retour est recalculé en évitant l’aller', async () => {
  const seg = (a, b, n = 40) => Array.from({ length: n + 1 }, (_, i) => ({ lat: a.lat + ((b.lat - a.lat) * i) / n, lon: a.lon + ((b.lon - a.lon) * i) / n, ele: 300 }));
  const len = (c) => c.slice(1).reduce((s, p, i) => s + distance(c[i], p), 0);
  const calls = [];
  const client = {
    async route(wps, alt, opts = {}) {
      calls.push({ n: wps.length, nogos: opts.nogos ? opts.nogos.length : 0 });
      let coords;
      if (opts.nogos) { // retour : p2 → p3 → départ, tracé propre
        coords = wps.slice(1).reduce((acc, p, i) => acc.concat(seg(wps[i], p).slice(i ? 1 : 0)), []);
      } else if (wps.length === 5) { // tracé direct = têtard : revient par le même chemin
        const out = seg(wps[0], wps[1]).concat(seg(wps[1], wps[2]).slice(1));
        coords = out.concat(out.slice(0, -1).reverse());
      } else { // aller seul (départ → p1 → p2)
        coords = seg(wps[0], wps[1]).concat(seg(wps[1], wps[2]).slice(1));
      }
      return { coords, distance: len(coords), ascent: 0, descent: 0 };
    },
  };
  const zone = { kind: 'circle', center: start, radius: 20000 };
  const r = await buildLoop(client, { start, zone, target: 12000, brg: 30, rng: () => 0.5, tolerance: 0.5 });
  assert.ok(r, 'une boucle est obtenue');
  assert.ok(r.overlap <= MAX_LOOP_OVERLAP, `recouvrement ${r.overlap}`);
  assert.ok(overlapFraction(r.coords) <= MAX_LOOP_OVERLAP);
  assert.ok(calls.some((c) => c.nogos > 0), 'le retour a été calculé avec des zones d’exclusion');
});

test('têtard impossible à corriger : départ abandonné (null)', async () => {
  const client = {
    async route(wps, alt, opts = {}) {
      if (opts.nogos) throw new RouteError('pas de chemin', { code: 'noroute' });
      const out = [wps[0], wps[1], wps[2]];
      const coords = out.concat(out.slice(0, -1).reverse());
      const pts = [];
      for (let i = 1; i < coords.length; i++) for (let k = 0; k < 60; k++) pts.push({ lat: coords[i - 1].lat + ((coords[i].lat - coords[i - 1].lat) * k) / 60, lon: coords[i - 1].lon + ((coords[i].lon - coords[i - 1].lon) * k) / 60 });
      return { coords: pts, distance: 12000, ascent: 0, descent: 0 };
    },
  };
  const r = await buildLoop(client, { start, zone: { kind: 'circle', center: start, radius: 20000 }, target: 12000, brg: 0, rng: () => 0.5 });
  assert.equal(r, null);
});

import { steer, cleanRoute, explainEmpty, outOfCriteria } from '../js/router.js';
import { rayExit } from '../js/geo.js';

test('steer : un départ au bord de la zone est tourné vers l’intérieur', () => {
  const zone = { kind: 'circle', center: { lat: 45, lon: 6 }, radius: 8000 };
  const edge = destination(zone.center, 90, 7000); // près du bord est
  const b = steer(zone, edge, 90, 3000); // vers l'est : presque pas de place
  assert.ok(rayExit(zone, edge, b) >= 3000);
  assert.equal(steer(zone, zone.center, 40, 3000), 40); // assez de place : direction inchangée
});

test('cleanRoute renseigne toujours D+ / D- (tracé assemblé sans dénivelé)', () => {
  const coords = Array.from({ length: 30 }, (_, i) => ({ lat: 45 + i * 0.001, lon: 6, ele: 300 + i * 5 }));
  const r = cleanRoute({ coords });
  assert.ok(r.ascent > 100);
  assert.ok(r.distance > 3000);
  assert.equal(typeof r.descent, 'number');
});

test('génération : tout échoue → bilan expliqué, jamais d’écran muet', async () => {
  const client = { async route() { throw new RouteError('x', { code: 'noroute' }); } };
  const zone = { kind: 'circle', center: start, radius: 8000 };
  const { routes, stats, errors } = await generateRoutes(client, { types: ['loop', 'out-back'], starts: [start, { lat: 45.01, lon: 6.01 }], zone, distMin: 10, distMax: 14, count: 4 });
  assert.equal(routes.length, 0);
  assert.ok(stats.tried > 0 && stats.retried === true);
  assert.match(explainEmpty(stats, errors), /essais/);
});

test('génération : serveur saturé partout → message « saturé »', async () => {
  const client = { async route() { throw new RouteError('x', { code: 'timeout' }); } };
  const zone = { kind: 'circle', center: start, radius: 8000 };
  const { routes, stats, errors } = await generateRoutes(client, { types: ['loop'], starts: [start], zone, distMin: 10, distMax: 14, count: 3 });
  assert.equal(routes.length, 0);
  assert.match(explainEmpty(stats, errors), /saturé/);
});

test('réponse illisible (page HTML, corps coupé) : relancée, pas comptée comme échec définitif', async () => {
  let n = 0;
  const ok = JSON.stringify({ features: [{ geometry: { coordinates: [[1, 45, 100], [1.01, 45.01, 120]] }, properties: {} }] });
  const fetchImpl = async () => {
    n++;
    const body = n === 1 ? '<html>502 Bad Gateway</html>' : ok;
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  };
  const client = createBRouterClient({ fetchImpl, retryDelay: 1 });
  const r = await client.route([{ lat: 45, lon: 1 }, { lat: 45.01, lon: 1.01 }]);
  assert.equal(n, 2);
  assert.ok(r.distance > 0);
});

// ------------------------------------------------------------ Recherche insistante (rondes)
function terrainFetch(goodStart) {
  const base = fakeFetch();
  return async (url) => {
    const u = new URL(url);
    const res = await base(url);
    const first = u.searchParams.get('lonlats').split('|')[0].split(',').map(Number);
    const good = Math.abs(first[0] - goodStart.lon) < 1e-4 && Math.abs(first[1] - goodStart.lat) < 1e-4;
    const g = await res.json();
    g.features[0].geometry.coordinates = g.features[0].geometry.coordinates.map((c, i) => [c[0], c[1], good ? 300 : 300 + (i % 2) * 40]);
    return { ok: true, status: 200, json: async () => g };
  };
}

test('mode insistant : continue en rondes jusqu’à trouver, avec de nouveaux départs', async () => {
  const good = destination(start, 45, 2000);
  const bad = [start, destination(start, 90, 2500), destination(start, 210, 2500)];
  const client = createBRouterClient({ fetchImpl: terrainFetch(good), retryDelay: 1, profiles: ['p'] });
  const rounds = [];
  const crit = { distMin: 9, distMax: 13, ascMax: 200, count: 2, rng: seeded(11) };
  const sans = await generateRoutes(client, { types: ['out-back'], starts: bad, zone: circle(10000), ...crit });
  assert.equal(sans.routes.length, 0, 'sans mode insistant : rien');
  const t = await generateRoutes(client, {
    types: ['out-back'], starts: bad, zone: circle(10000), ...crit,
    persist: { nextStarts: (round) => { rounds.push(round); return round >= 2 ? [good] : bad; }, maxMs: 60000, pauseMs: 0 },
  });
  assert.ok(rounds.length >= 2, `rondes : ${rounds}`);
  assert.ok(t.routes.length >= 1, 'trouvé à la ronde suivante');
  for (const r of t.routes) assert.equal(outOfCriteria(r, { distMin: 9, distMax: 13, ascMax: 200 }), null);
  assert.equal(t.stats.stoppedEarly, null, 'jamais d’arrêt de lui-même sans résultat');
});

test('mode insistant : l’utilisateur peut arrêter, on rend ce qui a été trouvé sans erreur', async () => {
  const ctl = new AbortController();
  let calls = 0;
  const f = fakeFetch();
  const client = createBRouterClient({ fetchImpl: (...a) => { if (++calls === 30) ctl.abort(); return f(...a); }, signal: ctl.signal, retryDelay: 1 });
  let err = null;
  let out = null;
  try {
    out = await generateRoutes(client, { types: ['ab'], starts: starts3, zone: circle(10000), distMin: 7, distMax: 11, ascMax: 10, count: 5, rng: seeded(4), signal: ctl.signal, persist: { maxMs: 60000, pauseMs: 0 } });
  } catch (e) { err = e; }
  assert.ok(err ? err.name === 'AbortError' : out.routes.length === 0);
  assert.ok(calls >= 30, 'il a bien continué jusqu’à l’arrêt');
});

test('mode insistant : « plus d’itinéraires » s’arrête quand plus rien de neuf ne sort', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch(), retryDelay: 1 });
  const t = await generateRoutes(client, {
    types: ['ab'], starts: starts3, zone: circle(10000), distMin: 7, distMax: 11, ascMax: 10, count: 4, rng: seeded(2),
    persist: { haveBase: true, stagnationRounds: 2, maxMs: 60000, pauseMs: 0 },
  });
  assert.equal(t.routes.length, 0);
  assert.equal(t.stats.stalled, true);
});

test('mode insistant : durée maximale respectée', async () => {
  const client = createBRouterClient({ fetchImpl: fakeFetch(), retryDelay: 1 });
  const t = await generateRoutes(client, {
    types: ['ab'], starts: starts3, zone: circle(10000), distMin: 7, distMax: 11, ascMax: 10, count: 4, rng: seeded(2),
    persist: { maxMs: 50, pauseMs: 0 },
  });
  assert.equal(t.stats.timedOut, true);
  assert.match(explainEmpty(t.stats, []), /3 h de recherche/);
});
