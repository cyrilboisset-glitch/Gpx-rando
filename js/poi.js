// Points d'intérêt utiles le long du parcours : sources et points d'eau, abris, cabanes (OpenStreetMap / Overpass).
import { OVERPASS_ENDPOINTS } from './overpass.js';
import { cumulativeDistances, distance, resample } from './geo.js';

export const POI_KINDS = {
  water: { label: 'Source / point d’eau', short: 'Source', color: '#1d6fd1' },
  shelter: { label: 'Abri', short: 'Abri', color: '#d97706' },
  hut: { label: 'Cabane / refuge', short: 'Cabane', color: '#8b5e34' },
};

export function buildPoiQuery([s, w, n, e]) {
  const bb = `${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)}`;
  return `[out:json][timeout:20];
(
  node["amenity"="drinking_water"](${bb});
  node["natural"="spring"](${bb});
  node["amenity"="shelter"](${bb});
  way["amenity"="shelter"](${bb});
  node["tourism"~"^(alpine_hut|wilderness_hut)$"](${bb});
  node["building"="hut"](${bb});
);
out center 400;`;
}

export function parsePois(json) {
  const out = [];
  for (const el of (json && json.elements) || []) {
    const t = el.tags || {};
    const lat = el.lat ?? (el.center && el.center.lat);
    const lon = el.lon ?? (el.center && el.center.lon);
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;
    let kind = null;
    if (t.amenity === 'drinking_water' || t.natural === 'spring') kind = 'water';
    else if (t.amenity === 'shelter') kind = 'shelter';
    else if (t.tourism === 'alpine_hut' || t.tourism === 'wilderness_hut' || t.building === 'hut') kind = 'hut';
    if (!kind) continue;
    if (kind === 'water' && t.drinkable === 'no') continue;
    out.push({ lat, lon, kind, name: t.name || '' });
  }
  return out;
}

/** Garde les points à moins de `maxM` du tracé ; ajoute la distance au tracé et le km correspondant. */
export function poisAlong(pois, coords, maxM = 150) {
  const rs = resample(coords, 40);
  const cum = cumulativeDistances(rs);
  const found = [];
  for (const p of pois) {
    let best = Infinity;
    let at = 0;
    for (let i = 0; i < rs.length; i++) {
      const d = distance(p, rs[i]);
      if (d < best) {
        best = d;
        at = i;
      }
    }
    if (best <= maxM) found.push({ ...p, dist: Math.round(best), km: cum[at] / 1000 });
  }
  // un même point d'eau recensé deux fois (nœud + zone) : on garde le premier à moins de 25 m
  const uniq = [];
  for (const p of found.sort((a, b) => a.km - b.km)) {
    if (!uniq.some((q) => q.kind === p.kind && distance(q, p) < 25)) uniq.push(p);
  }
  return uniq;
}

export async function fetchPois(coords, {
  fetchImpl = (...a) => fetch(...a),
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  signal,
  timeoutMs = 12000,
  endpoints = OVERPASS_ENDPOINTS,
} = {}) {
  const lats = coords.map((c) => c.lat);
  const lons = coords.map((c) => c.lon);
  const pad = 0.0025;
  const bbox = [Math.min(...lats) - pad, Math.min(...lons) - pad, Math.max(...lats) + pad, Math.max(...lons) + pad];
  if (bbox[2] - bbox[0] > 0.7 || bbox[3] - bbox[1] > 0.9) return [];
  const key = 'rando-calme:poi:' + bbox.map((x) => x.toFixed(3)).join(',');
  let raw = null;
  try {
    const c = storage && JSON.parse(storage.getItem(key) || 'null');
    if (c && Date.now() - c.t < 7 * 86400000) raw = c.items;
  } catch { /* cache illisible */ }
  if (!raw) {
    const body = 'data=' + encodeURIComponent(buildPoiQuery(bbox));
    for (const url of endpoints) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      const onAbort = () => ctl.abort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: ctl.signal });
        if (!res.ok) continue;
        raw = parsePois(await res.json());
        try {
          storage && storage.setItem(key, JSON.stringify({ t: Date.now(), items: raw }));
        } catch { /* quota */ }
        break;
      } catch (e) {
        if (signal && signal.aborted) throw e;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }
  }
  if (!raw) throw new Error('Overpass injoignable');
  return poisAlong(raw, coords);
}
