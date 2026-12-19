import test from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest, compareVersion, manifestUrl, apkUrl, fetchManifest } from '../js/update.js';

const good = { versionCode: 15, versionName: '0.10', notes: 'Mises à jour', apk: 'rando-calme.apk', sha256: 'A'.repeat(64), size: 1062160 };

test('parseManifest : valide, normalise et refuse le reste', () => {
  const m = parseManifest(good);
  assert.equal(m.versionCode, 15);
  assert.equal(m.sha256, 'a'.repeat(64));
  assert.equal(parseManifest(null), null);
  assert.equal(parseManifest({ versionCode: 'x' }), null);
  assert.equal(parseManifest({ versionCode: 0 }), null);
  assert.equal(parseManifest({ ...good, apk: '../../evil.apk' }).apk, 'rando-calme.apk', 'pas de chemin');
  assert.equal(parseManifest({ ...good, sha256: 'zz' }).sha256, '');
});

test('compareVersion', () => {
  const m = parseManifest(good);
  assert.equal(compareVersion(14, m), 'newer');
  assert.equal(compareVersion(15, m), 'same');
  assert.equal(compareVersion(16, m), 'older');
  assert.equal(compareVersion(1, null), 'same');
});

test('URLs construites sans double barre', () => {
  assert.equal(manifestUrl('https://x/dist/'), 'https://x/dist/version.json');
  assert.equal(apkUrl('https://x/dist', { apk: 'a.apk' }), 'https://x/dist/a.apk');
  assert.match(manifestUrl(''), /raw\.githubusercontent\.com.*\/dist\/version\.json$/);
});

test('fetchManifest : succès, erreur HTTP, réseau coupé, JSON illisible', async () => {
  const ok = async () => ({ ok: true, status: 200, json: async () => good });
  assert.equal((await fetchManifest('https://x', ok)).versionName, '0.10');
  await assert.rejects(fetchManifest('https://x', async () => ({ ok: false, status: 404 })), /code 404/);
  await assert.rejects(fetchManifest('https://x', async () => { throw new TypeError('fail'); }), /connexion/);
  await assert.rejects(fetchManifest('https://x', async () => ({ ok: true, status: 200, json: async () => { throw new Error('x'); } })), /illisible/);
});
