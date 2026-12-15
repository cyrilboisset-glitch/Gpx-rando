import test from 'node:test';
import assert from 'node:assert/strict';
import {
  distance, destination, bearing, pathLength, ascentDescent, inZone, rayExit,
  rectFromCorners, simplify, estimateDuration, formatDuration, formatKm, outsideFraction,
} from '../js/geo.js';

const paris = { lat: 48.8566, lon: 2.3522 };

test('distance : 1° de latitude ≈ 111,2 km', () => {
  const d = distance({ lat: 45, lon: 5 }, { lat: 46, lon: 5 });
  assert.ok(Math.abs(d - 111195) < 200, String(d));
});

test('destination est l’inverse de distance + bearing', () => {
  const p = destination(paris, 73, 5000);
  assert.ok(Math.abs(distance(paris, p) - 5000) < 1);
  assert.ok(Math.abs(bearing(paris, p) - 73) < 0.1);
});

test('pathLength somme les segments', () => {
  const b = destination(paris, 90, 1000);
  const c = destination(b, 0, 2000);
  assert.ok(Math.abs(pathLength([paris, b, c]) - 3000) < 2);
});

test('ascentDescent ignore le bruit sous le seuil', () => {
  const pts = [100, 101, 100, 102, 101, 110, 120, 115, 100].map((ele) => ({ lat: 0, lon: 0, ele }));
  const r = ascentDescent(pts, 3);
  assert.equal(r.ascent, 20); // 100 → 120 (le bruit ±2 est ignoré)
  assert.equal(r.descent, 20);
});

test('zone cercle et rectangle', () => {
  const c = { kind: 'circle', center: paris, radius: 5000 };
  assert.ok(inZone(c, destination(paris, 10, 4900)));
  assert.ok(!inZone(c, destination(paris, 10, 5200)));
  assert.ok(inZone(c, destination(paris, 10, 5100), 150));
  const r = rectFromCorners({ lat: 48.9, lon: 2.4 }, { lat: 48.8, lon: 2.3 });
  assert.ok(inZone(r, paris));
  assert.ok(!inZone(r, { lat: 48.95, lon: 2.35 }));
  assert.equal(r.south, 48.8);
  assert.equal(r.east, 2.4);
});

test('rayExit vaut ~ le rayon depuis le centre', () => {
  const c = { kind: 'circle', center: paris, radius: 5000 };
  const d = rayExit(c, paris, 123);
  assert.ok(Math.abs(d - 5000) <= 100);
});

test('outsideFraction', () => {
  const c = { kind: 'circle', center: paris, radius: 1000 };
  const pts = [paris, destination(paris, 0, 500), destination(paris, 0, 2000), destination(paris, 0, 3000)];
  assert.equal(outsideFraction(c, pts), 0.5);
});

test('simplify garde les extrémités et supprime les points alignés', () => {
  const pts = [0, 1, 2, 3, 4].map((i) => destination(paris, 90, i * 100));
  const s = simplify(pts, 2);
  assert.equal(s.length, 2);
  assert.deepEqual(s[0], pts[0]);
  assert.deepEqual(s[1], pts[4]);
});

test('durée (Naismith) et formats', () => {
  // 10 km à 4,5 km/h + 500 m à 500 m/h = 2,222 h + 1 h
  assert.equal(estimateDuration(10000, 500, 'moyen'), Math.round((10 / 4.5 + 1) * 3600));
  assert.equal(formatDuration(3 * 3600 + 5 * 60), '3 h 05');
  assert.equal(formatDuration(25 * 60), '25 min');
  assert.equal(formatKm(12345), '12,3 km');
});

import { overlapFraction, nogosAlong, resample } from '../js/geo.js';

test('overlapFraction : cercle ≈ 0, aller-retour ≈ 1, têtard élevé', () => {
  const o = { lat: 45, lon: 6 };
  const circle = Array.from({ length: 181 }, (_, i) => destination(o, i * 2, 1500));
  assert.ok(overlapFraction(circle) < 0.03, String(overlapFraction(circle)));
  const line = Array.from({ length: 101 }, (_, i) => destination(o, 90, i * 50)); // 5 km
  const ab = line.concat(line.slice(0, -1).reverse());
  assert.ok(overlapFraction(ab) > 0.9, String(overlapFraction(ab)));
  // têtard : 3 km d'accès aller-retour + boucle de 1,5 km de rayon au bout
  const stem = Array.from({ length: 61 }, (_, i) => destination(o, 90, i * 50));
  const end = stem[stem.length - 1];
  const loop = Array.from({ length: 181 }, (_, i) => destination(destination(end, 90, 1500), 270 + i * 2, 1500));
  const tadpole = stem.concat(loop, stem.slice(0, -1).reverse());
  const t = overlapFraction(tadpole);
  assert.ok(t > 0.3, String(t));
  assert.ok(overlapFraction(circle) < t / 5);
});

test('resample & nogosAlong', () => {
  const line = Array.from({ length: 11 }, (_, i) => destination({ lat: 45, lon: 6 }, 90, i * 100));
  const r = resample(line, 20);
  assert.ok(r.length >= 50 && r.length <= 52, String(r.length));
  const n = nogosAlong(line, { step: 100, keep: [line[0]], keepRadius: 150 });
  assert.ok(n.length >= 8 && n.length <= 10, String(n.length));
  assert.ok(n.every((c) => c.radius === 50));
  assert.ok(nogosAlong(Array.from({ length: 2001 }, (_, i) => destination({ lat: 45, lon: 6 }, 90, i * 10)), { max: 45 }).length <= 45);
});

import { removeSpurs } from '../js/geo.js';

test('removeSpurs : retire une antenne aller-retour, garde le reste', () => {
  const o = { lat: 45, lon: 6 };
  const along = (b, from, n, step) => Array.from({ length: n }, (_, i) => destination(from, b, (i + 1) * step));
  const a = [o, ...along(90, o, 60, 10)]; // 600 m vers l'est
  const J = a[a.length - 1];
  const spurOut = along(0, J, 30, 10); // antenne de 300 m vers le nord
  const spurBack = spurOut.slice(0, -1).reverse().concat([J]);
  const rest = along(90, J, 60, 10); // suite vers l'est
  const coords = [...a, ...spurOut, ...spurBack, ...rest].map((p, i) => ({ ...p, ele: 100 + i }));
  const before = pathLength(coords);
  const r = removeSpurs(coords);
  const after = pathLength(r.coords);
  assert.ok(Math.abs(before - after - 600) < 40, `retiré ${before - after}`);
  assert.ok(Math.abs(r.removed - 300) < 30, String(r.removed));
  assert.ok(r.coords.every((p) => typeof p.ele === 'number'), 'altitudes conservées');
  assert.ok(Math.abs(after - 1200) < 40);
});

test('removeSpurs : épingles à cheveux et boucles intactes', () => {
  const o = { lat: 45, lon: 6 };
  const leg = (from, b, n) => Array.from({ length: n }, (_, i) => destination(from, b, i * 10));
  // lacets : branches de 120 m espacées de 40 m
  let pts = [];
  let p = o;
  for (let k = 0; k < 4; k++) {
    const l = leg(p, k % 2 ? 270 : 90, 13);
    pts = pts.concat(l);
    p = destination(l[l.length - 1], 0, 40);
  }
  const r = removeSpurs(pts);
  assert.equal(r.removed, 0);
  const circle = Array.from({ length: 181 }, (_, i) => destination(o, i * 2, 1500));
  assert.equal(removeSpurs(circle).removed, 0);
});
