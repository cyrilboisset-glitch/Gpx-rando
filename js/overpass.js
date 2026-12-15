// Recherche automatique de points de départ dans une zone (parkings, départs de sentier,
// hameaux, villages) via l'API Overpass, avec repli sur une grille de points si l'API échoue.
import { distance, inZone, zoneBounds } from './geo.js';

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const KINDS = {
  trailhead: { label: 'Départ de sentier', weight: 3 },
  parking: { label: 'Parking', weight: 2 },
  hamlet: { label: 'Hameau', weight: 2 },
  village: { label: 'Village', weight: 1 },
};

export function buildQuery(zone) {
  const [[s, w], [n, e]] = zoneBounds(zone);
  const bb = `${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)}`;
  return `[out:json][timeout:15];
(
  node["highway"="trailhead"](${bb});
  node["amenity"="parking"]["access"!~"private|no|customers"](${bb});
  way["amenity"="parking"]["access"!~"private|no|customers"](${bb});
  node["place"~"^(hamlet|village)$"](${bb});
);
out center 400;`;
}

/** Transforme la réponse Overpass en candidats [{lat, lon, kind, label, name, weight}]. */
export function parseElements(json, zone) {
  const out = [];
  for (const el of (json && json.elements) || []) {
    const tags = el.tags || {};
    const lat = el.lat ?? (el.center && el.center.lat);
    const lon = el.lon ?? (el.center && el.center.lon);
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;
    let kind = null;
    if (tags.highway === 'trailhead') kind = 'trailhead';
    else if (tags.amenity === 'parking') {
      // Les places en bord de route ne sont pas de vrais points de départ.
      if (['street_side', 'lane', 'on_kerb'].includes(tags.parking)) continue;
      kind = 'parking';
    } else if (tags.place === 'hamlet' || tags.place === 'village') kind = tags.place;
    if (!kind) continue;
    const p = { lat, lon };
    if (!inZone(zone, p)) continue;
    out.push({ lat, lon, kind, name: tags.name || '', label: KINDS[kind].label, weight: KINDS[kind].weight });
  }
  return out;
}

/** Points répartis sur une grille décalée (repli si Overpass est indisponible). */
export function gridCandidates(zone, k, rng = Math.random) {
  const [[s, w], [n, e]] = zoneBounds(zone);
  const side = Math.max(2, Math.ceil(Math.sqrt(k * 3)));
  const pts = [];
  for (let i = 0; i < side; i++) {
    for (let j = 0; j < side; j++) {
      const lat = s + ((i + 0.2 + rng() * 0.6) / side) * (n - s);
      const lon = w + ((j + 0.2 + rng() * 0.6) / side) * (e - w);
      if (inZone(zone, { lat, lon })) pts.push({ lat, lon, kind: 'point', name: '', label: 'Point de départ', weight: 1 });
    }
  }
  return pts;
}

/**
 * Choisit `k` candidats bien répartis (échantillonnage du point le plus éloigné),
 * en favorisant les départs de sentier et les parkings.
 */
export function pickSpread(cands, k, rng = Math.random) {
  if (cands.length <= k) return shuffle(cands.slice(), rng);
  const pool = cands.slice();
  const chosen = [];
  // 1er : tirage pondéré
  const total = pool.reduce((a, c) => a + c.weight, 0);
  let r = rng() * total;
  let idx = 0;
  for (; idx < pool.length - 1; idx++) {
    r -= pool[idx].weight;
    if (r <= 0) break;
  }
  chosen.push(pool.splice(idx, 1)[0]);
  const minDist = pool.map((c) => distance(c, chosen[0]));
  while (chosen.length < k && pool.length) {
    let best = 0;
    let bestScore = -1;
    for (let i = 0; i < pool.length; i++) {
      const score = minDist[i] * (0.6 + 0.2 * pool[i].weight);
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    const c = pool.splice(best, 1)[0];
    minDist.splice(best, 1);
    chosen.push(c);
    for (let i = 0; i < pool.length; i++) minDist[i] = Math.min(minDist[i], distance(pool[i], c));
  }
  return chosen;
}

function shuffle(a, rng) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ------------------------------------------------------------------ Cache local
const CACHE_PREFIX = 'rando-calme:starts:';
const CACHE_TTL = 7 * 24 * 3600 * 1000;

function cacheKey(zone) {
  const [[s, w], [n, e]] = zoneBounds(zone);
  return CACHE_PREFIX + [s, w, n, e].map((x) => x.toFixed(3)).join(',');
}
function readCache(zone, storage) {
  try {
    const raw = storage && storage.getItem(cacheKey(zone));
    if (!raw) return null;
    const { t, items } = JSON.parse(raw);
    return Date.now() - t < CACHE_TTL ? items : null;
  } catch {
    return null;
  }
}
function writeCache(zone, items, storage) {
  try {
    storage && storage.setItem(cacheKey(zone), JSON.stringify({ t: Date.now(), items }));
  } catch {
    /* quota : on ignore */
  }
}

/**
 * Candidats de départ dans la zone.
 * Retourne { candidates, source: 'overpass' | 'cache' | 'grille' }.
 */
export async function findStartCandidates(zone, {
  fetchImpl = (...a) => fetch(...a),
  endpoints = OVERPASS_ENDPOINTS,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  signal,
  timeoutMs = 12000,
  hedgeMs = 3500,
  rng = Math.random,
} = {}) {
  const cached = readCache(zone, storage);
  if (cached && cached.length) return { candidates: cached, source: 'cache' };

  const body = 'data=' + encodeURIComponent(buildQuery(zone));
  // Requêtes « doublées » : si un serveur n'a pas répondu après `hedgeMs`, on interroge le suivant
  // sans abandonner le premier ; le premier qui répond gagne, les autres sont coupés. Un serveur en
  // panne (erreur immédiate) passe tout de suite au suivant. Avant : on attendait la fin du délai de chacun.
  const ABORT = Symbol('abort');
  const result = await new Promise((resolve) => {
    const ctls = [];
    const timers = [];
    let started = 0;
    let failed = 0;
    let done = false;
    const onAbort = () => finish(ABORT);
    const finish = (val) => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      ctls.forEach((c) => c.abort());
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(val);
    };
    if (signal) {
      if (signal.aborted) return finish(ABORT);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const launch = () => {
      if (done || started >= endpoints.length) return;
      const url = endpoints[started++];
      const ctl = new AbortController();
      ctls.push(ctl);
      const timeout = setTimeout(() => ctl.abort(), timeoutMs);
      const hedge = started < endpoints.length ? setTimeout(launch, hedgeMs) : null;
      timers.push(timeout);
      if (hedge) timers.push(hedge);
      Promise.resolve()
        .then(() => fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: ctl.signal }))
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return parseElements(await res.json(), zone);
        })
        .then(
          (cands) => finish(cands),
          () => {
            clearTimeout(timeout);
            if (hedge) clearTimeout(hedge);
            failed++;
            if (done) return;
            if (started < endpoints.length) launch();
            else if (failed >= endpoints.length) finish(null);
          },
        );
    };
    launch();
  });
  if (result === ABORT) throw Object.assign(new Error('abort'), { name: 'AbortError' });
  if (result && result.length) {
    writeCache(zone, result, storage);
    return { candidates: result, source: 'overpass' };
  }
  // zone sans point notable, ou tous les serveurs en échec : points répartis dans la zone
  return { candidates: gridCandidates(zone, 12, rng), source: 'grille' };
}

