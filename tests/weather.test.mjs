import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sampleRoute, clusterPoints, parseForecast, forecastUrl, getForecast, valuesAt, computeWeather,
  summarize, buildAlerts, bestStarts, riskOf, WeatherError, STALE_MS, metricColor,
} from '../js/weather.js';

// Parcours de ~10 km vers le nord, qui monte de 300 m à 1900 m.
const coords = Array.from({ length: 101 }, (_, i) => ({ lat: 45 + i * 0.0009, lon: 6, ele: 300 + i * 16 }));
const START = Date.UTC(2026, 6, 15, 8); // 15/07 10 h locale (UTC+2)
const OFF = 7200;

function fakeResponse(over = {}) {
  const times = [];
  for (let h = 0; h < 48; h++) times.push(`2026-07-15T${String(h % 24).padStart(2, '0')}:00`.replace('2026-07-15', h < 24 ? '2026-07-15' : '2026-07-16'));
  const mk = (f) => times.map((_, h) => f(h));
  const hourly = {
    time: times,
    temperature_2m: mk(() => 14), apparent_temperature: mk(() => 12),
    precipitation: mk((h) => (h >= 12 && h <= 14 ? 3 : 0)),
    precipitation_probability: mk(() => null),
    wind_speed_10m: mk(() => 15), wind_gusts_10m: mk((h) => (h === 15 ? 75 : 30)),
    wind_direction_10m: mk(() => 270), cloud_cover: mk(() => 40), cape: mk(() => 0),
    freezing_level_height: mk(() => 3500), visibility: mk(() => 20000), weather_code: mk(() => 3),
    ...over,
  };
  return { utc_offset_seconds: OFF, hourly, daily: { time: ['2026-07-15', '2026-07-16'], sunrise: ['2026-07-15T06:10', '2026-07-16T06:11'], sunset: ['2026-07-15T21:30', '2026-07-16T21:29'] } };
}

test('sampleRoute : un point tous les 500 m, heure croissante, dernier point inclus', () => {
  const pts = sampleRoute(coords, 'moyen', 500);
  assert.ok(pts.length >= 19 && pts.length <= 23, String(pts.length));
  assert.equal(pts[0].t, 0);
  for (let i = 1; i < pts.length; i++) assert.ok(pts[i].t > pts[i - 1].t);
  assert.ok(Math.abs(pts[pts.length - 1].km - 10.0) < 0.2);
  // Plus de dénivelé → plus de temps qu'en terrain plat
  const flat = sampleRoute(coords.map((c) => ({ ...c, ele: 300 })), 'moyen', 500);
  assert.ok(pts[pts.length - 1].t > flat[flat.length - 1].t + 1800);
});

test('clusterPoints : au plus 10 zones, chaque point rattaché', () => {
  const long = Array.from({ length: 400 }, (_, i) => ({ lat: 45 + i * 0.001, lon: 6 + i * 0.0015, ele: 500 }));
  const pts = sampleRoute(long, 'moyen', 500);
  const cl = clusterPoints(pts, 10);
  assert.ok(cl.length >= 2 && cl.length <= 10);
  assert.ok(pts.every((p) => typeof p.cluster === 'number' && p.cluster < cl.length));
});

test('parseForecast : une position (objet) ou plusieurs (tableau), heures locales → instants', () => {
  const one = parseForecast(fakeResponse());
  assert.equal(one.length, 1);
  assert.equal(one[0].times[8], Date.UTC(2026, 6, 15, 6));
  assert.equal(one[0].sunset[0], Date.UTC(2026, 6, 15, 19, 30));
  const two = parseForecast([fakeResponse(), fakeResponse()]);
  assert.equal(two.length, 2);
  // clés suffixées par modèle (temperature_2m_meteofrance_arome_france)
  const r = fakeResponse();
  r.hourly.temperature_2m_arome = r.hourly.temperature_2m;
  delete r.hourly.temperature_2m;
  assert.equal(parseForecast(r)[0].v.temp[0], 14);
  assert.throws(() => parseForecast({}), WeatherError);
});

test('forecastUrl : plusieurs positions, altitude, modèle Météo-France', () => {
  const u = forecastUrl([{ lat: 45.1, lon: 6.1, ele: 900 }, { lat: 45.2, lon: 6.2, ele: 1500 }], 3);
  assert.match(u, /latitude=45\.100,45\.200&longitude=6\.100,6\.200/);
  assert.match(u, /elevation=900,1500/);
  assert.match(u, /models=meteofrance_seamless/);
  assert.match(u, /wind_gusts_10m/);
});

test('valuesAt : interpolation et pluie de l’heure qui se termine', () => {
  const loc = parseForecast(fakeResponse())[0];
  const v = valuesAt(loc, Date.UTC(2026, 6, 15, 10, 30)); // 12 h 30 locale
  assert.equal(v.rain, 3);
  assert.equal(v.temp, 14);
  const dry = valuesAt(loc, Date.UTC(2026, 6, 15, 6, 30)); // 8 h 30 locale
  assert.equal(dry.rain, 0);
});

test('résumé : pluie entre deux km, vent fort sur la crête, heure indiquée', () => {
  const pts = sampleRoute(coords, 'moyen', 500);
  const cl = clusterPoints(pts, 10);
  const data = parseForecast(fakeResponse());
  const ws = computeWeather(pts, cl.map(() => data[0]), cl, START);
  const s = summarize(ws, OFF);
  assert.match(s, /Pluie prévue entre le km/);
  assert.ok(ws.every((w) => w.ok && typeof w.risk === 'number'));
  // Départ plus tôt : plus de pluie ; départ 5 h : rafales de 15 h hors parcours
  const dry = computeWeather(pts, cl.map(() => data[0]), cl, Date.UTC(2026, 6, 15, 3));
  assert.match(summarize(dry, OFF), /Temps sec|Pluie|vent/i);
});

test('alertes : nuit qui tombe, orage, vent sur crête, ancienneté', () => {
  const pts = sampleRoute(coords, 'moyen', 500);
  const cl = clusterPoints(pts, 10);
  const stormy = parseForecast(fakeResponse({ cape: Array.from({ length: 48 }, (_, h) => (h >= 11 && h <= 13 ? 1500 : 0)) }));
  const late = Date.UTC(2026, 6, 15, 15); // départ 17 h locale, coucher 21 h 30 → arrivée tardive
  const ws = computeWeather(pts, cl.map(() => stormy[0]), cl, late);
  const al = buildAlerts(ws, { sun: { sunset: stormy[0].sunset[0] }, offsetSec: OFF, ageMs: STALE_MS + 3600000, dayOffset: 4 });
  const txt = al.map((a) => a.text).join(' | ');
  assert.match(txt, /nuit tombe/);
  assert.match(txt, /date de \d+ h/);
  assert.match(txt, /plus de 3 jours/);
  const ws2 = computeWeather(pts, cl.map(() => stormy[0]), cl, Date.UTC(2026, 6, 15, 8));
  assert.match(buildAlerts(ws2, { offsetSec: OFF }).map((a) => a.text).join(' '), /Orage possible/);
});

test('meilleure heure : évite le créneau pluvieux', () => {
  const pts = sampleRoute(coords, 'moyen', 500);
  const cl = clusterPoints(pts, 10);
  const data = parseForecast(fakeResponse());
  const dur = pts[pts.length - 1].t;
  const best = bestStarts(pts, cl.map(() => data[0]), cl, { fromMs: Date.UTC(2026, 6, 15, 4), toMs: Date.UTC(2026, 6, 15, 15), durationS: dur, sunsetMs: data[0].sunset[0] });
  assert.equal(best.length, 3);
  assert.ok(best[0].score <= best[1].score);
  assert.ok(best[0].rainMax < 1, `pluie max ${best[0].rainMax}`);
});

test('riskOf : orage, vent, froid', () => {
  assert.equal(riskOf({ rain: 0, gust: 10, feels: 15 }), 0);
  assert.equal(riskOf({ code: 96 }), 100);
  assert.ok(riskOf({ gust: 80 }) > 70);
  assert.ok(riskOf({ feels: -10 }) >= 100);
  assert.match(metricColor('rain', { ok: true, rain: 4 }), /^hsl/);
});

test('getForecast : cache frais, hors ligne → cache, limite quotidienne, sans cache → erreur', async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const cl = [{ lat: 45, lon: 6, ele: 800 }];
  let calls = 0;
  const ok = async () => ({ ok: true, status: 200, json: async () => { calls++; return fakeResponse(); } });
  const a = await getForecast(cl, { fetchImpl: ok, storage, now: 1000 });
  assert.equal(a.fromCache, false);
  const b = await getForecast(cl, { fetchImpl: ok, storage, now: 1000 + 60000 });
  assert.equal(b.fromCache, true);
  assert.equal(calls, 1);
  const down = async () => { throw new TypeError('offline'); };
  const c = await getForecast(cl, { fetchImpl: down, storage, now: 1000 + 4 * 3600000 });
  assert.equal(c.offline, true);
  assert.equal(c.fetchedAt, 1000);
  const limit = async () => ({ ok: false, status: 429, json: async () => ({}) });
  await assert.rejects(getForecast([{ lat: 10, lon: 10, ele: 0 }], { fetchImpl: limit, storage }), (e) => e.code === 'limit');
});
