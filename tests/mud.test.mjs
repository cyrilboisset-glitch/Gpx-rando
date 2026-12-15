import test from 'node:test';
import assert from 'node:assert/strict';
import { mudIndex, parseMudResponse } from '../js/mud.js';

const NOW = Date.UTC(2026, 3, 10, 12);
const H = 3600000;
// 7 jours d'heures ; f(ageHeures) donne les valeurs
function series({ rain = () => 0, temp = () => 12, rad = () => 300, hum = () => 65, wind = () => 8, snow = () => 0, soil = null }) {
  const times = [];
  for (let k = 7 * 24; k >= 0; k--) times.push(NOW - k * H);
  return { times, rain: times.map((_, i) => rain(7 * 24 - i)), temp: times.map((_, i) => temp(7 * 24 - i)), hum: times.map((_, i) => hum(7 * 24 - i)),
    rad: times.map((_, i) => rad(7 * 24 - i)), wind: times.map((_, i) => wind(7 * 24 - i)), snow: times.map((_, i) => snow(7 * 24 - i)),
    soil: times.map((_, i) => (soil ? soil(7 * 24 - i) : null)) };
}

test('pluie récente abondante → sol détrempé, goudron conseillé', () => {
  const m = mudIndex(series({ rain: (age) => (age < 96 ? 0.4 : 0), rad: () => 60, hum: () => 90 }), NOW);
  assert.ok(m.index >= 70, `index ${m.index}`);
  assert.match(m.reason, /mm de pluie en 4 jours : sol détrempé/);
  assert.ok(m.hardShare >= 60 && m.wet);
});

test('pas de pluie, soleil → sol sec', () => {
  const m = mudIndex(series({ rain: () => 0, rad: () => 500 }), NOW);
  assert.ok(m.index < 25, `index ${m.index}`);
  assert.match(m.reason, /sol sec/);
  assert.ok(!m.wet);
});

test('la pluie d’hier compte plus que celle d’il y a 6 jours', () => {
  const recent = mudIndex(series({ rain: (age) => (age > 6 && age <= 30 ? 0.8 : 0) }), NOW).index;
  const old = mudIndex(series({ rain: (age) => (age > 130 && age <= 154 ? 0.8 : 0) }), NOW).index;
  assert.ok(recent > old + 10, `${recent} vs ${old}`);
});

test('sol gelé : peu de boue ; dégel : sol meuble', () => {
  const frozen = mudIndex(series({ rain: (a) => (a > 40 ? 0.3 : 0), temp: () => -4 }), NOW);
  assert.ok(frozen.index <= 25);
  const thaw = mudIndex(series({ rain: (a) => (a > 40 && a < 90 ? 0.1 : 0), temp: (a) => (a > 30 ? -5 : 6) }), NOW);
  assert.match(thaw.reason, /dégel/);
});

test('humidité du sol prise en compte quand elle existe', () => {
  const dry = mudIndex(series({ rain: (a) => (a < 48 ? 0.3 : 0), soil: () => 0.2 }), NOW).index;
  const wet = mudIndex(series({ rain: (a) => (a < 48 ? 0.3 : 0), soil: () => 0.42 }), NOW).index;
  assert.ok(wet > dry + 15);
});

test('parseMudResponse : heures locales → instants, colonnes absentes → null', () => {
  const d = parseMudResponse({ utc_offset_seconds: 7200, hourly: { time: ['2026-04-10T12:00'], temperature_2m: [10], precipitation: [0] } });
  assert.equal(d.times[0], Date.UTC(2026, 3, 10, 10));
  assert.equal(d.soil[0], null);
});
