import test from 'node:test';
import assert from 'node:assert/strict';
import { createLibrary, fromRecord, importedRecord, memoryBackend, parseGpx, toRecord } from '../js/library.js';
import { buildGpx } from '../js/gpx.js';
import { destination } from '../js/geo.js';

const O = { lat: 45, lon: 6 };
const coords = (n) => Array.from({ length: n }, (_, i) => ({ ...destination(O, 60 + Math.sin(i / 30) * 25, i * 20), ele: 400 + i * 2 }));
const variant = (o = {}) => ({
  id: 3, type: 'loop', distance: 9800, ascent: 310, descent: 305, duration: 11000, startLabel: 'Parking du col',
  start: { lat: 45, lon: 6 }, closed: true, coords: coords(60), analysis: { calm: 80, surf: { hard: 0.1 } },
  waypoints: [], flags: [], ...o,
});

test('enregistrer, lister, relire, renommer, supprimer', async () => {
  const lib = createLibrary(memoryBackend());
  const a = await lib.save(toRecord(variant(), { name: 'Boucle du col' }));
  await new Promise((r) => setTimeout(r, 3));
  const b = await lib.save(toRecord(variant({ distance: 5000 }), { name: 'Courte', kind: 'drawn' }));
  const list = await lib.list();
  assert.deepEqual(list.map((x) => x.name), ['Courte', 'Boucle du col'], 'récentes d’abord');
  assert.ok(!('coords' in list[0]), 'la liste ne charge pas les points');
  const full = await lib.get(a.id);
  assert.equal(full.coords.length, 60);
  assert.equal(full.analysis.calm, 80);
  assert.equal(full.startLabel, 'Parking du col');
  assert.equal(await lib.rename(a.id, '  Mon col  '), true);
  assert.equal((await lib.get(a.id)).name, 'Mon col');
  await lib.remove(b.id);
  assert.equal((await lib.list()).length, 1);
  assert.equal(await lib.get(b.id), null);
});

test('réenregistrer une trace déjà sauvegardée la remplace (même identifiant)', async () => {
  const lib = createLibrary(memoryBackend());
  const a = await lib.save(toRecord(variant(), { name: 'V1' }));
  const reopened = fromRecord(await lib.get(a.id), 1001);
  assert.equal(reopened.saved, a.id);
  const again = await lib.save(toRecord({ ...reopened, ascent: 999 }, { name: 'V2' }));
  assert.equal(again.id, a.id);
  const list = await lib.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].ascent, 999);
});

test('fromRecord : forme d’un tracé personnel affichable', () => {
  const rec = { ...toRecord(variant(), { name: 'X' }), id: 'tr_1' };
  const v = fromRecord(rec, 1004);
  assert.equal(v.type, 'custom');
  assert.equal(v.id, 1004);
  assert.equal(v.title, 'X');
  assert.equal(v.saved, 'tr_1');
  assert.equal(v.coords.length, 60);
  assert.deepEqual(v.flags, []);
});

test('GPX : aller-retour avec le fichier produit par l’appli', () => {
  const xml = buildGpx({ name: 'Boucle & « col »', desc: 'x', coords: coords(40), waypoints: [{ ...O, name: 'Départ', sym: 'Flag, Green' }] });
  const g = parseGpx(xml);
  assert.equal(g.name, 'Boucle & « col »');
  assert.equal(g.coords.length, 40);
  assert.ok(Math.abs(g.coords[10].ele - 420) < 0.2);
  assert.equal(g.waypoints[0].name, 'Départ');
  assert.equal(g.hasEle, true);
});

test('GPX : route (rtept), points sans altitude, attributs dans un autre ordre', () => {
  const xml = `<?xml version="1.0"?><gpx version="1.1"><rte><name>Ma route</name>
    <rtept lon="6.001" lat="45.001"/><rtept lat="45.002" lon="6.002"></rtept><rtept lat='45.003' lon='6.003'><ele>12</ele></rtept></rte></gpx>`;
  const g = parseGpx(xml);
  assert.equal(g.name, 'Ma route');
  assert.equal(g.coords.length, 3);
  assert.equal(g.coords[0].lat, 45.001);
  assert.equal(g.hasEle, true);
});

test('GPX : fichiers inutilisables → message clair', () => {
  assert.throws(() => parseGpx('<html></html>'), /n’est pas un GPX/);
  assert.throws(() => parseGpx('<gpx><wpt lat="45" lon="6"><name>a</name></wpt></gpx>'), /pas de tracé/);
  assert.throws(() => parseGpx('<gpx><trk><trkseg><trkpt lat="45" lon="6"/></trkseg></trk></gpx>'), /pas de tracé/);
  assert.throws(() => parseGpx('<gpx><trk><trkseg><trkpt lat="95" lon="6"/><trkpt lat="96" lon="6"/></trkseg></trk></gpx>'), /pas de tracé/);
});

test('GPX : très longue trace simplifiée, sans perdre le départ ni l’arrivée', () => {
  const pts = Array.from({ length: 9000 }, (_, i) => ({ ...destination(O, 90, i * 3), ele: 500 }));
  const xml = buildGpx({ name: 'Longue', coords: pts });
  const g = parseGpx(xml);
  assert.ok(g.coords.length < 4000);
  assert.ok(g.coords.length >= 2);
  assert.ok(Math.abs(g.coords[0].lon - 6) < 1e-5);
});

test('trace importée : distance, D+, boucle détectée, durée', () => {
  const pts = coords(200);
  const closed = [...pts, ...pts.slice(0, -1).reverse()];
  const rec = importedRecord({ name: 'Importée', coords: closed, waypoints: [], hasEle: true });
  assert.equal(rec.kind, 'imported');
  assert.ok(rec.distance > 7000);
  assert.ok(rec.ascent > 300);
  assert.equal(rec.closed, true);
  assert.ok(rec.duration > 3600);
  assert.equal(importedRecord({ name: 'a', coords: pts, waypoints: [], hasEle: false }).closed, false);
});
