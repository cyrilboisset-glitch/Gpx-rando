// Météo le long du parcours : une prévision par point (tous les ~500 m), à l'heure de passage.
// Open-Meteo, modèle Météo-France (AROME puis ARPEGE selon l'échéance). Plusieurs positions par requête.
import { resample, distance, LEVELS } from './geo.js';

export const MODEL = 'meteofrance_seamless';
export const FRESH_MS = 30 * 60 * 1000; // en dessous : on réutilise le cache sans interroger
export const STALE_MS = 3 * 3600 * 1000; // au-delà : avertissement
const HOURLY = [
  'temperature_2m', 'apparent_temperature', 'precipitation', 'precipitation_probability',
  'wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m', 'cloud_cover', 'cape',
  'freezing_level_height', 'visibility', 'weather_code',
];
const KEYS = {
  temp: 'temperature_2m', feels: 'apparent_temperature', rain: 'precipitation', pop: 'precipitation_probability',
  wind: 'wind_speed_10m', gust: 'wind_gusts_10m', dir: 'wind_direction_10m', cloud: 'cloud_cover', cape: 'cape',
  fl: 'freezing_level_height', vis: 'visibility', code: 'weather_code',
};
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const HOUR = 3600000;

// ------------------------------------------------------------------ Échantillonnage du parcours

/** Points tous les `step` m avec altitude, pente et heure de passage (s depuis le départ). */
export function sampleRoute(coords, level = 'moyen', step = 500) {
  if (!coords || coords.length < 2) return [];
  const rs = resample(coords, step);
  const last = coords[coords.length - 1];
  const total = rs[rs.length - 1].s + distance(rs[rs.length - 1], last);
  if (total - rs[rs.length - 1].s > 40) rs.push({ lat: last.lat, lon: last.lon, ele: last.ele, s: total, w: last.w });
  // altitudes lissées (fenêtre de 3)
  const e = rs.map((p, i) => {
    const v = [rs[i - 1], p, rs[i + 1]].map((q) => (q && typeof q.ele === 'number' ? q.ele : null)).filter((x) => x !== null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
  });
  const lv = LEVELS[level] || LEVELS.moyen;
  let t = 0;
  return rs.map((p, i) => {
    if (i > 0) {
      const d = p.s - rs[i - 1].s;
      t += (d / 1000 / lv.speed) * 3600 + (Math.max(0, e[i] - e[i - 1]) / lv.climb) * 3600;
    }
    const d0 = i > 0 ? p.s - rs[i - 1].s : 0;
    return {
      i, lat: p.lat, lon: p.lon, ele: e[i], km: p.s / 1000, t: Math.round(t),
      slope: i > 0 && d0 > 0 ? ((e[i] - e[i - 1]) / d0) * 100 : 0, // %
    };
  });
}

/** Regroupe les points en au plus `max` zones (≈ cellules de 3 km) : moins de requêtes. */
export function clusterPoints(points, max = 10) {
  let cell = 0.03;
  let groups;
  for (;;) {
    groups = new Map();
    for (const p of points) {
      const k = `${Math.round(p.lat / cell)},${Math.round(p.lon / cell)}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(p);
    }
    if (groups.size <= max || cell > 2) break;
    cell *= 1.5;
  }
  const clusters = [];
  for (const arr of groups.values()) {
    const m = (f) => arr.reduce((s, p) => s + f(p), 0) / arr.length;
    const c = { lat: m((p) => p.lat), lon: m((p) => p.lon), ele: Math.round(m((p) => p.ele)), n: arr.length };
    clusters.push(c);
    for (const p of arr) p.cluster = clusters.length - 1;
  }
  return clusters;
}

// ------------------------------------------------------------------ Requête, cache

export class WeatherError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'WeatherError';
    this.code = code; // limit | http | network | empty
  }
}

export function forecastUrl(clusters, days = 3) {
  const f = (k) => clusters.map((c) => c[k].toFixed(3)).join(',');
  return `https://api.open-meteo.com/v1/forecast?latitude=${f('lat')}&longitude=${f('lon')}` +
    `&elevation=${clusters.map((c) => Math.round(c.ele)).join(',')}&hourly=${HOURLY.join(',')}` +
    `&daily=sunrise,sunset&models=${MODEL}&wind_speed_unit=kmh&timezone=auto&forecast_days=${clamp(days, 2, 16)}`;
}

/** Réponse Open-Meteo (objet ou tableau) → [{offset, times:[ms], v:{temp:[…]}, sunrise:[ms], sunset:[ms]}] */
export function parseForecast(json) {
  const arr = Array.isArray(json) ? json : [json];
  return arr.map((loc) => {
    const h = loc && loc.hourly;
    if (!h || !h.time) throw new WeatherError('prévision vide', 'empty');
    const off = (loc.utc_offset_seconds || 0) * 1000;
    const loc2ms = (s) => Date.parse(s.length === 10 ? s + 'T00:00:00Z' : s + ':00Z') - off;
    const col = (k) => h[k] || h[Object.keys(h).find((x) => x.startsWith(k + '_'))] || null;
    const v = {};
    for (const [short, key] of Object.entries(KEYS)) v[short] = col(key) || h.time.map(() => null);
    const dd = loc.daily || {};
    return {
      offset: off / 1000,
      times: h.time.map(loc2ms),
      v,
      sunrise: (dd.sunrise || []).map((s) => (s ? loc2ms(s) : null)),
      sunset: (dd.sunset || []).map((s) => (s ? loc2ms(s) : null)),
    };
  });
}

function cacheKey(clusters, days) {
  return 'rando-calme:wx:' + days + ':' + clusters.map((c) => `${c.lat.toFixed(2)},${c.lon.toFixed(2)}`).join(';');
}

/**
 * Prévision pour les zones données, avec cache.
 * Retourne { data, fetchedAt, fromCache, offline, error } ; lève si ni réseau ni cache.
 */
export async function getForecast(clusters, {
  days = 3,
  fetchImpl = (...a) => fetch(...a),
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  now = Date.now(),
  force = false,
  signal,
} = {}) {
  const key = cacheKey(clusters, days);
  let cached = null;
  try {
    cached = storage && JSON.parse(storage.getItem(key) || 'null');
  } catch { /* cache illisible */ }
  if (cached && !force && now - cached.t < FRESH_MS) return { data: cached.data, fetchedAt: cached.t, fromCache: true, offline: false };
  try {
    let res;
    try {
      res = await fetchImpl(forecastUrl(clusters, days), { signal });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new WeatherError('réseau', 'network');
    }
    if (!res.ok) throw new WeatherError(`HTTP ${res.status}`, res.status === 429 ? 'limit' : 'http');
    const data = parseForecast(await res.json());
    try {
      storage && storage.setItem(key, JSON.stringify({ t: now, data }));
    } catch { /* quota */ }
    return { data, fetchedAt: now, fromCache: false, offline: false };
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    if (cached) return { data: cached.data, fetchedAt: cached.t, fromCache: true, offline: true, error: e };
    throw e;
  }
}

export function explainWeatherError(e) {
  if (!(e instanceof WeatherError)) return 'Météo indisponible.';
  if (e.code === 'limit') return 'Service météo saturé pour aujourd’hui (limite gratuite atteinte). Réessaie plus tard.';
  if (e.code === 'network') return 'Pas de connexion : météo indisponible.';
  if (e.code === 'empty') return 'Pas de prévision pour cette zone ou cette date.';
  return 'Service météo indisponible pour le moment.';
}

// ------------------------------------------------------------------ Valeurs à l'heure de passage

/** Valeurs interpolées d'une zone à l'instant `ms`. */
export function valuesAt(loc, ms) {
  const T = loc.times;
  if (!T.length) return null;
  let i = 0;
  while (i < T.length - 1 && T[i + 1] <= ms) i++;
  const j = Math.min(i + 1, T.length - 1);
  const f = T[j] === T[i] ? 0 : clamp((ms - T[i]) / (T[j] - T[i]), 0, 1);
  const lin = (k) => {
    const a = loc.v[k][i];
    const b = loc.v[k][j];
    if (a === null || a === undefined) return b ?? null;
    if (b === null || b === undefined) return a;
    return a + (b - a) * f;
  };
  const near = (k) => (f < 0.5 ? loc.v[k][i] : loc.v[k][j]) ?? loc.v[k][i] ?? loc.v[k][j] ?? null;
  return {
    temp: lin('temp'), feels: lin('feels'),
    // Open-Meteo : précipitation = cumul de l'heure PRÉCÉDENTE ; entre deux heures pleines on prend l'heure qui se termine.
    rain: loc.v.rain[j] ?? loc.v.rain[i] ?? null,
    pop: lin('pop'), wind: lin('wind'), gust: lin('gust'), dir: near('dir'), cloud: lin('cloud'),
    cape: lin('cape'), fl: lin('fl'), vis: lin('vis'), code: near('code'),
  };
}

/** Un point de parcours avec sa météo à l'heure de passage (départ à `startMs`). */
export function pointWeather(p, data, clusters, startMs) {
  const loc = data[p.cluster ?? 0];
  const cl = clusters[p.cluster ?? 0];
  const when = startMs + p.t * 1000;
  const v = valuesAt(loc, when);
  if (!v) return { ...p, when, ok: false };
  // Correction d'altitude : l'API a calculé à l'altitude moyenne de la zone ; 6,5 °C / 1000 m.
  const dT = ((cl ? cl.ele : p.ele) - p.ele) * 0.0065;
  const out = { ...p, when, ok: true, ...v };
  if (out.temp !== null) out.temp += dT;
  if (out.feels !== null) out.feels += dT;
  out.risk = riskOf(out);
  return out;
}

export function computeWeather(points, data, clusters, startMs) {
  return points.map((p) => pointWeather(p, data, clusters, startMs));
}

/** Risque global 0–100 d'un point (pluie, rafales, orage, froid, chaleur). */
export function riskOf(w) {
  const rain = clamp((w.rain ?? 0) * 20, 0, 100); // 5 mm/h = 100
  const g = w.gust ?? w.wind ?? 0;
  const wind = clamp(((g - 35) / 55) * 100, 0, 100); // < 35 km/h : 0 ; 90 km/h : 100
  const storm = (w.code ?? 0) >= 95 || (w.cape ?? 0) >= 1000 ? 100 : (w.cape ?? 0) >= 500 ? 55 : 0;
  const f = w.feels ?? w.temp ?? 15;
  const cold = f < 0 ? clamp(30 - f * 7, 0, 100) : 0;
  const heat = f > 28 ? clamp((f - 28) * 14, 0, 100) : 0;
  return Math.round(Math.max(rain, wind, storm, cold, heat));
}

// ------------------------------------------------------------------ Lecture humaine

export function fmtClock(ms, offsetSec = 0) {
  const d = new Date(ms + offsetSec * 1000);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  return m ? `${h} h ${String(m).padStart(2, '0')}` : `${h} h`;
}

const km1 = (x) => String(Math.round(x * 10) / 10).replace('.', ',');

function runs(ws, pred) {
  const out = [];
  let cur = null;
  for (const w of ws) {
    if (w.ok && pred(w)) {
      if (!cur) cur = { a: w, b: w, max: w };
      cur.b = w;
      cur.items = (cur.items || []).concat(w);
    } else if (cur) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Résumé en une ou deux phrases, ex. « Pluie prévue entre le km 8 et 11, vent fort sur la crête vers 14 h ». */
export function summarize(ws, offsetSec = 0) {
  const parts = [];
  const exp = exposedSet(ws);
  const rainRuns = runs(ws, (w) => (w.rain ?? 0) >= 0.3);
  if (rainRuns.length) {
    const r = rainRuns.reduce((a, b) => (b.items.length > a.items.length ? b : a));
    const mx = Math.max(...r.items.map((w) => w.rain));
    parts.push(`Pluie prévue entre le km ${km1(r.a.km)} et ${km1(r.b.km)} (jusqu’à ${km1(mx)} mm/h)`);
  }
  const windRuns = runs(ws, (w) => (w.gust ?? 0) >= 50);
  if (windRuns.length) {
    const r = windRuns.reduce((a, b) => (Math.max(...b.items.map((w) => w.gust)) > Math.max(...a.items.map((w) => w.gust)) ? b : a));
    const top = r.items.reduce((a, b) => (b.gust > a.gust ? b : a));
    const onCrest = r.items.some((w) => exp.has(w.i));
    parts.push(`${onCrest ? 'vent fort sur la crête' : 'vent fort'} vers ${fmtClock(top.when, offsetSec)} (rafales ${Math.round(top.gust)} km/h)`);
  }
  const storm = ws.find((w) => w.ok && ((w.code ?? 0) >= 95 || (w.cape ?? 0) >= 1000));
  if (storm) parts.push(`risque d’orage vers ${fmtClock(storm.when, offsetSec)} (km ${km1(storm.km)})`);
  const temps = ws.filter((w) => w.ok && w.feels !== null).map((w) => w.feels);
  if (temps.length && Math.min(...temps) <= -5) parts.push(`froid ressenti jusqu’à ${Math.round(Math.min(...temps))} °C`);
  if (temps.length && Math.max(...temps) >= 32) parts.push(`chaleur ressentie jusqu’à ${Math.round(Math.max(...temps))} °C`);
  if (!parts.length) return 'Temps sec et vent faible sur tout le parcours.';
  const s = parts.join(', ');
  return s.charAt(0).toUpperCase() + s.slice(1) + '.';
}

/** Points « exposés » : haut du parcours (crête, sommet) ou très haute altitude. */
export function exposedSet(ws) {
  const e = ws.map((w) => w.ele);
  const lo = Math.min(...e);
  const hi = Math.max(...e);
  const set = new Set();
  for (const w of ws) {
    if ((hi - lo >= 150 && w.ele >= hi - 0.15 * (hi - lo)) || w.ele >= 1800) set.add(w.i);
  }
  return set;
}

/**
 * Alertes : [{level: 'danger' | 'warn' | 'info', text}]
 *  sun = { sunset: ms, sunrise: ms } | null ; ageMs = ancienneté de la prévision ; dayOffset = jours avant la rando
 */
export function buildAlerts(ws, { sun = null, offsetSec = 0, ageMs = 0, dayOffset = 0, offline = false } = {}) {
  const out = [];
  const ok = ws.filter((w) => w.ok);
  if (!ok.length) return out;
  const exp = exposedSet(ok);
  const storm = ok.find((w) => (w.code ?? 0) >= 95 || (w.cape ?? 0) >= 1000);
  if (storm) {
    out.push({ level: 'danger', text: `Orage possible vers ${fmtClock(storm.when, offsetSec)} (km ${km1(storm.km)})${exp.has(storm.i) ? ' sur un tronçon exposé' : ''}. Évite crêtes et sommets.` });
  }
  const gustExp = ok.filter((w) => exp.has(w.i) && (w.gust ?? 0) >= 60);
  if (gustExp.length) {
    const top = gustExp.reduce((a, b) => (b.gust > a.gust ? b : a));
    out.push({ level: 'danger', text: `Rafales à ${Math.round(top.gust)} km/h sur un tronçon exposé (km ${km1(top.km)}, vers ${fmtClock(top.when, offsetSec)}).` });
  } else {
    const g = ok.filter((w) => (w.gust ?? 0) >= 70);
    if (g.length) out.push({ level: 'warn', text: `Rafales jusqu’à ${Math.round(Math.max(...g.map((w) => w.gust)))} km/h.` });
  }
  const slip = ok.filter((w) => (w.rain ?? 0) >= 2 && Math.abs(w.slope) >= 12);
  if (slip.length) out.push({ level: 'warn', text: `Pluie intense (${km1(Math.max(...slip.map((w) => w.rain)))} mm/h) sur un passage raide et glissant vers le km ${km1(slip[0].km)}.` });
  const cold = Math.min(...ok.map((w) => w.feels ?? 99));
  if (cold <= -5) out.push({ level: 'warn', text: `Froid ressenti jusqu’à ${Math.round(cold)} °C.` });
  const hot = Math.max(...ok.map((w) => w.feels ?? -99));
  if (hot >= 32) out.push({ level: 'warn', text: `Chaleur ressentie jusqu’à ${Math.round(hot)} °C : emporte beaucoup d’eau.` });
  const maxEle = Math.max(...ok.map((w) => w.ele));
  const fl = ok.map((w) => w.fl).filter((x) => x !== null && x !== undefined);
  if (fl.length && Math.min(...fl) < maxEle && Math.min(...fl) > 0) {
    out.push({ level: 'info', text: `Isotherme 0 °C vers ${Math.round(Math.min(...fl) / 50) * 50} m : neige ou verglas possibles en altitude.` });
  }
  if (sun && sun.sunset) {
    const arrive = ok[ok.length - 1].when;
    if (arrive > sun.sunset - 20 * 60000) {
      out.push({ level: 'danger', text: `La nuit tombe à ${fmtClock(sun.sunset, offsetSec)} et l’arrivée est estimée à ${fmtClock(arrive, offsetSec)} : prévois une frontale ou pars plus tôt.` });
    }
  }
  if (dayOffset >= 3) out.push({ level: 'info', text: 'Prévision à plus de 3 jours : moins fiable. Les orages restent incertains.' });
  if (ageMs > STALE_MS) out.push({ level: 'warn', text: `Cette prévision date de ${Math.floor(ageMs / HOUR)} h${offline ? ' (hors ligne)' : ''} : actualise dès que possible.` });
  return out;
}

// ------------------------------------------------------------------ Meilleure heure de départ

/**
 * Compare des créneaux de départ (toutes les 30 min) entre lever et coucher du soleil.
 * Retourne les `top` meilleurs : [{ startMs, score, rainMax, gustMax, rainSum }] (score bas = mieux).
 */
export function bestStarts(points, data, clusters, { fromMs, toMs, durationS, sunsetMs = null, step = 30 * 60000, top = 3 }) {
  const out = [];
  for (let s = fromMs; s <= toMs; s += step) {
    const end = s + durationS * 1000;
    if (sunsetMs && end > sunsetMs - 10 * 60000) break;
    const ws = computeWeather(points, data, clusters, s).filter((w) => w.ok);
    if (!ws.length) continue;
    const risks = ws.map((w) => w.risk);
    const avg = risks.reduce((a, b) => a + b, 0) / risks.length;
    const rainSum = ws.reduce((a, w) => a + (w.rain ?? 0), 0);
    out.push({
      startMs: s,
      score: Math.round((avg + 0.5 * Math.max(...risks) + rainSum) * 10) / 10,
      rainMax: Math.max(...ws.map((w) => w.rain ?? 0)),
      gustMax: Math.max(...ws.map((w) => w.gust ?? 0)),
      rainSum,
    });
  }
  return out.sort((a, b) => a.score - b.score || a.startMs - b.startMs).slice(0, top);
}

/** Valeur numérique d'un point pour une grandeur affichée + échelle de couleurs. */
export const METRICS = {
  rain: { label: 'Pluie', unit: 'mm/h', get: (w) => w.rain ?? 0, max: 5 },
  wind: { label: 'Vent', unit: 'km/h', get: (w) => w.gust ?? w.wind ?? 0, max: 90 },
  temp: { label: 'Température', unit: '°C', get: (w) => w.feels ?? w.temp ?? 0, min: -10, max: 35 },
  risk: { label: 'Risque', unit: '', get: (w) => w.risk ?? 0, max: 100 },
};

/** Couleur d'un point pour une grandeur (vert → jaune → rouge ; bleu → rouge pour la température). */
export function metricColor(key, w) {
  if (!w || !w.ok) return '#94a3b8';
  const m = METRICS[key];
  const v = m.get(w);
  if (key === 'temp') {
    const t = clamp((v - m.min) / (m.max - m.min), 0, 1);
    return `hsl(${Math.round(230 - 230 * t)}, 75%, 45%)`; // bleu (froid) → rouge (chaud)
  }
  const t = clamp(v / m.max, 0, 1);
  return `hsl(${Math.round(125 - 125 * t)}, 75%, ${t > 0.5 ? 42 : 36}%)`;
}
