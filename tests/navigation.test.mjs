import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTrack, createNavTracker, matchPosition, projectOnSegment } from '../js/navigation.js';
import { destination, distance } from '../js/geo.js';

// Ligne droite vers l'est : 100 points tous les ~100 m (≈ 10 km), qui monte de 5 m par point.
const O = { lat: 45, lon: 6 };
const line = Array.from({ length: 101 }, (_, i) => ({ ...destination(O, 90, i * 100), ele: 500 + i * 5 }));
// Aller-retour : même chemin à l'envers.
const outBack = [...line, ...line.slice(0, -1).reverse()];

test('buildTrack : distance et D+ cumulés', () => {
  const t = buildTrack(line);
  assert.ok(Math.abs(t.total - 10000) < 30, `total ${t.total}`);
  assert.equal(Math.round(t.ascTotal), 500);
  assert.equal(t.asc[0], 0);
});

test('projection : point à 30 m du segment, milieu', () => {
  const a = O;
  const b = destination(O, 90, 200);
  const p = destination(destination(O, 90, 100), 0, 30);
  const r = projectOnSegment(p, a, b);
  assert.ok(Math.abs(r.t - 0.5) < 0.01);
  assert.ok(Math.abs(r.dist - 30) < 1);
});

test('accroche : distance parcourue et écart au tracé', () => {
  const t = buildTrack(line);
  const m = matchPosition(t, destination(destination(O, 90, 2550), 0, 12));
  assert.ok(Math.abs(m.along - 2550) < 30, `along ${m.along}`);
  assert.ok(Math.abs(m.dist - 12) < 2);
  assert.ok(Math.abs(m.ele - (500 + 25.5 * 5)) < 3);
});

test('aller-retour : au retour on reste sur le retour, pas sur l’aller', () => {
  const t = buildTrack(outBack);
  const tr = createNavTracker(t);
  let s;
  for (let d = 0; d <= 10000; d += 100) s = tr.update({ ...destination(O, 90, d), accuracy: 8 });
  assert.ok(Math.abs(s.along - 10000) < 60);
  for (let d = 9900; d >= 4000; d -= 100) s = tr.update({ ...destination(O, 90, d), accuracy: 8 });
  assert.ok(s.along > 14000 && s.along < 16500, `along retour ${s.along}`);
  assert.ok(Math.abs(s.remaining - (t.total - s.along)) < 1);
});

test('restant, D+ restant et heure d’arrivée', () => {
  const t = buildTrack(line);
  const tr = createNavTracker(t, { level: 'moyen' });
  const s = tr.update({ ...destination(O, 90, 4000), accuracy: 5 });
  assert.ok(Math.abs(s.remaining - 6000) < 40);
  assert.ok(Math.abs(s.ascRemaining - 300) < 10);
  assert.ok(s.etaSec > 3600 && s.etaSec < 3 * 3600);
  assert.ok(Math.abs(s.progress - 0.4) < 0.01);
});

test('sortie de tracé : après 3 positions éloignées, retour quand on rejoint', () => {
  const t = buildTrack(line);
  const tr = createNavTracker(t);
  const off = (d) => ({ ...destination(destination(O, 90, d), 0, 90), accuracy: 10 });
  assert.equal(tr.update(off(1000)).off, false);
  assert.equal(tr.update(off(1100)).off, false);
  const s = tr.update(off(1200));
  assert.equal(s.off, true);
  assert.ok(Math.abs(s.rejoin.dist - 90) < 3);
  assert.ok(Math.abs(Math.abs(s.rejoin.bearing - 180)) < 5, `cap ${s.rejoin.bearing}`);
  const back = tr.update({ ...destination(O, 90, 1300), accuracy: 10 });
  assert.equal(back.off, false);
});

test('position imprécise : ignorée pour la détection de sortie', () => {
  const t = buildTrack(line);
  const tr = createNavTracker(t);
  let s;
  for (let i = 0; i < 6; i++) s = tr.update({ ...destination(destination(O, 90, 1000), 0, 200), accuracy: 150 });
  assert.equal(s.off, false);
  assert.equal(s.weak, true);
});

test('un GPS peu précis élargit le seuil de sortie', () => {
  const t = buildTrack(line);
  const tr = createNavTracker(t);
  let s;
  for (let i = 0; i < 5; i++) s = tr.update({ ...destination(destination(O, 90, 1000 + i * 50), 0, 55), accuracy: 60 });
  assert.equal(s.off, false);
});

test('arrivée : détectée près du bout, pas au départ d’une boucle', () => {
  const loop = [...line, ...line.slice(0, -1).reverse()]; // revient au départ
  const t = buildTrack(loop);
  const tr = createNavTracker(t);
  const s0 = tr.update({ ...O, accuracy: 5 });
  assert.equal(s0.arrived, false, 'au départ de la boucle');
  for (let d = 0; d <= 10000; d += 100) tr.update({ ...destination(O, 90, d), accuracy: 5 });
  let s;
  for (let d = 9900; d >= 0; d -= 100) s = tr.update({ ...destination(O, 90, d), accuracy: 5 });
  assert.equal(s.arrived, true);
  assert.ok(distance(O, s.point) < 40);
});

test('raccourci : se raccroche au tracé plus loin quand c’est nettement mieux', () => {
  const t = buildTrack(line);
  const tr = createNavTracker(t);
  tr.update({ ...destination(O, 90, 500), accuracy: 5 });
  const s = tr.update({ ...destination(O, 90, 3000), accuracy: 5 }); // saut de 2,5 km (hors fenêtre)
  assert.ok(Math.abs(s.along - 3000) < 40, `along ${s.along}`);
});
