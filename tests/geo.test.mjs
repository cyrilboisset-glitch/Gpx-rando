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
