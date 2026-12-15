import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWayTags, attachWays, classifySurface, calmScore, analyzeRoute, calmColor } from '../js/analysis.js';
import { buildProfileText, normalizeOptions, profileKey } from '../js/brf.js';
import { refineWithIgn, slopeStats, ignElevations } from '../js/alti.js';

test('parseWayTags : tags simples et relations de randonnée', () => {
  const w = parseWayTags('highway=track surface=gravel tracktype=grade2 route_hiking_nwn=yes route_bicycle_ncn=yes mtb:scale=0');
  assert.equal(w.highway, 'track');
  assert.equal(w.surface, 'gravel');
  assert.deepEqual(w.routes, ['nwn']);
});

test('classifySurface : tag explicite, estimation, boue', () => {
  assert.deepEqual(classifySurface(parseWayTags('highway=track surface=asphalt')), { cls: 'hard', est: false, mud: false });
  assert.equal(classifySurface(parseWayTags('highway=track surface=compacted')).cls, 'stable');
  assert.equal(classifySurface(parseWayTags('highway=path surface=ground')).cls, 'soil');
  const e = classifySurface(parseWayTags('highway=track tracktype=grade1'));
  assert.deepEqual([e.cls, e.est], ['hard', true]);
  assert.deepEqual(classifySurface(parseWayTags('highway=residential')).est, true);
  assert.equal(classifySurface(parseWayTags('highway=residential')).cls, 'hard');
  assert.equal(classifySurface(parseWayTags('highway=path')).cls, 'soil');
  assert.equal(classifySurface(parseWayTags('highway=path surface=wood')).cls, 'other');
  assert.equal(classifySurface(parseWayTags('highway=track tracktype=grade5')).mud, true);
  assert.equal(classifySurface(parseWayTags('highway=path surface=dirt smoothness=very_bad')).mud, true);
});

test('calmScore : sentier > route calme > départementale ; GR fréquenté pénalisé', () => {
  const s = (t) => calmScore(parseWayTags(t));
  assert.ok(s('highway=path') > s('highway=unclassified'));
  assert.ok(s('highway=unclassified') > s('highway=tertiary'));
  assert.ok(s('highway=tertiary') > s('highway=primary'));
  assert.ok(s('highway=path route_hiking_nwn=yes') < s('highway=path') - 15);
  assert.ok(s('highway=path route_hiking_lwn=yes') === s('highway=path'));
  assert.match(calmColor(100), /hsl\(120/);
  assert.match(calmColor(0), /hsl\(0/);
});

test('attachWays + analyzeRoute : parts de revêtement, calme, estimé', () => {
  const coords = Array.from({ length: 11 }, (_, i) => ({ lat: 45 + i * 0.001, lon: 6, ele: 500 }));
  const rows = [
    [String(6e6), String(Math.round(45.004e6)), '500', '444', '0', '0', '0', '0', '0', 'highway=path surface=ground', '', '0', '0'],
    [String(6e6), String(Math.round(45.010e6)), '500', '666', '0', '0', '0', '0', '0', 'highway=tertiary surface=asphalt', '', '0', '0'],
  ];
  attachWays(coords, rows);
  assert.ok(coords.every((c) => c.w));
  assert.equal(coords[2].w.highway, 'path');
  assert.equal(coords[8].w.highway, 'tertiary');
  const a = analyzeRoute(coords);
  assert.ok(Math.abs(a.surf.soil - 0.4) < 0.05, JSON.stringify(a.surf));
  assert.ok(Math.abs(a.surf.hard - 0.6) < 0.05);
  assert.equal(a.estimated, 0);
  assert.ok(a.calm > 35 && a.calm < 75);
  assert.equal(a.calmByPoint.length, coords.length);
  assert.equal(analyzeRoute([{ lat: 1, lon: 1 }, { lat: 1.001, lon: 1 }]), null); // sans tags
});

test('profil rando calme : paramètres injectés selon les options', () => {
  const a = buildProfileText({ quiet: 90, hard: 100, wet: true, level: 'facile' });
  assert.match(a, /^assign\s+quiet\s+0\.90/m);
  assert.match(a, /^assign\s+iswet\s+1/m);
  assert.match(a, /^assign\s+SAC_scale_limit\s+1/m);
  assert.match(a, /^assign\s+pen_on_soil\s+1\.40/m);
  assert.match(a, /assign trafficpenalty = add/);
  const b = buildProfileText({ quiet: 0, hard: 0, wet: false, level: 'montagne' });
  assert.match(b, /^assign\s+pen_on_hard\s+1\.40/m);
  assert.match(b, /^assign\s+iswet\s+0/m);
  assert.match(b, /^assign\s+SAC_scale_limit\s+3/m);
  assert.notEqual(a, b);
  assert.equal(normalizeOptions({ quiet: 63, hard: 40 }).quiet, 60);
  assert.equal(normalizeOptions({ quiet: 63, hard: 40 }).hard, 50);
  assert.notEqual(profileKey({ quiet: 80 }), profileKey({ quiet: 80, wet: true }));
});

test('IGN : altitudes interpolées, trous comblés, repli si indisponible', async () => {
  const coords = Array.from({ length: 41 }, (_, i) => ({ lat: 45 + i * 0.0005, lon: 6, ele: 100 }));
  const fetchOk = async (url) => {
    const n = new URL(url).searchParams.get('lat').split('|').length;
    return { ok: true, json: async () => ({ elevations: Array.from({ length: n }, (_, i) => 800 + i * 2) }) };
  };
  const r = await refineWithIgn(coords, { fetchImpl: fetchOk });
  assert.equal(r.source, 'IGN');
  assert.ok(r.coords[0].ele >= 800 && r.coords[40].ele > r.coords[0].ele + 20);
  assert.ok(r.ascent > 20);
  const hole = async (url) => ({ ok: true, json: async () => ({ elevations: new URL(url).searchParams.get('lat').split('|').map(() => -99999) }) });
  await assert.rejects(refineWithIgn(coords, { fetchImpl: hole }));
  const z = await ignElevations([{ lat: 1, lon: 1 }], { fetchImpl: hole });
  assert.equal(z[0], null);
  await assert.rejects(refineWithIgn(coords, { fetchImpl: async () => ({ ok: false, status: 500 }) }));
});

test('slopeStats : pente max et tronçons raides', () => {
  // 1 km à 30 % puis 1 km à plat
  const pts = [];
  for (let i = 0; i <= 100; i++) pts.push({ lat: 45 + i * 0.00009, lon: 6, ele: 300 + (i <= 50 ? i * 3 * 1.0 : 150) });
  const k = slopeStats(pts);
  assert.ok(k.maxSlope >= 25, String(k.maxSlope));
  assert.ok(k.steepKm > 0.2);
});

import { sharedFraction, isDuplicate } from '../js/geo.js';
test('chevauchement : même tracé / tracé décalé / tracé différent', () => {
  const line = (dLon = 0, n = 60) => Array.from({ length: n }, (_, i) => ({ lat: 45 + i * 0.0006, lon: 6 + dLon }));
  assert.ok(sharedFraction(line(), line()) > 0.98);
  assert.ok(isDuplicate(line(), line(0.00005))); // ≈ 4 m d'écart
  assert.ok(!isDuplicate(line(), line(0.003))); // ≈ 235 m
  // moitié commune : pas un doublon (< 80 %)
  const half = line().slice(0, 30).concat(line(0.01).slice(30));
  assert.ok(!isDuplicate(line(), half));
});
