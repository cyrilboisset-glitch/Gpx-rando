import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGpx, escapeXml, gpxFileName } from '../js/gpx.js';
import { destination } from '../js/geo.js';

const base = { lat: 45.1, lon: 5.7 };

test('GPX 1.1 : structure, wpt nommés, trkpt avec altitude', () => {
  const coords = [0, 1, 2].map((i) => ({ ...destination(base, 90, i * 500), ele: 200 + i * 10.55 }));
  const xml = buildGpx({
    name: 'Boucle <test> & "co"',
    desc: 'D+ 20 m',
    coords,
    waypoints: [{ ...coords[0], name: 'Départ', sym: 'Flag, Green' }],
    time: new Date('2026-12-14T10:00:00Z'),
  });
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<gpx version="1.1" creator="Rando Calme" xmlns="http:\/\/www.topografix.com\/GPX\/1\/1"/);
  assert.match(xml, /<name>Boucle &lt;test&gt; &amp; &quot;co&quot;<\/name>/);
  assert.match(xml, /<time>2026-12-14T10:00:00.000Z<\/time>/);
  assert.equal((xml.match(/<trkpt /g) || []).length, 3);
  assert.match(xml, /<wpt lat="45.100000" lon="5.700000">\s*<ele>200.0<\/ele>\s*<name>Départ<\/name>/);
  assert.match(xml, /<trkpt lat="45.100000" lon="5.700000"><ele>200.0<\/ele><\/trkpt>/);
  assert.ok(xml.indexOf('<wpt') < xml.indexOf('<trk>'), 'wpt avant trk (ordre du schéma)');
});

test('GPX : les très longues traces sont simplifiées', () => {
  // Tracé sinueux (lacets de ±40 m) pour que la simplification ne le réduise pas à une droite.
  const coords = Array.from({ length: 20000 }, (_, i) => ({
    ...destination(destination(base, 90, i * 2), 0, Math.sin(i / 50) * 40),
    ele: 100 + Math.sin(i / 300) * 50,
  }));
  const xml = buildGpx({ name: 'long', coords });
  const n = (xml.match(/<trkpt /g) || []).length;
  assert.ok(n <= 6000 && n > 100, String(n));
});

test('escapeXml & nom de fichier', () => {
  assert.equal(escapeXml(`<a href='x'>&</a>`), '&lt;a href=&apos;x&apos;&gt;&amp;&lt;/a&gt;');
  assert.equal(gpxFileName('Boucle 12 km – 14 déc. 2026'), 'boucle-12-km-14-dec-2026.gpx');
  assert.equal(gpxFileName('///'), 'trace.gpx');
});
